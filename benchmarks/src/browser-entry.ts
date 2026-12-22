/**
 * Browser-side benchmark entry point.
 *
 * Bundled by `benchmarks/src/browser.ts` with esbuild and served to the page.
 * It must not import anything Node-only: no `node:fs`, no `node:os`, no git.
 * The suites it can run are therefore the ones that measure the guest engine
 * and the platform - which is exactly what a browser number is for, since the
 * browser (not Node) is the shipping target.
 *
 * Protocol: the page is loaded with `?suites=jit,wasm&reps=5&scale=1`, runs
 * them, and POSTs the report JSON back to `/report`. Progress lines go to
 * `/log` so the CLI can show what the page is doing instead of a silent wait.
 */

import { runAsyncSuites } from './async-harness.ts';
import type { AnySuite, BenchReport } from './types.ts';
import { jitSuite } from '../suites/jit.ts';
import { wasmSuite } from '../suites/wasm.ts';
import { smpSuite } from '../suites/smp.ts';
import { runBrowserSmp } from '../../host/src/smp.ts';
import { storageSuite } from '../suites/storage.ts';
import {
  runBrowserStorageCase,
  runBrowserStorageCapabilities,
  runBrowserStorageRecovery,
} from '../../host/src/storage/browser-spike.ts';

declare global {
  interface Window {
    __wnxBenchDone?: (report: BenchReport) => void;
  }
}

function param(name: string, fallback: string): string {
  return new URLSearchParams(location.search).get(name) ?? fallback;
}

function availableSuites(scale: number): AnySuite[] {
  const ids = param('suites', 'jit,wasm')
    .split(',')
    .map((s) => s.trim());
  const out: AnySuite[] = [];
  if (ids.includes('jit')) out.push(jitSuite(scale));
  if (ids.includes('wasm')) out.push(wasmSuite(1_000_000));
  if (ids.includes('smp')) {
    out.push(smpSuite(scale, (options) => runBrowserSmp(options, new URL('/hart.js', location.href))));
  }
  if (ids.includes('storage')) {
    const workerUrl = new URL('/storage.js', location.href);
    let capabilityPromise: ReturnType<typeof runBrowserStorageCapabilities> | undefined;
    let recoveryMeta: Record<string, string | number | boolean> = {};
    const capabilities = async () => ({
      ...(await (capabilityPromise ??= runBrowserStorageCapabilities(workerUrl))),
      ...recoveryMeta,
    });
    out.push(
      storageSuite(
        scale,
        (config) => runBrowserStorageCase(config, workerUrl),
        capabilities,
        async () => {
          recoveryMeta = await runBrowserStorageRecovery(workerUrl);
          return recoveryMeta;
        },
      ),
    );
  }
  return out;
}

async function log(line: string): Promise<void> {
  try {
    await fetch('/log', { method: 'POST', body: line });
  } catch {
    // The CLI polls for the report anyway; a lost log line is not fatal.
  }
}

async function main(): Promise<void> {
  const scale = Number(param('scale', '1')) || 1;
  const reps = Number(param('reps', '5')) || 5;
  const suites = availableSuites(scale);
  await log(`running ${suites.map((s) => s.id).join(', ')} (reps=${reps}, scale=${scale})`);
  try {
    for (const s of suites) await log(`verifying ${s.id}`);
    const report = await runAsyncSuites(suites, { reps });
    await fetch('/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    });
    window.__wnxBenchDone?.(report);
    document.title = 'done';
  } catch (err) {
    await fetch('/error', { method: 'POST', body: String((err as Error).stack ?? err) });
    document.title = 'error';
  }
}

void main();
