/**
 * Suite registry.
 *
 * Suites are listed here rather than discovered by scanning the filesystem, so
 * the CLI (and a browser harness, which cannot scan anything) can be given the
 * same ids in Node and in CI. Factories may be async - the comparator suite has
 * to load a wasm module first - and may return null to declare themselves
 * unavailable on this platform instead of failing the run.
 */

import type { Suite } from '../src/types.ts';
import { baselineSuite } from './baseline.ts';
import { jitSuite } from './jit.ts';
import { wasmSuite } from './wasm.ts';
import { smpSuite } from './smp.ts';
import { storageSuite, storageAvailable } from './storage.ts';
import { gpuSuite, gpuAvailable } from './gpu.ts';
import { netSuite, netAvailable } from './net.ts';

export interface SuiteOptions {
  /** Workload size multiplier: 1 is the default (~0.1 s interpreted per case). */
  scale?: number;
}

export interface SuiteEntry {
  id: string;
  title: string;
  /** ROADMAP §5 spike this suite produces evidence for. */
  spike: string;
  /** Approximate wall time at scale 1, in seconds - used by `--quick`. */
  costSeconds: number;
  factory: (opts: SuiteOptions) => Suite | Promise<Suite | null>;
}

export const SUITE_REGISTRY: SuiteEntry[] = [
  {
    id: 'jit',
    title: 'Spike A: region JIT vs interpreter',
    spike: 'A',
    costSeconds: 20,
    factory: (o) => jitSuite(o.scale ?? 1),
  },
  {
    id: 'wasm',
    title: 'WebAssembly platform capabilities and costs',
    spike: 'A',
    costSeconds: 10,
    factory: (o) => wasmSuite(o.scale && o.scale > 1 ? 2_000_000 : 1_000_000),
  },
  {
    id: 'baseline',
    title: 'Existing in-browser emulator comparison',
    spike: 'A',
    costSeconds: 10,
    factory: (o) => baselineSuite(o.scale ?? 1),
  },
  {
    // Node-only: one worker thread per hart. The factory returns null where
    // worker_threads is unavailable instead of failing the run, and the
    // browser entry point never imports this registry at all (it lists its
    // suites by hand) so the `node:worker_threads` graph stays out of the
    // browser bundle, whose esbuild config has `external: []`.
    id: 'smp',
    title: 'Spike B: SMP scaling, contended locking, idle parking, store hooks',
    spike: 'B',
    costSeconds: 60,
    factory: async (o) =>
      typeof process !== 'undefined' && process.versions?.node
        ? smpSuite({
            counterIters: 1_000_000 * (o.scale ?? 1),
            lrscIters: 10_000 * (o.scale ?? 1),
          })
        : null,
  },
  {
    // Browser-only: OPFS sync access handles do not exist in Node. The
    // browser entry point imports this suite directly (not this registry) so
    // the node:worker_threads graph stays out of the esbuild bundle.
    id: 'storage',
    title: 'Spike C: OPFS sync block device, chunk sweep, durability',
    spike: 'C',
    costSeconds: 45,
    factory: async () => (storageAvailable() ? storageSuite() : null),
  },
  {
    // Browser-only: WebGPU does not exist in Node. Imported directly by the
    // browser entry point, same as storage.
    id: 'gpu',
    title: 'Spike D: WebGPU scanout, input-to-photon, capabilities',
    spike: 'D',
    costSeconds: 30,
    factory: async () => (gpuAvailable() ? gpuSuite() : null),
  },
  {
    // Browser-only: needs WebRTC, a page origin and the bench server's
    // WebSocket echo endpoint.
    id: 'net',
    title: 'Spike E: transports (HTTPS, WebSocket, WebRTC), Direct Sockets tier',
    spike: 'E',
    costSeconds: 40,
    factory: async () => (netAvailable() ? netSuite() : null),
  },
  {
    // Browser-only: WebGPU + DOM canvas + xterm.js.
    id: 'terminal',
    title: 'Spike F: WebGPU glyph-atlas terminal vs Canvas2D vs xterm.js',
    spike: 'F',
    costSeconds: 45,
    // Dynamic import: terminal.ts statically imports a .ttf (font data URL
    // for esbuild), which Node's loader cannot read. The browser bundle
    // resolves it; this factory only runs where navigator.gpu exists, i.e.
    // never on the Node path.
    factory: async () =>
      typeof navigator !== 'undefined' && 'gpu' in navigator
        ? (await import('./terminal.ts')).terminalSuite()
        : null,
  },
];

export function suiteIds(): string[] {
  return SUITE_REGISTRY.map((s) => s.id);
}

/** Resolve the suites named on the command line (`--all` for everything). */
export async function resolveSuites(ids: string[] | 'all', opts: SuiteOptions = {}): Promise<Suite[]> {
  const wanted = ids === 'all' ? SUITE_REGISTRY : SUITE_REGISTRY.filter((s) => ids.includes(s.id));
  const unknown = ids === 'all' ? [] : ids.filter((id) => !SUITE_REGISTRY.some((s) => s.id === id));
  if (unknown.length)
    throw new Error(`unknown suite(s): ${unknown.join(', ')} (available: ${suiteIds().join(', ')})`);
  const out: Suite[] = [];
  for (const entry of wanted) {
    const suite = await entry.factory(opts);
    if (suite) out.push(suite);
  }
  return out;
}

export { baselineSuite, jitSuite, wasmSuite, smpSuite, storageSuite };
