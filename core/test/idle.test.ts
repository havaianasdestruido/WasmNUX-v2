/**
 * Spike B: WFI must park the vCPU in `Atomics.wait`, not spin and not exit.
 *
 * Three properties are asserted here, each one a ROADMAP Phase 0 bullet:
 *
 *  1. A guest that WFIs against a CLINT timer wakes at the deadline, retires
 *     the interrupt, and finishes its program - the run/park/resume loop in
 *     `runHart` is live, not just the single-shot `machine.run`.
 *  2. Parking costs ~no host CPU. The control program burns the same wall-clock
 *     window in a load loop; if WFI ever regresses to spinning (or to killing
 *     the worker), the CPU ratio inverts and this test fails.
 *  3. A parked hart retires almost no instructions - waiting happens in the
 *     host, not in a guest polling loop.
 */
import { describe, expect, it } from 'vitest';
import { runSmp } from '../src/smp/runtime.ts';
import { spinTimerProgram, wfiTimerProgram } from '../src/smp/programs.ts';

const ENTRY = 0x80000000;
const STACK_TOP = 0x81000000;
/**
 * 1500 ms of mtime at the CLINT's 10 MHz timebase. The window is long enough
 * that a parked run (spawn + module compile only) and a spinning run (two cores
 * for the whole window) cannot be confused by worker-startup CPU.
 */
const TICKS_1500MS = 15_000_000;

function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

describe('WFI idle parking', () => {
  it('wakes on the CLINT deadline and finishes the program', async () => {
    const started = performance.now();
    const run = await runSmp({
      harts: 1,
      program: wfiTimerProgram(3, 50_000).bytes, // 3 interrupts, 5 ms apart
      entry: ENTRY,
      stackTop: STACK_TOP,
      budget: 1_000_000,
      timeoutMs: 30_000,
    });
    const elapsed = performance.now() - started;
    expect(run.harts[0]!.stop).toBe('exit');
    expect(run.harts[0]!.exitCode).toBe(0);
    // Three 5 ms sleeps cannot finish faster than ~15 ms of wall clock...
    expect(elapsed).toBeGreaterThan(12);
    // ...and the guest must not have filled the gap with retired instructions.
    expect(run.harts[0]!.instret).toBeLessThan(5_000);
  }, 30_000);

  it('burns no host CPU while parked (vs the busy-wait control)', async () => {
    // Parked: one WFI against a 600 ms timer, two harts.
    const parkStart = cpuMs();
    const parked = await runSmp({
      harts: 2,
      program: wfiTimerProgram(1, TICKS_1500MS).bytes,
      entry: ENTRY,
      stackTop: STACK_TOP,
      budget: 1_000_000,
      timeoutMs: 30_000,
    });
    const parkCpu = cpuMs() - parkStart;
    expect(parked.harts.map((h) => h.stop)).toEqual(['exit', 'exit']);

    // Control: the same 600 ms window spent reading mtime in a loop.
    const spinStart = cpuMs();
    const spun = await runSmp({
      harts: 2,
      program: spinTimerProgram(TICKS_1500MS).bytes,
      entry: ENTRY,
      stackTop: STACK_TOP,
      budget: 2_000_000_000,
      timeoutMs: 30_000,
    });
    const spinCpu = cpuMs() - spinStart;
    expect(spun.harts.map((h) => h.stop)).toEqual(['exit', 'exit']);

    // The parked run pays worker spawn and per-worker module compile (a few
    // hundred ms of CPU on this box) and then sleeps for the whole 1.5 s
    // window; the spinning run holds two cores across that window on top of
    // the same spawn cost. The bounds sit far enough apart that spawn noise
    // cannot flip them: a parking regression (spin, or WFI exiting the worker)
    // moves the parked number to the spinning number's range.
    expect(parkCpu).toBeLessThan(750);
    expect(spinCpu).toBeGreaterThan(1_800);
    expect(spinCpu).toBeGreaterThan(parkCpu * 2);
    // The parked guest also proves it waited in the host: almost no retirements.
    expect(parked.harts[0]!.instret).toBeLessThan(2_000);
    expect(spun.harts[0]!.instret).toBeGreaterThan(1_000_000);
  }, 60_000);
});
