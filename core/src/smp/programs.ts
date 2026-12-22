/**
 * Guest programs used by the SMP stress tests and benchmarks.
 *
 * They are assembled from the same RV32IMA assembler the core tests use, so
 * the guest path under test is the real interpreter + A extension, not a JS
 * model of it.
 */

import { assemble, type Assembled } from '../cpu/asm.ts';

export const SMP_RAM_BASE = 0x80000000;
export const SMP_DATA = {
  counter: SMP_RAM_BASE + 0x8000,
  cell: SMP_RAM_BASE + 0x8004,
  lock: SMP_RAM_BASE + 0x8008,
  out: SMP_RAM_BASE + 0x800c,
  done: SMP_RAM_BASE + 0x8010,
} as const;

const EXIT = '  li a7, 93\n  ecall\n';

/** Every hart adds 1 to a shared word `iters` times. */
export function amoCounterProgram(iters: number): Assembled {
  return assemble(
    `  li a1, ${SMP_DATA.counter}\n` +
      `  li a2, ${iters}\n` +
      `  li a3, 1\n` +
      `loop:\n` +
      `  amoadd.w a0, a3, (a1)\n` +
      `  addi a2, a2, -1\n` +
      `  bnez a2, loop\n` +
      EXIT,
    { base: SMP_RAM_BASE },
  );
}

/** Every hart takes an LR/SC spinlock `iters` times and increments a cell. */
export function lrscLockProgram(iters: number): Assembled {
  return assemble(
    `  li a1, ${SMP_DATA.lock}\n` +
      `  li a2, ${SMP_DATA.cell}\n` +
      `  li a3, ${iters}\n` +
      `outer:\n` +
      `  lr.w a0, (a1)\n` +
      `  bnez a0, outer\n` +
      `  li a4, 1\n` +
      `  sc.w a0, a4, (a1)\n` +
      `  bnez a0, outer\n` +
      `  lw a5, (a2)\n` +
      `  addi a5, a5, 1\n` +
      `  sw a5, (a2)\n` +
      `  sw zero, (a1)\n` +
      `  addi a3, a3, -1\n` +
      `  bnez a3, outer\n` +
      EXIT,
    { base: SMP_RAM_BASE },
  );
}

/**
 * Parallel-compute workload for the scaling KPI: each hart runs `iters` rounds
 * of pure register ALU (no shared memory, no locks) and only touches the shared
 * word once, at the end. This is the `make -j` shape - long independent work
 * with a single synchronization point - as opposed to `amoCounterProgram`,
 * where every iteration is a contended atomic.
 */
export function parallelComputeProgram(iters: number): Assembled {
  return assemble(
    `  li a2, ${iters}\n` +
      `loop:\n` +
      `  addi a3, a3, 1\n` +
      `  xor a4, a4, a3\n` +
      `  srli a5, a4, 3\n` +
      `  add a6, a6, a5\n` +
      `  sub a7, a7, a5\n` +
      `  addi a2, a2, -1\n` +
      `  bnez a2, loop\n` +
      `  li t1, ${SMP_DATA.done}\n` +
      `  li t2, 1\n` +
      `  amoadd.w t3, t2, (t1)\n` +
      EXIT,
    { base: SMP_RAM_BASE },
  );
}

/** Each hart publishes its `mhartid`, proving per-hart architectural state. */
export function hartIdProgram(): Assembled {
  return assemble(`  csrr a0, mhartid\n` + `  li a1, ${SMP_DATA.out}\n` + `  sw a0, (a1)\n` + EXIT, {
    base: SMP_RAM_BASE,
  });
}

// ---------------------------------------------------------------------------
// Spike B: WFI parking, the no-spin control, and memory-model litmus tests.
// ---------------------------------------------------------------------------

/** CLINT addresses the programs below program directly (QEMU `virt` layout). */
const MTIMECMP = 0x02004000;
const MTIME = 0x0200bff8;

