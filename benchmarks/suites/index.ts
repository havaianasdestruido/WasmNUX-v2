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
import { displaySuite } from './display.ts';
import { jitSuite } from './jit.ts';
import { networkSuite } from './network.ts';
import { smpSuite } from './smp.ts';
import { standardSuite } from './standard.ts';
import { terminalSuite } from './terminal.ts';
import { storageSuite } from './storage.ts';
import { wasmSuite } from './wasm.ts';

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
    id: 'smp',
    title: 'Spike B: SMP scaling, WFI parking, fences and RVWMO',
    spike: 'B',
    costSeconds: 90,
    factory: (o) => smpSuite(o.scale ?? 1),
  },
  {
    id: 'storage',
    title: 'Spike C: OPFS sync-access-handle block device',
    spike: 'C',
    // Browser-only: the factory returns null in Node (no OPFS), so `--all`
    // stays green there and the suite runs under `bench:browser`.
    costSeconds: 120,
    factory: async () => storageSuite(),
  },
  {
    id: 'display',
    title: 'Spike D: WebGPU scanout cost and display paths',
    spike: 'D',
    // Browser-only: WebGPU does not exist in Node.
    costSeconds: 60,
    factory: async () => displaySuite(),
  },
  {
    id: 'terminal',
    title: 'Spike F: WebGPU glyph-atlas terminal renderer',
    spike: 'F',
    // Browser-only: WebGPU/OffscreenCanvas do not exist in Node.
    costSeconds: 60,
    factory: async () => terminalSuite(),
  },
  {
    id: 'standard',
    title: 'Standard workloads: CoreMark, Dhrystone, boot probe',
    spike: '0',
    costSeconds: 90,
    factory: async () => standardSuite(),
  },
  {
    id: 'network',
    title: 'Spike E: relay WebSocket vs WebRTC vs Direct Sockets',
    spike: 'E',
    // Browser-only: needs WebSocket + WebRTC + the relay URL the browser
    // runner injects; the factory returns null in Node.
    costSeconds: 60,
    factory: async () => networkSuite(),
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

export {
  baselineSuite,
  displaySuite,
  jitSuite,
  networkSuite,
  smpSuite,
  standardSuite,
  storageSuite,
  terminalSuite,
  wasmSuite,
};
