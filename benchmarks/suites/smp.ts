/**
 * Spike B suite: symmetric multi-processing on the interpreter, measured.
 *
 * The spike asks three questions, and this suite answers the first two with
 * numbers (the third - JIT under SMP - is answered by the `store-hooks` case,
 * which prices the per-store overhead each store-hook design would pay):
 *
 *  1. Does the shared-RAM, shared-channel, one-worker-per-hart design scale at
 *     all? (`shared-counter`, `lrsc-contention`: aggregate throughput at 1/2/4
 *     harts, and the cost of every store funneling through one channel lock.)
 *  2. Does `Atomics.wait`-based WFI parking actually save host CPU?
 *     (`idle-park`: parked versus busy-wait control, host CPU ms.)
 *  3. What does a future JIT pay per shared-memory store under SMP?
 *     (`store-hooks`: plain i32.store vs i32.atomic.rmw.add vs a host import
 *     call per store - the three designs ADR-0007's B/C/D paths imply.)
 *
 * Node-only: one worker thread per hart needs `worker_threads`, which the
 * browser main thread deliberately refuses (and the browser run of this suite
 * would also need `crossOriginIsolated`). `smpSuite()` returns null elsewhere.
 */

import {
  amoCounterProgram,
  lrscLockProgram,
  parallelComputeProgram,
  wfiTimerProgram,
  spinTimerProgram,
  WasmModuleBuilder,
} from '@wasmnux/core';
import { runSmp, type SmpRunOptions, type SmpRunResult } from '@wasmnux/host';
import type { BenchCase, Outcome, Suite, Variant } from '../src/types.ts';

const entry = 0x80000000;
const stackTop = 0x81000000;

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/**
 * SmpRunResult -> harness Outcome: aggregate instret over *engine* wall time.
 * `ms` is the max per-hart wallMs (worker spawn excluded) so ratios compare
 * the guest engine, not module loading; the full call duration lands in
 * `stats.spawnMs`.
 */
function toOutcome(run: SmpRunResult, totalMs: number): Outcome {
  const instructions = run.harts.reduce((n, h) => n + h.instret, 0);
  const wallMs = run.harts.reduce((n, h) => Math.max(n, h.wallMs ?? 0), 0);
  const ms = wallMs > 0 ? wallMs : totalMs;
  return {
    ms,
    instructions,
    stats: {
      wallMs: Math.round(wallMs * 1000) / 1000,
      spawnMs: Math.round((totalMs - wallMs) * 100) / 100,
    },
    meta: {
      stops: [...new Set(run.harts.map((h) => h.stop))].join(','),
      instrets: run.harts.map((h) => h.instret).join('+'),
    },
  };
}

/** Run one program on `harts` workers; `wallMs` excludes worker spawn. */
async function smpRun(
  harts: number,
  program: Uint8Array,
  budget: number,
  timeoutMs: number,
): Promise<Outcome> {
  const opts: SmpRunOptions = { harts, program, entry, stackTop, budget, timeoutMs };
  const cpu0 = process.cpuUsage();
  const started = performance.now();
  // runSmp rejects on worker error and on timeout; either way the benchmark
  // must fail loudly rather than record a bogus sample.
  const run = await runSmp(opts);
  const ms = performance.now() - started;
  const cpu = process.cpuUsage(cpu0);
  const outcome = toOutcome(run, ms);
  outcome.stats = {
    ...outcome.stats,
    cpuMs: Math.round(((cpu.user + cpu.system) / 1000) * 100) / 100,
  };
  return outcome;
}

// -- cases -------------------------------------------------------------------

/**
 * Shared-counter scaling: every hart runs `amoadd.w` against one word through
 * the channel's write lock, so this measures both the interpreter's AMO path
 * and the single-lock ceiling of the current design. `ips` is aggregate
 * (sum of instret over max wall time), and the harness derives each variant's
 * speedup against the 1-hart reference.
 */
function sharedCounterCase(iterations: number): BenchCase {
  const variants = [1, 2, 4].map((h): Variant => ({
    name: `${h} hart${h > 1 ? 's' : ''}`,
    run: async (): Promise<Outcome> =>
      // Each hart runs the same loop against the shared word; budget is per
      // hart and the guest loop is ~6 instructions per AMO.
      smpRun(h, amoCounterProgram(iterations).bytes, iterations * 20, 120_000),
  }));
  return {
    name: 'shared-counter',
    description: `AMO throughput on one contested word at 1/2/4 harts (${iterations} AMOs each; speedup vs 1 hart)`,
    showMeta: true,
    variants,
  };
}