/**
 * Arm this hart's timer for `deltaTicks` mtime ticks (10 MHz) and WFI until
 * `count` timer interrupts have actually been taken (the handler counts, not
 * the WFI site: a park that resumes early - the host caps each wait - must not
 * be mistaken for an interrupt). Each WFI parks the worker in `Atomics.wait`
 * until the deadline; the handler re-arms for the next round. Exits through the
 * syscall ABI when the count is done, so a run that busy-spins instead of
 * parking retires millions of instructions and burns a core - which is exactly
 * what the test asserts against.
 */
export function wfiTimerProgram(count: number, deltaTicks: number): Assembled {
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(deltaTicks) || deltaTicks < 1)
    throw new RangeError('invalid WFI timer parameters');
  return assemble(
    `  csrr a1, mhartid\n` +
      `  li a0, ${MTIMECMP}\n` +
      `  slli t1, a1, 3\n` +
      `  add a0, a0, t1\n` + // a0 = &mtimecmp[hart]
      `  lla t0, handler\n` +
      `  csrw mtvec, t0\n` +
      `  li t1, 0x80\n` +
      `  csrs mie, t1\n` + // MTIE
      `  li t1, 0x8\n` +
      `  csrs mstatus, t1\n` + // MIE
      `  li a2, 0\n` + // interrupt count, incremented by the handler only
      `  li t2, ${MTIME}\n` +
      `  lw t4, (t2)\n` +
      `  li t5, ${deltaTicks}\n` +
      `  add t4, t4, t5\n` +
      `  sw zero, 4(a0)\n` + // mtimecmp hi: the test never runs past 2^32 ticks (429 s)
      `  sw t4, (a0)\n` +
      `wait:\n` +
      `  wfi\n` +
      `  li t6, ${count}\n` +
      `  blt a2, t6, wait\n` +
      `  li a0, 0\n` + // a0 holds &mtimecmp[hart]; exit codes must be deterministic
      `  li a7, 93\n` +
      `  ecall\n` +
      `handler:\n` +
      `  addi a2, a2, 1\n` +
      `  li t2, ${MTIME}\n` +
      `  lw t4, (t2)\n` +
      `  li t5, ${deltaTicks}\n` +
      `  add t4, t4, t5\n` +
      `  csrr t3, mhartid\n` +
      `  li t1, ${MTIMECMP}\n` +
      `  slli t3, t3, 3\n` +
      `  add t1, t1, t3\n` +
      `  sw zero, 4(t1)\n` +
      `  sw t4, (t1)\n` +
      `  mret\n`,
    { base: SMP_RAM_BASE },
  );
}

/**
 * The no-spin control: read `mtime` in a tight loop until `deltaTicks` have
 * elapsed, then exit. Same wall-clock window as `wfiTimerProgram`, but it holds
 * a host core the whole time - the baseline the parked variant is compared
 * against.
 */
export function spinTimerProgram(deltaTicks: number): Assembled {
  if (!Number.isInteger(deltaTicks) || deltaTicks < 1) throw new RangeError('invalid spin duration');
  return assemble(
    `  li t2, ${MTIME}\n` +
      `  li t5, ${deltaTicks}\n` +
      `wait:\n` +
      `  lw t4, (t2)\n` +
      `  bltu t4, t5, wait\n` +
      `  li a0, 0\n` +
      `  li a7, 93\n` +
      `  ecall\n`,
    { base: SMP_RAM_BASE },
  );
}

/** Shared words the litmus programs use; kept clear of `SMP_DATA`. */
export const LITMUS_DATA = {
  x: SMP_RAM_BASE + 0x8200,
  y: SMP_RAM_BASE + 0x8204,
  out0: SMP_RAM_BASE + 0x8208,
  out1: SMP_RAM_BASE + 0x820c,
  // 5 words: buckets 0..3 are outcomes (first*2 + second), bucket 4 is the
  // bounded-poll timeout in the atomic MP program.
  hist: SMP_RAM_BASE + 0x8210,
  cnt: SMP_RAM_BASE + 0x8224, // monotone barrier counter: +1 per arrival, +2 per barrier
} as const;

