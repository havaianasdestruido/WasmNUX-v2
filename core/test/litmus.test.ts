// RVWMO litmus tests (Spike B, commit 2): classic store-buffer and
// message-passing shapes run on two worker harts, asserting that outcomes
// the RISC-V memory model forbids never occur.
//
// Each test runs ONE `runSmp`: the guests loop K iterations themselves,
// synchronized by a generation/ack handshake in shared RAM, and bucket
// every (r0, r1) outcome into an in-guest histogram. That keeps worker
// spawn cost out of the iteration loop (a host-side loop needs ~200 ms
// per `runSmp`).
//
// The implementation under test serializes every guest store through the
// SMP channel lock and backs guest `fence` with a seqcst RMW (a host-wide
// full barrier), so the fenced shapes must behave like sequentially
// consistent: SB+fence forbids (r0,r1)=(0,0), MP+fence forbids (1,0).
// The unfenced shapes are observation-only — their weak outcomes are
// allowed by RVWMO and host-dependent (x86-TSO cannot exhibit them), so
// they only prove the harness records every iteration exactly once.
import { describe, expect, it } from 'vitest';
import { assemble } from '../src/index.ts';
import { runSmp } from '../src/smp/runtime.ts';

const ENTRY = 0x80000000;
const STACK_TOP = 0x81000000;
// Shared cells, laid out after the SMP_DATA block (…0x800c).
const X = 0x80008010;
const Y = 0x80008014;
const R0 = 0x80008018;
const R1 = 0x8000801c;
const GEN = 0x80008020; // coordinator publishes iteration+1 here
const ACK = 0x80008024; // second hart acknowledges completion here
const HIST = 0x80008028; // four outcome buckets: (r0<<1)|r1

function hex(addr: number): string {
  return `0x${addr.toString(16)}`;
}

/** Store-buffer shape: P0 x=1; [fence]; delay; r0=y — P1 y=1; [fence];
 * delay; r1=x. Hart0 is the coordinator: it resets x/y, publishes the
 * generation, runs its own ops, waits for the ack, and records the pair. */
function sbProgram(fenced: boolean, iterations: number): Uint8Array {
  const fence = fenced ? '  fence' : '';
  const src = [
    '  .text',
    `  li sp, ${hex(STACK_TOP)}`,
    '  csrr t6, mhartid',
    '  bnez t6, p1',
    '  li s0, 0',
    'loop0:',
    `  li t0, ${hex(X)}`,
    '  sw zero, 0(t0)',
    `  li t0, ${hex(Y)}`,
    '  sw zero, 0(t0)',
    '  addi t1, s0, 1',
    `  li t0, ${hex(GEN)}`,
    '  sw t1, 0(t0)',
    `  li t0, ${hex(X)}`,
    '  li t1, 1',
    '  sw t1, 0(t0)',
    fence,
    '  li t2, 64',
    'd0:',
    '  addi t2, t2, -1',
    '  bnez t2, d0',
    `  li t0, ${hex(Y)}`,
    '  lw t1, 0(t0)',
    `  li t0, ${hex(R0)}`,
    '  sw t1, 0(t0)',
    '  addi t1, s0, 1',
    'wait0:',
    `  li t0, ${hex(ACK)}`,
    '  lw t2, 0(t0)',
    '  bne t2, t1, wait0',
    `  li t0, ${hex(R0)}`,
    '  lw t1, 0(t0)',
    `  li t0, ${hex(R1)}`,
    '  lw t2, 0(t0)',
    '  slli t1, t1, 1',
    '  add t1, t1, t2',
    '  slli t1, t1, 2',
    `  li t0, ${hex(HIST)}`,
    '  add t0, t0, t1',
    '  lw t2, 0(t0)',
    '  addi t2, t2, 1',
    '  sw t2, 0(t0)',
    '  addi s0, s0, 1',
    `  li t1, ${iterations}`,
    '  blt s0, t1, loop0',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
    'p1:',
    '  li s0, 0',
    'loop1:',
    '  addi t1, s0, 1',
    'wait1:',
    `  li t0, ${hex(GEN)}`,
    '  lw t2, 0(t0)',
    '  bne t2, t1, wait1',
    `  li t0, ${hex(Y)}`,
    '  li t1, 1',
    '  sw t1, 0(t0)',
    fence,
    '  li t2, 64',
    'd1:',
    '  addi t2, t2, -1',
    '  bnez t2, d1',
    `  li t0, ${hex(X)}`,
    '  lw t1, 0(t0)',
    `  li t0, ${hex(R1)}`,
    '  sw t1, 0(t0)',
    '  addi t1, s0, 1',
    `  li t0, ${hex(ACK)}`,
    '  sw t1, 0(t0)',
    '  addi s0, s0, 1',
    `  li t1, ${iterations}`,
    '  blt s0, t1, loop1',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
  ].join('\n');
  return assemble(src, { base: ENTRY }).bytes;
}

/** Message-passing shape: P0 x=1; [fence]; delay; y=1 — P1 r0=y;
 * [fence]; r1=x. Both of P1's loads land in the histogram; the delay
 * between P0's stores widens the window a weak outcome would need. */
