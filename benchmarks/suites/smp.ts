/**
 * Spike B suite: SMP scaling, WFI parking, fence cost and RVWMO litmus.
 *
 * This is the evidence base for the Spike B report (`docs/spikes/spike-b-smp.md`)
 * and for the ROADMAP §5 rows it settles. It answers, with numbers:
 *
 *  1. Does the region JIT run SMP workloads faster than the interpreter, and
 *     how does the speedup change with hart count (2/4/8) for an AMO-counter
 *     and an LR/SC spinlock workload?
 *  2. Does WFI actually park? A timer-WFI sleeps ~150 ms of wall time using
 *     ~no host CPU, against a busy-wait baseline that burns CPU for the same
 *     work shape.
 *  3. What does a real FENCE cost? (Spike B made FENCE a host round-trip;
 *     this case measures it against an identical loop without fences.)
 *  4. Do the RVWMO litmus tests observe any forbidden outcome under either
 *     tier, and what do the histograms look like?
 *
 * Everything is real guest code on real worker threads: the SMP cases go
 * through `runSmp` (worker_threads + SharedArrayBuffer), the single-hart
 * cases through `Machine` directly. `verify()` runs a fast differential
 * first and refuses to measure a suite whose tiers disagree.
 */

import {
  LITMUS,
  Machine,
  SMP_DATA,
  SMP_RAM_BASE,
  amoCounterProgram,
  assemble,
  litmusNames,
  litmusTotal,
  litmusViolations,
  lrscLockProgram,
  runLitmus,
  runSmp,
  wfiBusyProgram,
  wfiTimerProgram,
  type Assembled,
  type EngineOptions,
} from '@wasmnux/core';
import type { BenchCase, MetricSpec, Outcome, Suite, Variant } from '../src/types.ts';

const STACK_TOP = 0x81000000;
const RAM_BYTES = 16 << 20;
const BUDGET = 500_000_000;

/** Tiers under test; the first is always the reference (report denominator). */
const INTERP = { name: 'interpreter', jit: false as const };
const JIT_GT = {
  name: 'jit globals/trap',
  jit: { config: { regalloc: 'globals', bounds: 'trap' } } as EngineOptions,
};
const JIT_MI = {
  name: 'jit memory/inline',
  jit: { config: { regalloc: 'memory', bounds: 'inline' } } as EngineOptions,
};
const SMP_TIERS = [INTERP, JIT_GT, JIT_MI];
const LITMUS_TIERS = [INTERP, JIT_GT];