/**
 * The KPI shape (ROADMAP §4, SMP row): long independent per-hart ALU work with
 * a single shared-word AMO at the end - the `make -j` pattern. Aggregate
 * throughput against the 1-hart reference is the per-core scaling number.
 * NOTE: this box has 2 vCPUs, so the 4-hart variant oversubscribes and can
 * never reach 0.8x per core here; it is recorded to show the ceiling.
 */
function parallelComputeCase(iterations: number): BenchCase {
  const variants = [1, 2, 4].map((h): Variant => ({
    name: `${h} hart${h > 1 ? 's' : ''}`,
    run: async (): Promise<Outcome> =>
      smpRun(h, parallelComputeProgram(iterations).bytes, iterations * 15, 120_000),
  }));
  return {
    name: 'parallel-compute',
    description: `Independent ALU compute per hart + final AMO (${iterations} rounds each; per-core scaling vs 1 hart)`,
    showMeta: true,
    variants,
  };
}

/**
 * LR/SC lock: the highest-churn path (LR, SC and the failure branch all take
 * the channel lock), at 1/2/4 harts. With one worker per core on a 2-core box
 * this is the contended case the spike needs a number for.
 */
function lrscContentionCase(iterations: number): BenchCase {
  const variants = [1, 2, 4].map((h): Variant => ({
    name: `${h} hart${h > 1 ? 's' : ''}`,
    run: async (): Promise<Outcome> => {
      // The LR/SC spin loop re-executes on contention, so aggregate instret
      // inflates with harts: judge this case by completed critical sections,
      // not by instructions.
      const outcome = await smpRun(h, lrscLockProgram(iterations).bytes, iterations * 100, 120_000);
      const sections = (iterations * h) / Math.max(outcome.ms, 0.001);
      return { ...outcome, stats: { ...outcome.stats, sectionsPerMs: Math.round(sections * 100) / 100 } };
    },
  }));
  return {
    name: 'lrsc-contention',
    description: `LR/SC lock handoff at 1/2/4 harts (${iterations} completed critical sections per hart; judged by sections/ms, since spin inflates instruction counts)`,
    showMeta: true,
    metric: {
      name: 'sections/ms',
      value: (_best, stats) => (stats?.['sectionsPerMs'] as number) ?? 0,
      digits: 2,
      lowerIsBetter: false,
    },
    variants,
  };
}

/**
 * The idle question: one hart WFIs until a 1.5 s CLINT deadline. The parked
 * variant blocks in `Atomics.wait` until the deadline; the control spins on
 * the same deadline the way a guest without WFI support would. The metric is
 * host CPU milliseconds over the window - parking should cost worker spawn
 * only, spinning should cost the full window on one core.
 */
function idleParkCase(): BenchCase {
  const ticks = 15_000_000; // 1.5 s at the CLINT's 10 MHz
  // The parked program retires a few dozen instructions; the spinning control
  // burns ~40 MIPS for the whole window, so its budget must cover 1.5 s or it
  // would "finish" early by exhausting the budget instead of the deadline.
  const variant = (name: string, program: Uint8Array, budget: number): Variant => ({
    name,
    run: async (): Promise<Outcome> => smpRun(1, program, budget, 30_000),
  });
  return {
    name: 'idle-park',
    description:
      'WFI idle handling: Atomics.wait parking vs busy-wait control over a 1.5 s CLINT window (host CPU ms)',
    showMeta: true,
    metric: {
      name: 'host CPU ms',
      value: (_best, stats) => (stats?.['cpuMs'] as number) ?? 0,
      digits: 0,
      lowerIsBetter: true,
    },
    variants: [
      variant('parked (WFI -> Atomics.wait)', wfiTimerProgram(1, ticks).bytes, 1_000_000),
      variant('busy-wait control', spinTimerProgram(ticks).bytes, 200_000_000),
    ],
  };
}

/**
 * What a future JIT pays per shared-memory store under SMP - the three designs
 * ADR-0007's B/C/D paths imply: a plain store (no hooks: single-threaded fast
 * path), an atomic RMW (instrumented-but-native), and a host import call per
 * store (the current interpreter's hook shape, compiled to a call). Same
 * module shape, one million stores, shared memory so threads features are on.
 */
