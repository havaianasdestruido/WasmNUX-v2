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

/**
 * Every hart takes an LR/SC spinlock `iters` times and increments a cell.
 *
 * The unlock is an `amoswap`, not a plain store: a plain release can be
 * reordered against the critical-section stores by the compilation pipeline
 * (racing plain accesses carry no ordering guarantee under the JS/Wasm memory
 * model), which lets a second hart acquire while the first is still in its
 * section and loses updates. A pure-JS mirror of the plain-release algorithm
 * lost updates in 2-5 runs out of 60; with the atomic unlock it is clean.
 * The interpreter had masked the bug by serialising every store through the
 * global write lock. The `.aqrl` suffixes are what real RISC-V hardware
 * needs; our tiers lower every AMO to sequentially consistent anyway.
 */
export function lrscLockProgram(iters: number): Assembled {
  return assemble(
    `  li a1, ${SMP_DATA.lock}\n` +
      `  li a2, ${SMP_DATA.cell}\n` +
      `  li a3, ${iters}\n` +
      // The loop header must be a compilable instruction: LR/SC are slow-path
      // (see encoding.ts), and a region that would start at `lr.w` compiles to
      // nothing, which would demote the whole program to the interpreter.
      `outer:\n` +
      `  nop\n` +
      `  lr.w a0, (a1)\n` +
      `  bnez a0, outer\n` +
      `  li a4, 1\n` +
      `  sc.w.aqrl a0, a4, (a1)\n` +
      `  bnez a0, outer\n` +
      `  lw a5, (a2)\n` +
      `  addi a5, a5, 1\n` +
      `  sw a5, (a2)\n` +
      `  amoswap.w.aqrl a6, zero, (a1)\n` +
      `  addi a3, a3, -1\n` +
      `  bnez a3, outer\n` +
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

/**
 * Arm the CLINT timer for `ticks` (10 MHz timebase) and WFI; the handler
 * powers off with 42. Used by the WFI-parking benchmark: a parked hart must
 * sleep until the deadline without burning host CPU.
 */
export function wfiTimerProgram(ticks: number): Assembled {
  return assemble(
    `_start:
  la t0, handler
  csrw mtvec, t0
  li t1, 0x80
  csrw mie, t1
  li t1, 8
  csrs mstatus, t1
  li t0, 0x0200bff8
  lw t1, 0(t0)
  lw t2, 4(t0)
  li t3, ${ticks}
  add t4, t1, t3
  sltu t5, t4, t1
  add t2, t2, t5
  li t0, 0x02004000
  sw t4, 0(t0)
  sw t2, 4(t0)
  wfi
  li a7, 93
  li a0, 1
  ecall
handler:
  li a7, 1002
  li a0, 42
  ecall
`,
    { base: SMP_RAM_BASE },
  );
}

/**
 * Burn `iters` loop iterations and exit 42: the busy-wait baseline the
 * WFI-parking benchmark compares host CPU time against.
 */
export function wfiBusyProgram(iters: number): Assembled {
  return assemble(
    `  li t0, ${iters}
loop:
  addi t0, t0, -1
  bnez t0, loop
  li a7, 93
  li a0, 42
  ecall
`,
    { base: SMP_RAM_BASE },
  );
}
