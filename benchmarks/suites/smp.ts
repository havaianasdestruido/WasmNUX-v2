/**
 * Spike B suite: N vCPU workers on shared memory.
 *
 * Three cases, each answering a question the spike report has to answer with
 * numbers instead of adjectives:
 *
 *  1. `scaling` — weak-scaling throughput: every hart runs the same fixed
 *     compute workload, so ideal scaling keeps wall time flat while total
 *     instructions grow with the hart count. The KPI (ROADMAP §4) is ≥0.8×
 *     per core; on a 2-vCPU host the 4- and 8-hart points document
 *     oversubscription rather than efficiency. The wall time includes worker
 *     spawn and the start barrier — that is what a `make -j` pays too.
 *  2. `idle` — the "no spin" property: four harts wait out the same 1 s
 *     CLINT deadline either parked in WFI (`Atomics.wait`, this suite's
 *     subject) or busy-waiting on mtime (the behaviour Spike B replaces).
 *     The metric is host CPU milliseconds for the whole run, not guest
 *     throughput: the two variants retire wildly different instruction
 *     counts on purpose.
 *  3. `amo-contention` — every hart hammering one shared counter with
 *     `amoadd.w`. The curve is the cross-hart price of the channel lock
 *     ADR-0004 measured single-threaded (≈33× a plain access).
 *
 * Correctness is checked inside every repetition: scaling runs must retire
 * the checksum the host computes for the same loop, contention runs must
 * land on harts×iterations, and a stall or a wrong answer throws instead of
 * producing a sample.
 */

import { assemble, SMP_DATA } from '@wasmnux/core';
// Relative, not `@wasmnux/core/smp/runtime.ts`: the vitest alias only maps
// the package root, and the suite is Node-only anyway (see the registry).
import { runSmp } from '../../core/src/smp/runtime.ts';
import { RAM_BASE, STACK_TOP } from '../src/guest.ts';
import type { BenchCase, Outcome, Suite } from '../src/types.ts';

/** QEMU virt CLINT timebase: 10 MHz → 10_000 ticks per millisecond. */
const TICKS_PER_MS = 10_000;
const DEADLINE_MS = 1_000;
const DEADLINE_TICKS = DEADLINE_MS * TICKS_PER_MS;
/** CLINT mtimecmp register for `hart` (base 0x02004000, 8 bytes apart). */
const MTIMECMP = 0x02004000;
const MTIME = 0x0200bff8;

/** The scaling loop's checksum, computed the way the guest computes it. */
export function arithChecksum(iterations: number): number {
  let t2 = 0;
  let t3 = 0;
  for (let i = 0; i < iterations; i++) {
    t2 = (t2 + i) | 0;
    t3 = (t3 ^ t2) | 0;
  }
  return (t2 + t3) | 0;
}

interface RunOutcome {
  ms: number;
  instructions: number;
  /** Process CPU time (all worker threads included) spent inside this run. */
  cpuMs: number;
  exitCodes: number[];
  /** Final shared counter, for the contention case. */
  counter?: number;
  /** Engine counters summed over the harts (JIT scaling variants). */
  regionsCompiled?: number;
  jitInstructions?: number;
}

/** One end-to-end `runSmp`, timed (and CPU-accounted) from before the
 * workers spawn: setup is part of the parallel-workload cost measured here. */
async function runHarts(
  harts: number,
  program: Uint8Array,
  budget: number,
  timeoutMs: number,
  jit = false,
): Promise<RunOutcome> {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const run = await runSmp({
    harts,
    program,
    entry: RAM_BASE,
    stackTop: STACK_TOP,
    budget,
    timeoutMs,
    jit,
  });
  const ms = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  const stops = run.harts.map((h) => h.stop);
  if (stops.some((s) => s !== 'exit'))
    throw new Error(`smp run stopped with ${stops.join(',')} instead of exit (timeout ${timeoutMs} ms)`);
  const view = new Int32Array(run.memory.buffer);
  const sumStat = (key: string): number => run.harts.reduce((sum, h) => sum + (h.stats?.[key] ?? 0), 0);
  return {
    ms,
    instructions: run.harts.reduce((sum, h) => sum + h.instret, 0),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    exitCodes: run.harts.map((h) => h.exitCode),
    counter: view[(SMP_DATA.counter - RAM_BASE) >> 2],
    regionsCompiled: sumStat('regionsCompiled'),
    jitInstructions: sumStat('jitInstructions'),
  };
}