interface SmpTier {
  name: string;
  jit: boolean | EngineOptions;
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** Run an SMP program once and aggregate the per-hart results. */
async function runSmpOutcome(
  program: Assembled,
  harts: number,
  tier: SmpTier,
  opts: { check?: (mem: Int32Array) => void } = {},
): Promise<Outcome> {
  const t0 = performance.now();
  const { harts: results, memory } = await runSmp({
    harts,
    program: program.bytes,
    entry: program.entry,
    stackTop: STACK_TOP,
    budget: BUDGET,
    timeoutMs: 30_000,
    jit: tier.jit,
  });
  const ms = performance.now() - t0;
  const instret = results.reduce((a, h) => a + h.instret, 0);
  const jitInstructions = results.reduce((a, h) => a + (h.jitInstructions ?? 0), 0);
  const regionsCompiled = results.reduce((a, h) => a + (h.regionsCompiled ?? 0), 0);
  const stops = [...new Set(results.map((h) => h.stop))].join(',');
  if (stops !== 'exit') throw new Error(`SMP run stopped with '${stops}'`);
  const mem = new Int32Array(memory.buffer, SMP_DATA.counter - SMP_RAM_BASE, 4);
  opts.check?.(mem);
  return {
    ms,
    instructions: instret,
    stats: {
      harts,
      jitInstructions,
      regionsCompiled,
      cells: mem[0]!,
      exitCode: results[0]!.exitCode,
    },
    meta: { tier: tier.name, harts, stops },
  };
}

/**
 * Shared-memory assertion over the SMP scratch words: `word` indexes
 * SMP_DATA (0 = counter, 1 = cell, 2 = lock, 3 = out).
 */
function smpCheck(word: number, expected: number): (mem: Int32Array) => void {
  const names = ['counter', 'cell', 'lock', 'out'];
  return (mem) => {
    if (mem[word] !== expected) throw new Error(`${names[word]} ${mem[word]} != ${expected}`);
  };
}

/** Single-hart run through Machine directly (no worker startup in the sample). */
function runSingleOutcome(program: Assembled, tier: SmpTier, budget = BUDGET): Outcome {
  const machine = new Machine({ ramBytes: RAM_BYTES, jit: tier.jit });
  machine.load(program.bytes, program.entry);
  machine.reset(program.entry, STACK_TOP);
  const cpu0 = process.cpuUsage();
  const stop = machine.run(budget);
  const cpu = process.cpuUsage(cpu0);
  if (stop !== 'exit') throw new Error(`single run stopped with '${stop}'`);
  const s = machine.stats();
  const cpuMs = round3((cpu.user + cpu.system) / 1000);
  return {
    ms: s.wallMs,
    instructions: s.instructions,
    stats: {
      cpuMs,
      cpuRatio: round3(cpuMs / Math.max(s.wallMs, 0.001)),
      jitInstructions: s.jitInstructions,
      regionsCompiled: s.regionsCompiled,
      hostExits: s.hostExits,
      exitCode: machine.cpu.exitCode,
    },
    meta: { tier: tier.name, stop, exitCode: machine.cpu.exitCode },
  };
}

const CPU_MS_METRIC: MetricSpec = {
  name: 'host CPU ms',
  lowerIsBetter: true,
  value: (best, stats) => stats?.['cpuMs'] ?? best.ms,
  digits: 1,
};

const ROUNDS_METRIC: MetricSpec = {
  name: 'rounds/s',
  value: (best, stats) => (stats?.['rounds'] ?? 0) / (best.ms / 1000),
  digits: 0,
};

/** The fence-cost loop: identical work, optionally one FENCE per iteration. */
function fenceLoopProgram(iterations: number, fenced: boolean): Assembled {
  return assemble(
    `  li t0, ${iterations}
loop:
  addi t1, t1, 1
  addi t2, t2, 1
${fenced ? '  fence\n' : ''}  addi t0, t0, -1
  bnez t0, loop
  li a7, 93
  li a0, 0
  ecall
`,
    { base: SMP_RAM_BASE },
  );
}

async function litmusOutcome(name: keyof typeof LITMUS, tier: SmpTier, iterations: number): Promise<Outcome> {
  const run = await runLitmus(name, { iterations, jit: tier.jit, budget: 10_000_000_000, timeoutMs: 60_000 });
  const violations = litmusViolations(run);
  if (violations.length) throw new Error(`${name}/${tier.name}: forbidden outcomes ${violations}`);
  if (litmusTotal(run) !== iterations) throw new Error(`${name}/${tier.name}: histogram total mismatch`);
  const instructions = run.harts.reduce((a, h) => a + h.instret, 0);
  return {
    ms: run.wallMs,
    instructions,
    stats: {
      rounds: iterations,
      violations: violations.length,
      harts: run.def.harts,
      observed: run.histogram.filter((c) => c > 0).length,
    },
    meta: {
      tier: tier.name,
      name,
      forbidden: run.def.forbidden.join(',') || 'none',
      histogram: run.histogram.join(','),
    },
  };
}

/** Exit immediately: isolates worker startup + per-tier module compile cost. */
function emptyProgram(): Assembled {
  return assemble(`  li a7, 93\n  li a0, 0\n  ecall\n`, { base: SMP_RAM_BASE });
}

/** Wall time is the honest SMP metric: instruction counts differ by tier on
 * spin-heavy workloads (SC failure storms, barrier spin loops). */
const WALL_METRIC: MetricSpec = {
  name: 'ms',
  lowerIsBetter: true,
  value: (best) => best.ms,
  digits: 1,
};

export function smpSuite(scale = 1): Suite {
  // Sized so the contended work (tens of microseconds per atomic under the
  // interpreter's global lock) clearly exceeds the ~100 ms/hart worker
  // startup floor that `worker startup` cases measure.
  const amoIters = Math.max(128, Math.round(1024 * scale));
  const lrscIters = Math.max(128, Math.round(512 * scale));
  const litmusIters = Math.max(500, Math.round(2000 * scale));
  const iriwIters = Math.max(50, Math.round(100 * scale));
  const busyIters = Math.max(1_000_000, Math.round(3_000_000 * scale));
  const fenceIters = Math.max(5_000, Math.round(20_000 * scale));

  const scaleCases: BenchCase[] = [2, 4, 8].flatMap((harts) => [
    {
      name: `worker startup x${harts}`,
      description:
        'empty program: worker spawn + per-tier Wasm module compile, the floor under every SMP number',
      metric: WALL_METRIC,
      variants: SMP_TIERS.map((tier) => ({
        name: tier.name,
        run: () => runSmpOutcome(emptyProgram(), harts, tier),
      })),
    },
    {
      name: `amo-counter x${harts}`,
      metric: WALL_METRIC,
      description: `${amoIters} atomic increments per hart on one shared word (lock contention curve)`,
      variants: SMP_TIERS.map((tier) => ({
        name: tier.name,
        run: () =>
          runSmpOutcome(amoCounterProgram(amoIters), harts, tier, {
            check: smpCheck(0, amoIters * harts),
          }),
      })),
    },
    {
      name: `lrsc-spinlock x${harts}`,
      metric: WALL_METRIC,
      description: `${lrscIters} LR/SC critical sections per hart (mutual exclusion under contention)`,
      variants: SMP_TIERS.map((tier) => ({
        name: tier.name,
        run: () =>
          runSmpOutcome(lrscLockProgram(lrscIters), harts, tier, {
            check: smpCheck(1, lrscIters * harts),
          }),
      })),
    },
  ]);

  const litmusCases: BenchCase[] = litmusNames.map((name) => ({
    name: `litmus ${name}`,
    description: LITMUS[name].note,
    metric: ROUNDS_METRIC,
    variants: LITMUS_TIERS.map((tier) => ({
      name: tier.name,
      run: () => litmusOutcome(name, tier, name === 'iriw' ? iriwIters : litmusIters),
    })),
  }));

  const parkCases: BenchCase[] = [
    {
      name: 'wfi-park (timer armed)',
      description: 'WFI with a 150 ms timer: wall time passes, host CPU must not be burned',
      metric: CPU_MS_METRIC,
      variants: [INTERP, JIT_GT].map((tier) => ({
        name: tier.name,
        run: () => {
          const out = runSingleOutcome(wfiTimerProgram(1_500_000), tier);
          if (out.stats!['exitCode'] !== 42) throw new Error(`park exit ${out.stats!['exitCode']} != 42`);
          if (out.ms < 100) throw new Error(`park returned in ${out.ms} ms - timer did not fire`);
          if (out.instructions > 10_000) throw new Error(`parked hart retired ${out.instructions}`);
          return out;
        },
      })),
    },
    {
      name: 'wfi busy-wait baseline',
      description: 'The pre-Spike-B shape: burn host CPU in a loop for the same 42-exit contract',
      metric: CPU_MS_METRIC,
      variants: [INTERP, JIT_GT].map((tier) => ({
        name: tier.name,
        run: () => {
          const out = runSingleOutcome(wfiBusyProgram(busyIters), tier);
          if (out.stats!['exitCode'] !== 42) throw new Error(`busy exit ${out.stats!['exitCode']} != 42`);
          return out;
        },
      })),
    },
    {
      name: 'fence cost (JIT)',
      description: `identical ${fenceIters}-iteration loop with and without one FENCE per round`,
      metric: WALL_METRIC,
      variants: [
        { name: 'no fence', tier: JIT_GT },
        { name: 'fence each iteration', tier: JIT_GT },
      ].map(({ name, tier }, i) => ({
        name,
        run: () => {
          const out = runSingleOutcome(fenceLoopProgram(fenceIters, i === 1), tier);
          return { ...out, stats: { ...out.stats, fences: i === 1 ? fenceIters : 0 } };
        },
      })),
    },
  ];

  const verify = async (): Promise<void> => {
    // Fast differential on a small AMO counter: every tier must produce the
    // same shared-memory result and the same retired counts, or the timing
    // that follows would be measuring a bug.
    const prog = amoCounterProgram(64);
    const expected = 64 * 2;
    let reference: number | undefined;
    for (const tier of SMP_TIERS) {
      const out = await runSmpOutcome(prog, 2, tier, { check: smpCheck(0, expected) });
      if (reference === undefined) reference = out.instructions;
      else if (out.instructions !== reference)
        throw new Error(`AMO counter: ${tier.name} retired ${out.instructions}, reference ${reference}`);
    }
    // One litmus must complete with a clean histogram before any are timed.
    const litmus = await runLitmus('sb', { iterations: 500, jit: false });
    if (litmusViolations(litmus).length || litmusTotal(litmus) !== 500)
      throw new Error('litmus sb failed its histogram check in verify');
  };

  return {
    id: 'smp',
    title: 'Spike B: SMP scaling, WFI parking, fences and RVWMO',
    spike: 'B',
    cases: [...scaleCases, ...litmusCases, ...parkCases],
    verify,
  };
}