/**
 * A two-party barrier built on a monotone counter: each hart issues one
 * `amoadd.w` and then reads the counter with `lr.w` (a real atomic load through
 * the channel, not a plain load whose visibility the memory model does not
 * promise) until both have arrived. `target` lives in `a3` and advances by two
 * per barrier on both harts, so the counter never resets and no arrival can be
 * lost. Clobbers `t5`, `t6`.
 */
function barrier(id: number): string {
  return (
    `  li t6, 1\n` +
    `  amoadd.w zero, t6, (a4)\n` +
    `bar${id}_spin:\n` +
    `  lr.w t5, (a4)\n` +
    `  blt t5, a3, bar${id}_spin\n` +
    `  addi a3, a3, 2\n`
  );
}

const LITMUS_PROLOGUE =
  `  csrr a0, mhartid\n` +
  `  li a4, ${LITMUS_DATA.cnt}\n` +
  `  li a5, ${LITMUS_DATA.x}\n` +
  `  li a6, ${LITMUS_DATA.y}\n` +
  `  li a7, ${LITMUS_DATA.hist}\n` +
  `  li a3, 2\n` +
  `  li a2, 0\n`;

function litmusEpilogue(rounds: number, id: string): string {
  // a0 still holds mhartid; zero it so both harts exit with code 0.
  return (
    `  addi a2, a2, 1\n` +
    `  li t6, ${rounds}\n` +
    `  blt a2, t6, ${id}\n` +
    `  li a0, 0\n` +
    `  li a7, 93\n` +
    `  ecall\n`
  );
}

/**
 * Message passing (MP): hart 0 stores `x = 1` then `y = 1`; hart 1 reads `y`
 * then `x` and buckets the outcome. `hist[2]` (y=1, x=0) is the outcome that
 * must never appear: the write of x happens-before the write of y, so a reader
 * that observes y must observe x. Reset happens between two barriers, so no
 * round can read another round's state.
 */
export function litmusMpProgram(rounds: number): Assembled {
  if (!Number.isInteger(rounds) || rounds < 1) throw new RangeError('invalid round count');
  return assemble(
    LITMUS_PROLOGUE +
      `  bnez a0, mp_read\n` +
      `mp_write:\n` +
      barrier(1) +
      `  li t0, 1\n` +
      `  sw t0, (a5)\n` +
      `  sw t0, (a6)\n` +
      barrier(2) +
      `  sw zero, (a5)\n` +
      `  sw zero, (a6)\n` +
      litmusEpilogue(rounds, 'mp_write') +
      `mp_read:\n` +
      barrier(3) +
      `  lw t1, (a6)\n` +
      `  lw t2, (a5)\n` +
      `  slli t1, t1, 1\n` +
      `  add t1, t1, t2\n` +
      `  slli t1, t1, 2\n` +
      `  add t1, t1, a7\n` +
      `  lw t4, (t1)\n` +
      `  addi t4, t4, 1\n` +
      `  sw t4, (t1)\n` +
      barrier(4) +
      litmusEpilogue(rounds, 'mp_read'),
    { base: SMP_RAM_BASE },
  );
}

/**
 * Atomic message passing: like MP, but the flag is published with `amoswap.w`
 * (a Wasm atomic RMW through the channel) and the reader polls it with plain
 * loads before reading `x`. This is the pattern a guest kernel uses to publish
 * a structure: `hist[2]` must stay zero, and a flag that never becomes visible
 * lands in `hist[3]` (the bounded-poll timeout) instead of hanging the run.
 */