function toOutcome(o: RunOutcome, meta: Record<string, string | number | boolean>): Outcome {
  return { ms: o.ms, instructions: o.instructions, stats: { cpuMs: o.cpuMs }, meta };
}

/** Fixed ALU loop; every hart runs the identical program, so every hart must
 * retire the identical checksum. */
function computeProgram(iterations: number): Uint8Array {
  const src = [
    '  .text',
    `  li sp, 0x${STACK_TOP.toString(16)}`,
    '  li t0, 0',
    `  li t1, ${iterations}`,
    'loop:',
    '  add t2, t2, t0',
    '  xor t3, t3, t2',
    '  addi t0, t0, 1',
    '  blt t0, t1, loop',
    '  add a0, t2, t3',
    '  li a7, 93',
    '  ecall',
  ].join('\n');
  return assemble(src, { base: RAM_BASE }).bytes;
}

/** Arm this hart's mtimecmp one deadline out, enable MTIE, park in WFI.
 * mstatus.MIE stays 0, so the deadline resumes execution after the WFI
 * without a trap — the wake path Spike B commit 1 built. */
function parkProgram(): Uint8Array {
  const src = [
    '  .text',
    `  li sp, 0x${STACK_TOP.toString(16)}`,
    '  csrr t6, mhartid',
    '  slli t6, t6, 3',
    `  li a1, 0x${MTIMECMP.toString(16)}`,
    '  add a1, a1, t6',
    `  li t0, 0x${MTIME.toString(16)}`,
    '  lw t1, 0(t0)',
    `  li t2, ${DEADLINE_TICKS}`,
    '  add t1, t1, t2',
    '  sw t1, 0(a1)',
    '  sw zero, 4(a1)',
    '  li t5, 128',
    '  csrw mie, t5',
    '  wfi',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
  ].join('\n');
  return assemble(src, { base: RAM_BASE }).bytes;
}

/** The behaviour parking replaces: read mtime until the same deadline. */
function spinProgram(): Uint8Array {
  const src = [
    '  .text',
    `  li sp, 0x${STACK_TOP.toString(16)}`,
    `  li t0, 0x${MTIME.toString(16)}`,
    '  lw t4, 0(t0)',
    `  li t2, ${DEADLINE_TICKS}`,
    '  add t4, t4, t2',
    'spin:',
    '  lw t3, 0(t0)',
    '  blt t3, t4, spin',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
  ].join('\n');
  return assemble(src, { base: RAM_BASE }).bytes;
}

/** Every hart `amoadd.w`s its share into one shared counter. */
function contentionProgram(amoPerHart: number): Uint8Array {
  const src = [
    '  .text',
    `  li sp, 0x${STACK_TOP.toString(16)}`,
    `  li a0, 0x${SMP_DATA.counter.toString(16)}`,
    `  li t1, ${amoPerHart}`,
    'loop:',
    '  li t2, 1',
    '  amoadd.w t3, t2, (a0)',
    '  addi t1, t1, -1',
    '  bnez t1, loop',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
  ].join('\n');
  return assemble(src, { base: RAM_BASE }).bytes;
}

