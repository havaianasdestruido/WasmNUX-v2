import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { WebSocket, WebSocketServer } from 'ws';
import { findBrowser } from '../../../benchmarks/src/browser.ts';
import { DEFAULT_ECHO_WORKLOAD, validateEchoWorkload, type EchoWorkloadConfig } from './workload.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CHROMIUM_ARGS = ['--no-sandbox', '--disable-dev-shm-usage'];

function git(...args: string[]): string {
  return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
}

interface CliOptions {
  browser?: string;
  out?: string;
  repetitions: number;
  config: EchoWorkloadConfig;
}

function options(args: string[]): CliOptions {
  const result: CliOptions = {
    repetitions: 5,
    config: { ...DEFAULT_ECHO_WORKLOAD },
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = args[++i];
    if (value === undefined) throw new Error(`valueless argument: ${arg}`);
    if (arg === '--browser') result.browser = value;
    else if (arg === '--out') result.out = value;
    else if (arg === '--repetitions') result.repetitions = Number(value);
    else if (arg.startsWith('--')) {
      const key = arg
        .slice(2)
        .replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase()) as keyof EchoWorkloadConfig;
      if (!(key in result.config)) throw new Error(`unknown argument: ${arg}`);
      result.config[key] = Number(value);
    } else throw new Error(`unknown or valueless argument: ${arg}`);
  }
  return result;
}

async function main(): Promise<void> {
  const opts = options(process.argv.slice(2));
  validateEchoWorkload(opts.config);
  if (!Number.isSafeInteger(opts.repetitions) || opts.repetitions < 1 || opts.repetitions > 20) {
    throw new RangeError('invalid network repetition count');
  }
  const executablePath = findBrowser(opts.browser);
  if (!executablePath) throw new Error('set --browser or WNX_BROWSER to a Chromium executable');
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL('./entry.ts', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  const entry = bundled.outputFiles[0]?.text ?? '';
  if (!entry) throw new Error('esbuild produced no network entry');

  let resolveReport!: (value: unknown) => void;
  let rejectReport!: (reason: Error) => void;
  const reported = new Promise((resolve, reject) => {
    resolveReport = resolve;
    rejectReport = reject;
  });
  void reported.catch(() => {});
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'POST' && (path === '/report' || path === '/error' || path === '/log')) {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
        if (path === '/report') resolveReport(JSON.parse(body));
        else if (path === '/error') rejectReport(new Error(body));
        else process.stdout.write(`[page] ${body}\n`);
      });
      return;
    }
    if (path === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const body = path === '/entry.js' ? entry : '';
    res.writeHead(body ? 200 : path === '/' ? 200 : 404, {
      'content-type': body ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cache-control': 'no-store',
    });
    res.end(
      body || '<!doctype html><html><body><script type="module" src="/entry.js"></script></body></html>',
    );
  });
  const sockets = new WebSocketServer({ server, path: '/ws-echo', maxPayload: 1_048_576 });
  sockets.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(data, { binary: isBinary });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch({ executablePath, headless: true, args: CHROMIUM_ARGS });
    const page = await browser.newPage();
    page.on('console', (message) => process.stdout.write(`[console] ${message.text()}\n`));
    page.on('pageerror', (error) => process.stdout.write(`[pageerror] ${error.message}\n`));
    const query = new URLSearchParams({
      ...Object.fromEntries(Object.entries(opts.config).map(([key, value]) => [key, String(value)])),
      repetitions: String(opts.repetitions),
    });
    const timeout = setTimeout(() => rejectReport(new Error('network browser run timed out')), 10 * 60_000);
    let report: Record<string, unknown>;
    try {
      await page.goto(`http://127.0.0.1:${port}/?${query}`, { timeout: 10 * 60_000 });
      report = (await reported) as Record<string, unknown>;
    } finally {
      clearTimeout(timeout);
    }
    report.browserVersion = browser.version();
    report.provenance = {
      branch: git('branch', '--show-current'),
      commit: git('rev-parse', 'HEAD'),
      dirty: git('status', '--porcelain').length > 0,
    };
    report.host = {
      platform: process.platform,
      architecture: process.arch,
      logicalCpus: cpus().length,
      totalMemoryBytes: totalmem(),
    };
    report.runner = {
      chromiumArgs: CHROMIUM_ARGS,
      webSocketServer: 'local ws echo; version pinned in relay/package.json',
      webSocketMaxPayloadBytes: 1_048_576,
      bindAddress: '127.0.0.1',
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (opts.out) await writeFile(opts.out, json);
    else process.stdout.write(json);
  } finally {
    await browser?.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await main();
