/**
 * JIT SMP: N vCPU workers running compiled regions on one shared memory
 * (ROADMAP §5 Spike B). Every program is run under the interpreter and under
 * the JIT - in both register-file layouts - and the architectural results must
 * match: same shared cells, same exit codes, same hart ids, and (where the
 * program is deterministic) the same retired-instruction count.
 */

import { describe, expect, it } from 'vitest';
import {
  amoCounterProgram,
  hartIdProgram,
  lrscLockProgram,
  runSmp,
  SMP_DATA,
  type EngineOptions,
} from '../src/index.ts';

const HARTS = 4;
const ITERS = 256;
const ENTRY = 0x80000000;
const STACK_TOP = 0x81000000;

const JIT_VARIANTS: Array<{ name: string; jit: boolean | EngineOptions }> = [
  { name: 'globals/trap', jit: true },
  { name: 'memory/inline', jit: { config: { regalloc: 'memory', bounds: 'inline' } } },
];

async function run(program: Uint8Array, jit: boolean | EngineOptions | undefined, budget: number) {
  return runSmp({
    harts: HARTS,
    program,
    entry: ENTRY,
    stackTop: STACK_TOP,
    budget,
    timeoutMs: 30_000,
    jit,
  });
}

/** Guest RAM offset of a SMP_DATA word, as a view over the shared memory. */
function word(memory: WebAssembly.Memory, addr: number): number {
  return new Int32Array(memory.buffer, addr - 0x80000000, 1)[0]!;
}

describe('JIT SMP', () => {
  it('matches the interpreter on the AMO counter, including the retired count', async () => {
    const program = amoCounterProgram(ITERS).bytes;
    const interp = await run(program, false, 5_000_000);
    const interpCount = word(interp.memory, SMP_DATA.counter);
    expect(interpCount).toBe(HARTS * ITERS);
    for (const h of interp.harts) {
      expect(h.stop).toBe('exit');
      // a0 carries the last amoadd's old value out of the exit syscall; the
      // counter cell above is the result that matters.
      expect(h.jitInstructions).toBe(0);
    }

    for (const v of JIT_VARIANTS) {
      const jit = await run(program, v.jit, 5_000_000);
      expect(word(jit.memory, SMP_DATA.counter), v.name).toBe(HARTS * ITERS);
      for (const h of jit.harts) {
        expect(h.stop, `${v.name} hart ${h.hartId}`).toBe('exit');
        // The JIT must actually have compiled the majority of the program:
        // this is JIT SMP, not a relabelled interpreter run. (The region
        // threshold fires ~32 iterations into the loop, so a small slice is
        // always interpreted.)
        expect(h.jitInstructions ?? 0, `${v.name} hart ${h.hartId}`).toBeGreaterThan(h.instret * 0.5);
        expect(h.regionsCompiled ?? 0, `${v.name} hart ${h.hartId}`).toBeGreaterThan(0);
        // The AMO counter has no retries or input: the count is deterministic.
        expect(h.instret, `${v.name} hart ${h.hartId}`).toBe(interp.harts[h.hartId]!.instret);
      }
    }
  }, 60_000);

  it('preserves mutual exclusion under the JIT LR/SC spinlock', async () => {
    const program = lrscLockProgram(ITERS).bytes;
    for (const v of [
      { name: 'interp', jit: undefined as boolean | EngineOptions | undefined },
      ...JIT_VARIANTS,
    ]) {
      const runResult = await run(program, v.jit, 20_000_000);
      // Every increment happened under the lock: no lost updates.
      expect(word(runResult.memory, SMP_DATA.cell), v.name).toBe(HARTS * ITERS);
      for (const h of runResult.harts) {
        expect(h.stop, `${v.name} hart ${h.hartId}`).toBe('exit');
        expect(h.exitCode, `${v.name} hart ${h.hartId}`).toBe(0);
      }
    }
  }, 60_000);

  it('keeps per-hart architectural state under the JIT', async () => {
    const program = hartIdProgram().bytes;
    const interp = await run(program, false, 100_000);
    for (const v of JIT_VARIANTS) {
      const jit = await run(program, v.jit, 100_000);
      for (let h = 0; h < HARTS; h++) {
        expect(jit.harts[h]!.regs, `${v.name} hart ${h}`).toEqual(interp.harts[h]!.regs);
        expect(jit.harts[h]!.instret, `${v.name} hart ${h}`).toBe(interp.harts[h]!.instret);
      }
    }
  }, 60_000);
});