function storeHooksCase(ops = 10_000_000): BenchCase {
  type Emitter = (f: ReturnType<WasmModuleBuilder['addFunc']>, hook?: number) => void;

  /** Compiled once per variant: instantiation must not sit in the timed region. */
  const cache = new Map<string, () => void>();
  const compile = (name: string, emit: Emitter, withHook: boolean): (() => void) => {
    const hit = cache.get(name);
    if (hit) return hit;
    const b = new WasmModuleBuilder();
    const hookIndex = withHook ? b.importFunc('env', 'hook', ['i32', 'i32'], []) : undefined;
    b.addMemory({ min: 1, max: 1, shared: true });
    const f = b.addFunc('bench', [], []);
    emit(f, hookIndex);
    // Absolute index: imports occupy [0, n), so with a hook the loop is 1.
    b.exportFunc('bench', b.funcIndexByName('bench'));
    const bytes = b.build();
    const imports: WebAssembly.Imports = withHook
      ? { env: { hook: (_a: number, _b: number): void => undefined } }
      : {};
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
    const fn = inst.exports['bench'] as () => void;
    fn(); // warm: first call may lazily tier up
    cache.set(name, fn);
    return fn;
  };

  /** counter loop: for (i = 0; i < ops; i++) body(counter) */
  const loop = (
    f: ReturnType<WasmModuleBuilder['addFunc']>,
    body: (f: ReturnType<WasmModuleBuilder['addFunc']>) => void,
  ): void => {
    const counter = f.addLocals(1, 'i32');
    f.i32(0);
    f.localSet(counter);
    f.loop('void');
    body(f);
    f.localGet(counter);
    f.i32(1);
    f.i32Add();
    f.localTee(counter);
    f.i32(ops);
    f.i32LtU();
    f.brIf(0);
    f.end();
  };

  const plain: Emitter = (f) =>
    loop(f, (g) => {
      g.i32(0); // address
      g.localGet(0); // value: the counter (bench's local 0)
      g.i32Store();
    });

  const atomic: Emitter = (f) =>
    loop(f, (g) => {
      g.i32(0);
      g.i32(1);
      g.i32AtomicAdd();
      g.drop();
    });

  const viaImport: Emitter = (f, hook) =>
    loop(f, (g) => {
      g.i32(0); // address
      g.localGet(0); // value
      g.call(hook!);
    });

  const timed = (name: string, emit: Emitter, withHook: boolean): Outcome => {
    const fn = compile(name, emit, withHook);
    const t0 = performance.now();
    fn(); // the loop itself is the timed work
    const ms = performance.now() - t0;
    return {
      ms,
      instructions: ops,
      stats: { nsPerStore: ms > 0 ? Math.round(((ms * 1e6) / ops) * 1000) / 1000 : 0 },
    };
  };

  return {
    name: 'store-hooks',
    description:
      'Per-store cost of the three ADR-0007 store-hook designs: plain i32.store vs i32.atomic.rmw.add vs a host import call (JIT SMP input)',
    showMeta: true,
    metric: {
      name: 'ns/store',
      value: (_best, stats) => (stats?.['nsPerStore'] as number) ?? 0,
      digits: 1,
      lowerIsBetter: true,
    },
    variants: [
      { name: 'plain i32.store', run: (): Outcome => timed('plain', plain, false) },
      { name: 'i32.atomic.rmw.add', run: (): Outcome => timed('atomic', atomic, false) },
      { name: 'host import call', run: (): Outcome => timed('import', viaImport, true) },
    ],
  };
}

// -- suite -------------------------------------------------------------------

export function smpSuite(opts: { counterIters?: number; lrscIters?: number } = {}): Suite {
  const counterIters = opts.counterIters ?? 1_000_000;
  const lrscIters = opts.lrscIters ?? 10_000;
  return {
    id: 'smp',
    title: 'SMP: scaling, contended locking, idle parking, store-hook costs',
    spike: 'B',
    cases: [
      parallelComputeCase(counterIters),
      sharedCounterCase(counterIters),
      lrscContentionCase(lrscIters),
      idleParkCase(),
      storeHooksCase(),
    ],
  };
}
