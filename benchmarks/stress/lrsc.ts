/**
 * LR/SC lost-update stress (Spike B, §4.4 of docs/spikes/spike-b-smp.md).
 *
 * Runs `runs` iterations of the spinlock workload at four harts and fails
 * loudly if the shared cell ever comes up short. Before the fix in fa1ee19
 * this caught 1-2 failures per 60 runs on the JIT tiers; after it, 0/40.
 *
 *   npx tsx benchmarks/stress/lrsc.ts [runs=60] [iters=512]
 */
import { SMP_DATA, SMP_RAM_BASE, lrscLockProgram, runSmp } from '@wasmnux/core';

const runs = Number(process.argv[2] ?? 60);
const iters = Number(process.argv[3] ?? 512);
const expected = iters * 4;
const tiers: Array<[string, boolean | object]> = [
  ['interpreter', false],
  ['jit globals/trap', { config: { regalloc: 'globals', bounds: 'trap' } }],
  ['jit memory/inline', { config: { regalloc: 'memory', bounds: 'inline' } }],
];

let failed = 0;
for (const [name, jit] of tiers) {
  let bad = 0;
  for (let i = 0; i < runs; i++) {
    const { harts, memory } = await runSmp({
      harts: 4,
      program: lrscLockProgram(iters).bytes,
      entry: SMP_RAM_BASE,
      stackTop: 0x81000000,
      budget: 500_000_000,
      timeoutMs: 30_000,
      jit,
    });
    const cell = new Int32Array(memory.buffer, SMP_DATA.cell - SMP_RAM_BASE, 1)[0]!;
    if (cell !== expected || harts.some((h) => h.stop !== 'exit')) {
      bad++;
      console.error(`${name} run ${i}: cell ${cell} != ${expected}`);
    }
  }
  console.log(`${name}: ${bad}/${runs} failed`);
  failed += bad;
}
process.exit(failed === 0 ? 0 : 1);