function mpProgram(fenced: boolean, iterations: number): Uint8Array {
  const fence = fenced ? '  fence' : '';
  const src = [
    '  .text',
    `  li sp, ${hex(STACK_TOP)}`,
    '  csrr t6, mhartid',
    '  bnez t6, p1',
    '  li s0, 0',
    'loop0:',
    `  li t0, ${hex(X)}`,
    '  sw zero, 0(t0)',
    `  li t0, ${hex(Y)}`,
    '  sw zero, 0(t0)',
    '  addi t1, s0, 1',
    `  li t0, ${hex(GEN)}`,
    '  sw t1, 0(t0)',
    `  li t0, ${hex(X)}`,
    '  li t1, 1',
    '  sw t1, 0(t0)',
    fence,
    '  li t2, 64',
    'd0:',
    '  addi t2, t2, -1',
    '  bnez t2, d0',
    `  li t0, ${hex(Y)}`,
    '  sw t1, 0(t0)',
    '  addi t1, s0, 1',
    'wait0:',
    `  li t0, ${hex(ACK)}`,
    '  lw t2, 0(t0)',
    '  bne t2, t1, wait0',
    `  li t0, ${hex(R0)}`,
    '  lw t1, 0(t0)',
    `  li t0, ${hex(R1)}`,
    '  lw t2, 0(t0)',
    '  slli t1, t1, 1',
    '  add t1, t1, t2',
    '  slli t1, t1, 2',
    `  li t0, ${hex(HIST)}`,
    '  add t0, t0, t1',
    '  lw t2, 0(t0)',
    '  addi t2, t2, 1',
    '  sw t2, 0(t0)',
    '  addi s0, s0, 1',
    `  li t1, ${iterations}`,
    '  blt s0, t1, loop0',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
    'p1:',
    '  li s0, 0',
    'loop1:',
    '  addi t1, s0, 1',
    'wait1:',
    `  li t0, ${hex(GEN)}`,
    '  lw t2, 0(t0)',
    '  bne t2, t1, wait1',
    `  li t0, ${hex(Y)}`,
    '  lw t1, 0(t0)',
    fence,
    `  li t0, ${hex(X)}`,
    '  lw t2, 0(t0)',
    `  li t0, ${hex(R0)}`,
    '  sw t1, 0(t0)',
    `  li t0, ${hex(R1)}`,
    '  sw t2, 0(t0)',
    '  addi t1, s0, 1',
    `  li t0, ${hex(ACK)}`,
    '  sw t1, 0(t0)',
    '  addi s0, s0, 1',
    `  li t1, ${iterations}`,
    '  blt s0, t1, loop1',
    '  li a0, 0',
    '  li a7, 93',
    '  ecall',
  ].join('\n');
  return assemble(src, { base: ENTRY }).bytes;
}

/** Run one litmus test and return its four histogram buckets, asserting the
 * protocol recorded exactly one outcome per iteration. `jit` re-runs the
 * same program through the region JIT (stores and fences are host steps
 * under SMP, so the ordering claims must hold for both tiers). */
async function runLitmus(program: Uint8Array, iterations: number, jit = false): Promise<number[]> {
  const run = await runSmp({
    harts: 2,
    program,
    entry: ENTRY,
    stackTop: STACK_TOP,
    // A compiled wait loop spins at JIT speed against the other hart's
    // host-stepped stores, so a JIT iteration retires far more instructions
    // than the same interpreted iteration (wall time stays ~0.5 ms). The
    // budget covers that; the handshake keeps both harts in lockstep.
    budget: jit ? 500_000_000 : 100_000_000,
    timeoutMs: 15_000,
    jit,
  });
  expect(run.harts.map((h) => h.stop)).toEqual(['exit', 'exit']);
  const view = new Int32Array(run.memory.buffer);
  const base = (HIST - ENTRY) >> 2;
  const hist = [view[base]!, view[base + 1]!, view[base + 2]!, view[base + 3]!];
  const total = hist.reduce((a, b) => a + b, 0);
  expect(total, 'exactly one recorded outcome per iteration').toBe(iterations);
  for (const bucket of hist) {
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThanOrEqual(iterations);
  }
  return hist;
}

describe('RVWMO litmus', () => {
  it('SB: every iteration records exactly one outcome (observation)', async () => {
    await runLitmus(sbProgram(false, 5_000), 5_000);
  }, 30_000);

  it('SB + fences: (0,0) is forbidden and never observed', async () => {
    const hist = await runLitmus(sbProgram(true, 50_000), 50_000);
    expect(hist[0]).toBe(0);
  }, 30_000);

  it('MP: every iteration records exactly one outcome (observation)', async () => {
    await runLitmus(mpProgram(false, 5_000), 5_000);
  }, 30_000);

  it('MP + fences: (1,0) is forbidden and never observed', async () => {
    const hist = await runLitmus(mpProgram(true, 50_000), 50_000);
    expect(hist[2]).toBe(0);
  }, 30_000);

  // Fewer iterations than the interpreted runs: the JIT-budget note in
  // runLitmus explains the instruction cost, and2000 samples still cover
  // the window the handshake opens every iteration.
  it('SB + fences under the JIT: (0,0) stays forbidden', async () => {
    const hist = await runLitmus(sbProgram(true, 2_000), 2_000, true);
    expect(hist[0]).toBe(0);
  }, 30_000);

  it('MP + fences under the JIT: (1,0) stays forbidden', async () => {
    const hist = await runLitmus(mpProgram(true, 2_000), 2_000, true);
    expect(hist[2]).toBe(0);
  }, 30_000);
});
