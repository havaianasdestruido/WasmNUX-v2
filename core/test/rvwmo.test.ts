/**
 * Spike B: memory-model validation - do guest atomics map onto Wasm atomics,
 * and what ordering do plain shared loads and stores actually give?
 *
 * The litmus tests run as real guest programs on two worker harts sharing one
 * `WebAssembly.Memory`, synchronized by a monotone `amoadd`/`lr.w` barrier, and
 * bucket every round's outcome in shared RAM. What is asserted here is what the
 * design *requires*; what the spike report quotes is the full distribution -
 * the outcomes that are legal under RVWMO but not under sequential consistency
 * are measurements, not assertions, because V8 gives no portable guarantee for
 * non-atomic accesses to a SharedArrayBuffer.
 *
 * Buckets: index = first_read * 2 + second_read, plus bucket 4 for the atomic
 * MP program's bounded-poll timeout.
 */
import { describe, expect, it } from 'vitest';
import { runSmp } from '../src/smp/runtime.ts';
import {
  litmusAtomicMpProgram,
  litmusMpProgram,
  litmusSbProgram,
  readHistogram,
} from '../src/smp/programs.ts';

const ENTRY = 0x80000000;
const STACK_TOP = 0x81000000;
const ROUNDS = 10_000;

async function runLitmus(program: { bytes: Uint8Array }, rounds: number): Promise<number[]> {
  const run = await runSmp({
    harts: 2,
    program: program.bytes,
    entry: ENTRY,
    stackTop: STACK_TOP,
    budget: 500_000_000,
    timeoutMs: 60_000,
  });
  expect(run.harts.map((h) => h.stop)).toEqual(['exit', 'exit']);
  expect(run.harts.map((h) => h.exitCode)).toEqual([0, 0]);
  return readHistogram(run.memory, rounds);
}

describe('memory-model litmus', () => {
  it('MP: a reader that observes the flag never misses the payload', async () => {
    const hist = await runLitmus(litmusMpProgram(ROUNDS), ROUNDS);
    // hist[2] = (y=1, x=0): the write of x happens-before the write of y, so
    // this outcome would mean a plain shared load observed stores out of order.
    expect(hist[2]).toBe(0);
    expect(hist[0]! + hist[1]! + hist[3]!).toBe(ROUNDS);
  }, 60_000);

  it('atomic MP: publishing with amoswap.w makes the payload visible', async () => {
    const hist = await runLitmus(litmusAtomicMpProgram(ROUNDS), ROUNDS);
    expect(hist[4]).toBe(0); // the flag always became visible inside the poll bound
    expect(hist[2]).toBe(0); // (y=1, x=0) still forbidden with an atomic publish
    expect(hist[0]! + hist[1]! + hist[3]!).toBe(ROUNDS);
  }, 60_000);

  it('SB: every round lands in a legal bucket', async () => {
    const hist = await runLitmus(litmusSbProgram(ROUNDS), ROUNDS);
    expect(hist[0]! + hist[1]! + hist[2]! + hist[3]!).toBe(ROUNDS);
    // (0,0) = hist[0] is legal under RVWMO and forbidden under SC. Its count is
    // host-dependent (TSO hides it); the spike report records the measured
    // distribution rather than asserting an outcome the spec permits.
    expect(hist[0]!).toBeGreaterThanOrEqual(0);
  }, 60_000);
});