export function litmusAtomicMpProgram(rounds: number): Assembled {
  if (!Number.isInteger(rounds) || rounds < 1) throw new RangeError('invalid round count');
  return assemble(
    LITMUS_PROLOGUE +
      `  bnez a0, amp_read\n` +
      `amp_write:\n` +
      barrier(1) +
      `  li t0, 1\n` +
      `  sw t0, (a5)\n` +
      `  amoswap.w t3, t0, (a6)\n` +
      barrier(2) +
      `  sw zero, (a5)\n` +
      `  sw zero, (a6)\n` +
      litmusEpilogue(rounds, 'amp_write') +
      `amp_read:\n` +
      barrier(3) +
      `  li t6, 1\n` +
      `  li t0, 10000000\n` +
      `amp_spin:\n` +
      `  lw t1, (a6)\n` +
      `  beq t1, t6, amp_got\n` +
      `  addi t0, t0, -1\n` +
      `  bnez t0, amp_spin\n` +
      `  li t1, 4\n` + // bounded poll expired: bucket 4 = "flag never observed"
      `  j amp_store\n` +
      `amp_got:\n` +
      `  lw t2, (a5)\n` +
      `  slli t1, t1, 1\n` +
      `  add t1, t1, t2\n` + // y*2 + x in 0..3
      `amp_store:\n` +
      `  slli t1, t1, 2\n` +
      `  add t1, t1, a7\n` +
      `  lw t4, (t1)\n` +
      `  addi t4, t4, 1\n` +
      `  sw t4, (t1)\n` +
      barrier(4) +
      litmusEpilogue(rounds, 'amp_read'),
    { base: SMP_RAM_BASE },
  );
}

/**
 * Store buffering (SB): hart 0 stores x then reads y, hart 1 stores y then
 * reads x, then hart 0 buckets the joint outcome (both reads in one word, so
 * the pair is observed atomically between two barriers). The (0,0) outcome is
 * forbidden by sequential consistency and allowed by RVWMO - it is the litmus
 * that tells the spike whether plain shared loads and stores on a
 * SharedArrayBuffer behave SC on this host or weaker.
 */
export function litmusSbProgram(rounds: number): Assembled {
  if (!Number.isInteger(rounds) || rounds < 1) throw new RangeError('invalid round count');
  return assemble(
    LITMUS_PROLOGUE +
      `  li s0, ${LITMUS_DATA.out0}\n` +
      `  li s1, ${LITMUS_DATA.out1}\n` +
      `  bnez a0, sb_read\n` +
      `sb_write:\n` +
      barrier(1) +
      `  li t0, 1\n` +
      `  sw t0, (a5)\n` +
      `  lw t1, (a6)\n` +
      `  sw t1, (s0)\n` +
      barrier(2) +
      `  lw t1, (s0)\n` +
      `  lw t2, (s1)\n` +
      `  slli t1, t1, 1\n` +
      `  add t1, t1, t2\n` +
      `  slli t1, t1, 2\n` +
      `  add t1, t1, a7\n` +
      `  lw t4, (t1)\n` +
      `  addi t4, t4, 1\n` +
      `  sw t4, (t1)\n` +
      `  sw zero, (a5)\n` +
      `  sw zero, (a6)\n` +
      `  sw zero, (s0)\n` +
      `  sw zero, (s1)\n` +
      litmusEpilogue(rounds, 'sb_write') +
      `sb_read:\n` +
      barrier(3) +
      `  li t0, 1\n` +
      `  sw t0, (a6)\n` +
      `  lw t1, (a5)\n` +
      `  sw t1, (s1)\n` +
      barrier(4) +
      litmusEpilogue(rounds, 'sb_read'),
    { base: SMP_RAM_BASE },
  );
}

/** Read the 5-bucket litmus outcome histogram out of shared guest RAM. */
export function readHistogram(memory: WebAssembly.Memory, rounds: number): number[] {
  const view = new Int32Array(memory.buffer, LITMUS_DATA.hist - SMP_RAM_BASE, 5);
  const hist = Array.from(view);
  const total = hist.reduce((a, b) => a + b, 0);
  if (total !== rounds)
    throw new Error(`litmus histogram total ${total} != rounds ${rounds} (a hart died early?)`);
  return hist;
}
