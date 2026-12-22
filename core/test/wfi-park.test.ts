/**
 * WFI parks on `Atomics.wait` instead of spinning or stopping (Spike B).
 *
 * Three properties are asserted here:
 *  1. a single-hart WFI with an armed timer sleeps until the deadline and
 *     takes the interrupt, without burning host CPU while it sleeps;
 *  2. a WFI with no wake source at all still stops with reason `idle`
 *     (the pre-Spike-B behaviour, preserved);
 *  3. in SMP, a parked hart is woken by a cross-hart IPI and by another
 *     hart moving its `mtimecmp`, both of which need the shared CLINT state.
 */

import { describe, expect, it } from 'vitest';
import { assemble } from '../src/cpu/asm.ts';
import { Machine } from '../src/machine/machine.ts';
import { runSmp } from '../src/smp/runtime.ts';

const RAM_BASE = 0x80000000;
const STACK_TOP = 0x81000000;

/** Arm the timer for `ticks` (10 MHz timebase) and WFI; the handler powers off with 42. */
const TIMER_WFI = `
_start:
  la t0, handler
  csrw mtvec, t0
  li t1, 0x80
  csrw mie, t1
  li t1, 8
  csrs mstatus, t1
  li t0, 0x0200bff8
  lw t1, 0(t0)
  lw t2, 4(t0)
  li t3, __TICKS__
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
`;

function timerMachine(ticks: number): { machine: Machine } {
  const program = assemble(TIMER_WFI.replace('__TICKS__', String(ticks)), { base: RAM_BASE });
  const machine = new Machine({ ramBytes: 16 << 20, jit: false });
  machine.load(program.bytes, RAM_BASE);
  machine.reset(RAM_BASE, STACK_TOP);
  return { machine };
}

describe('WFI parking', () => {
  it('sleeps until the timer deadline and takes the interrupt', () => {
    // 200 ms at the CLINT's 10 MHz timebase.
    const { machine } = timerMachine(2_000_000);
    const t0 = performance.now();
    const stop = machine.run(100_000);
    const wallMs = performance.now() - t0;
    expect(stop).toBe('exit');
    expect(machine.cpu.exitCode).toBe(42);
    // It really waited for the deadline instead of resuming past WFI or
    // stopping. The "no spin" CPU-time number is a benchmark (the unit-test
    // process runs other files in parallel, so process CPU time lies here).
    expect(wallMs).toBeGreaterThan(150);
    expect(machine.cpu.instret).toBeLessThan(10_000);
  });

  it('parks through the JIT exit path too', () => {
    // The compiled tier ends the block at WFI (EXIT.IDLE) and hands the host
    // the same onIdle; the region must then resume at the trap handler.
    const program = assemble(TIMER_WFI.replace('__TICKS__', '1000000'), {
      base: RAM_BASE,
    });
    const machine = new Machine({ ramBytes: 16 << 20, jit: true });
    machine.load(program.bytes, RAM_BASE);
    machine.reset(RAM_BASE, STACK_TOP);
    const t0 = performance.now();
    const stop = machine.run(100_000);
    expect(stop).toBe('exit');
    expect(machine.cpu.exitCode).toBe(42);
    expect(performance.now() - t0).toBeGreaterThan(80);
  });

  it('stops with reason idle when no timer is armed and there is no SMP channel', () => {
    const program = assemble(`  wfi\n  li a7, 93\n  li a0, 7\n  ecall\n`, { base: RAM_BASE });
    const machine = new Machine({ ramBytes: 16 << 20, jit: false });
    machine.load(program.bytes, RAM_BASE);
    machine.reset(RAM_BASE, STACK_TOP);
    expect(machine.run(1000)).toBe('idle');
    // The instruction after WFI never ran.
    expect(machine.cpu.exitCode).toBe(0);
  });
});

/** Two harts: hart0 parks in WFI with no timer; hart1 IPIs it after ~120 ms. */
const IPI_PROGRAM = `
_start:
  csrr t0, mhartid
  bnez t0, hart1
  la t1, handler
  csrw mtvec, t1
  li t1, 8
  csrw mie, t1
  li t1, 8
  csrs mstatus, t1
  wfi
  li a7, 93
  li a0, 1
  ecall
hart1:
  li t0, 0x0200bff8
  lw s1, 0(t0)
  li s2, 1200000
delay:
  lw t3, 0(t0)
  sub t4, t3, s1
  bltu t4, s2, delay
  li t0, 0x02000000
  li t1, 1
  sw t1, 0(t0)
  li a7, 93
  li a0, 0
  ecall
handler:
  li t0, 0x02000000
  sw zero, 0(t0)
  li a7, 1002
  li a0, 42
  ecall
`;

/** Hart1 parks with no timer of its own; hart0 moves hart1's mtimecmp to +50 ms. */
const DEADLINE_PROGRAM = `
_start:
  csrr t0, mhartid
  bnez t0, hart1
  li s1, 1
  li s2, 500000
  li t0, 0x0200bff8
  lw s3, 0(t0)
delay:
  lw t3, 0(t0)
  sub t4, t3, s3
  bltu t4, s2, delay
  lw t1, 0(t0)
  lw t2, 4(t0)
  add t5, t1, s2
  sltu t6, t5, t1
  add t2, t2, t6
  li t0, 0x02004008
  sw t5, 0(t0)
  sw t2, 4(t0)
  li a7, 93
  li a0, 0
  ecall
hart1:
  la t1, handler
  csrw mtvec, t1
  li t1, 0x80
  csrw mie, t1
  li t1, 8
  csrs mstatus, t1
  wfi
  li a7, 93
  li a0, 1
  ecall
handler:
  li a7, 1002
  li a0, 42
  ecall
`;

describe('SMP wake sources', () => {
  it('wakes a parked hart with a cross-hart IPI', async () => {
    const program = assemble(IPI_PROGRAM, { base: RAM_BASE });
    const t0 = performance.now();
    const { harts } = await runSmp({
      harts: 2,
      program: program.bytes,
      entry: RAM_BASE,
      stackTop: STACK_TOP,
      budget: 50_000_000,
      timeoutMs: 30_000,
    });
    const wallMs = performance.now() - t0;
    expect(harts[0]?.stop).toBe('exit');
    expect(harts[0]?.exitCode).toBe(42); // trap taken, not a resume past WFI
    expect(harts[1]?.stop).toBe('exit');
    expect(harts[1]?.exitCode).toBe(0);
    // hart1 delayed ~120 ms before the IPI; a stalled or lost wake blows past
    // the runSmp timeout instead.
    expect(wallMs).toBeGreaterThan(100);
    expect(wallMs).toBeLessThan(15_000);
  });

  it('wakes a parked hart when another hart moves its deadline', async () => {
    const program = assemble(DEADLINE_PROGRAM, { base: RAM_BASE });
    const { harts } = await runSmp({
      harts: 2,
      program: program.bytes,
      entry: RAM_BASE,
      stackTop: STACK_TOP,
      budget: 50_000_000,
      timeoutMs: 30_000,
    });
    expect(harts[1]?.stop).toBe('exit');
    expect(harts[1]?.exitCode).toBe(42);
    expect(harts[0]?.stop).toBe('exit');
    expect(harts[0]?.exitCode).toBe(0);
  });
});