function scalingCase(iterations: number, expected: number): BenchCase {
  const program = computeProgram(iterations);
  // Interp curve first (the reference), then the same work with the region
  // JIT on: the ALU loop has no stores, so under SMP it is fully compilable
  // and this pair is the JIT-SMP speedup the spike report quotes.
  const configs: Array<{ harts: number; jit: boolean }> = [
    { harts: 1, jit: false },
    { harts: 2, jit: false },
    { harts: 4, jit: false },
    { harts: 8, jit: false },
    { harts: 1, jit: true },
    { harts: 2, jit: true },
    { harts: 4, jit: true },
  ];
  return {
    name: 'scaling',
    description: `weak scaling: every hart runs the same ${iterations}-instruction ALU loop; wall time includes worker spawn`,
    variants: configs.map(({ harts, jit }) => ({
      name: `${harts} hart${harts > 1 ? 's' : ''}${jit ? ' jit' : ''}`,
      run: async (): Promise<Outcome> => {
        const o = await runHarts(harts, program, iterations * 8 + 10_000, 30_000, jit);
        if (o.exitCodes.some((c) => c !== expected))
          throw new Error(`checksum ${o.exitCodes.join(',')} != expected ${expected}`);
        if ((o.regionsCompiled ?? 0) > 0 !== jit)
          throw new Error(
            `jit=${jit} but regionsCompiled=${o.regionsCompiled} (the tier did not engage as configured)`,
          );
        return toOutcome(o, {
          harts,
          jit,
          iterations,
          checksum: expected,
          regionsCompiled: o.regionsCompiled ?? 0,
          jitInstructions: o.jitInstructions ?? 0,
        });
      },
    })),
  };
}

function idleCase(): BenchCase {
  const park = parkProgram();
  const spin = spinProgram();
  const harts = 4;
  const check = (o: RunOutcome): void => {
    if (o.exitCodes.some((c) => c !== 0)) throw new Error(`idle run exited ${o.exitCodes.join(',')}`);
    // The deadline is 1 s of wall time: finishing early means the wait never
    // happened, which is exactly the regression this case exists to catch.
    if (o.ms < DEADLINE_MS * 0.9)
      throw new Error(`idle run finished in ${o.ms.toFixed(0)} ms, before its deadline`);
  };
  const meta = (o: RunOutcome): Record<string, string | number | boolean> => ({
    harts,
    deadlineMs: DEADLINE_MS,
    cpuMs: o.cpuMs,
  });
  return {
    name: 'idle',
    description: `${harts} harts waiting out a ${DEADLINE_MS} ms CLINT deadline: WFI park vs busy mtime spin`,
    showMeta: true,
    metric: {
      name: 'cpu ms',
      value: (best, stats) => stats?.cpuMs ?? best.ms,
      digits: 0,
      lowerIsBetter: true,
    },
    variants: [
      {
        name: `${harts} harts wfi-park`,
        run: async (): Promise<Outcome> => {
          // Parks cost no guest instructions to speak of; the budget only has
          // to cover the arm-and-WFI prologue plus the wake.
          const o = await runHarts(harts, park, 1_000_000, 30_000);
          check(o);
          return toOutcome(o, meta(o));
        },
      },
      {
        name: `${harts} harts spin-wait`,
        run: async (): Promise<Outcome> => {
          // The spin loop retires instructions for the whole second; the
          // budget bounds it in case mtime stops advancing.
          const o = await runHarts(harts, spin, 2_000_000_000, 30_000);
          check(o);
          return toOutcome(o, meta(o));
        },
      },
    ],
  };
}

function contentionCase(amoPerHart: number): BenchCase {
  const program = contentionProgram(amoPerHart);
  return {
    name: 'amo-contention',
    description: `${amoPerHart} amoadd.w per hart on one shared counter; the curve is the cross-hart lock cost`,
    showMeta: true,
    variants: [1, 2, 4].map((harts) => ({
      name: `${harts} hart${harts > 1 ? 's' : ''}`,
      run: async (): Promise<Outcome> => {
        const o = await runHarts(harts, program, amoPerHart * 16 + 10_000, 60_000);
        if (o.counter !== harts * amoPerHart)
          throw new Error(`contention counter is ${o.counter}, expected ${harts * amoPerHart}`);
        return toOutcome(o, { harts, amoPerHart, counter: o.counter ?? -1 });
      },
    })),
  };
}

/** Spike B suite. `scale` multiplies the instruction counts of the timed
 * cases; the idle deadline is wall time and does not scale. */
export function smpSuite(scale = 1): Suite {
  const s = Math.max(0.01, scale);
  const iterations = Math.max(1_000, Math.round(2_000_000 * s));
  const amoPerHart = Math.max(500, Math.round(300_000 * s));
  return {
    id: 'smp',
    title: 'Spike B: SMP workers, idle parking, atomics',
    spike: 'B',
    cases: [scalingCase(iterations, arithChecksum(iterations)), idleCase(), contentionCase(amoPerHart)],
  };
}
