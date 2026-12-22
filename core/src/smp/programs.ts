/**
 * Guest programs used by the SMP stress tests and benchmarks.
 *
 * They are assembled from the same RV32IMA assembler the core tests use, so
 * the guest path under test is the real interpreter + A extension, not a JS
 * model of it.
 */

import { assemble, type Assembled } from '../cpu/asm.ts';

export const SMP_RAM_BASE = 0x80000000;
export const SMP_PRIVATE_STRIDE = 64;
export const SMP_DATA = {
  counter: SMP_RAM_BASE + 0x8000,
  cell: SMP_RAM_BASE + 0x8004,
  lock: SMP_RAM_BASE + 0x8008,
  out: SMP_RAM_BASE + 0x800c,
  flag: SMP_RAM_BASE + 0x8010,
  data: SMP_RAM_BASE + 0x8014,
  privateBase: SMP_RAM_BASE + 0x9000,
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

/** Every hart increments its own word, avoiding false sharing in the scaling probe. */
export function amoPrivateProgram(iters: number): Assembled {
  return assemble(
    `  csrr a4, mhartid\n` +
      `  slli a4, a4, 6\n` +
      `  li a1, ${SMP_DATA.privateBase}\n` +
      `  add a1, a1, a4\n` +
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

/** Each hart publishes its `mhartid`, proving per-hart architectural state. */
export function hartIdProgram(): Assembled {
  return assemble(`  csrr a0, mhartid\n` + `  li a1, ${SMP_DATA.out}\n` + `  sw a0, (a1)\n` + EXIT, {
    base: SMP_RAM_BASE,
  });
}

/** Release/acquire message-passing litmus: data must be visible when flag is observed. */
export function messagePassingProgram(): Assembled {
  return assemble(
    `  csrr s0, mhartid\n` +
      `  bnez s0, receiver\n` +
      `  li a0, ${SMP_DATA.data}\n` +
      `  li a1, 0x12345678\n` +
      `  sw a1, (a0)\n` +
      `  li a0, ${SMP_DATA.flag}\n` +
      `  li a1, 1\n` +
      `  amoadd.w.rl zero, a1, (a0)\n` +
      `  j exit\n` +
      `receiver:\n` +
      `  li a0, ${SMP_DATA.flag}\n` +
      `wait:\n` +
      `  amoadd.w.aq a1, zero, (a0)\n` +
      `  beqz a1, wait\n` +
      `  li a0, ${SMP_DATA.data}\n` +
      `  lw a1, (a0)\n` +
      `  li a0, ${SMP_DATA.out}\n` +
      `  sw a1, (a0)\n` +
      `exit:\n` +
      EXIT,
    { base: SMP_RAM_BASE },
  );
}

/** Hart 0 sends an MSIP to hart 1; hart 1 parks in WFI until the handler runs. */
export function wfiIpiProgram(): Assembled {
  return assemble(
    `  csrr s0, mhartid\n` +
      `  bnez s0, waiter\n` +
      `  li a0, 2000\n` +
      `delay:\n` +
      `  addi a0, a0, -1\n` +
      `  bnez a0, delay\n` +
      `  li a0, 0x02000004\n` +
      `  li a1, 1\n` +
      `  sw a1, (a0)\n` +
      `  j exit\n` +
      `waiter:\n` +
      `  la a0, handler\n` +
      `  csrw mtvec, a0\n` +
      `  li a0, 8\n` +
      `  csrw mstatus, a0\n` +
      `  csrw mie, a0\n` +
      `  wfi\n` +
      `  j exit\n` +
      `handler:\n` +
      `  li a0, 0x02000004\n` +
      `  sw zero, (a0)\n` +
      `  li a0, 0x42\n` +
      `  mret\n` +
      `exit:\n` +
      EXIT,
    { base: SMP_RAM_BASE },
  );
}

/** One WFI followed by a clean syscall exit; the host arms its CLINT deadline. */
export function wfiProgram(): Assembled {
  return assemble(`  wfi\n` + EXIT, { base: SMP_RAM_BASE });
}
