import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpus, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { findBrowser } from '../../../benchmarks/src/browser.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const CHROMIUM_ARGS = [
  '--no-sandbox',
  '--enable-unsafe-swiftshader',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan,WebGPU',
  '--use-vulkan=swiftshader',
  '--disable-vulkan-surface',
];

function git(...args: string[]): string {
  return execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8' }).trim();
}

interface CliOptions {
  width: number;
  height: number;
  frames: number;
  out?: string;
  browser?: string;
}

function options(args: string[]): CliOptions {
  const result: CliOptions = { width: 1280, height: 720, frames: 32 };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = args[++i];
    if (arg === '--width') result.width = Number(value);
    else if (arg === '--height') result.height = Number(value);
    else if (arg === '--frames') result.frames = Number(value);
    else if (arg === '--out') result.out = value;
    else if (arg === '--browser') result.browser = value;
    else throw new Error(`unknown or valueless argument: ${arg}`);
  }
  return result;
}

async function bundle(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
  });
  return result.outputFiles[0]?.text ?? '';
}

async function main(): Promise<void> {
  const opts = options(process.argv.slice(2));
  const executablePath = findBrowser(opts.browser);
  if (!executablePath) throw new Error('set --browser or WNX_BROWSER to a Chromium executable');
  const [entry, worker] = await Promise.all([
    bundle(new URL('./entry.ts', import.meta.url).pathname),
    bundle(new URL('./worker.ts', import.meta.url).pathname),
  ]);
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
    const body = path === '/display-worker.js' ? worker : path === '/entry.js' ? entry : '';
    res.writeHead(body ? 200 : 404, {
      'content-type': body ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cache-control': 'no-store',
    });
    res.end(
      body || '<!doctype html><html><body><script type="module" src="/entry.js"></script></body></html>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: CHROMIUM_ARGS,
  });
  try {
    const page = await browser.newPage();
    page.on('console', (message) => process.stdout.write(`[console] ${message.text()}\n`));
    page.on('pageerror', (error) => process.stdout.write(`[pageerror] ${error.message}\n`));
    const url = `http://127.0.0.1:${port}/?width=${opts.width}&height=${opts.height}&frames=${opts.frames}`;
    const timeout = setTimeout(() => rejectReport(new Error('display browser run timed out')), 10 * 60_000);
    let report: Record<string, unknown>;
    try {
      await page.goto(url, { timeout: 10 * 60_000 });
      report = (await reported) as Record<string, unknown>;
    } finally {
      clearTimeout(timeout);
    }
    report.browserVersion = browser.version();
    report.request = { width: opts.width, height: opts.height, frames: opts.frames, repetitions: 5 };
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
      vulkanIcd: process.env['VK_ICD_FILENAMES'] ?? null,
      ldLibraryPath: process.env['LD_LIBRARY_PATH'] ?? null,
      canvasCssPixels: 1,
      canvasVisibility: 'connected, fixed, opacity 0; compositor presentation not measured',
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (opts.out) await writeFile(opts.out, json);
    else process.stdout.write(json);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

await main();
