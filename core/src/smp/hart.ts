/** Shared interpreter hart entry point for Node and browser workers. */
import { Machine } from '../machine/machine.ts';
import { SmpChannel } from './channel.ts';
import type { SmpHartResult } from './types.ts';

export interface HartData {
  memory: WebAssembly.Memory;
  channel: SharedArrayBuffer;
  harts: number;
  hartId: number;
  program: Uint8Array;
  entry: number;
  stackTop: number;
  budget: number;
  ramBase: number;
  ramBytes: number;
  /** Shared CLINT backing (msip/mtimecmp/epoch) so every hart sees one CLINT. */
  clintShared?: SharedArrayBuffer;
  /** Region JIT instead of the interpreter (stores/AMOs stay host steps). */
  jit?: boolean;
}

export function runHart(d: HartData): SmpHartResult {
  const channel = new SmpChannel(d.channel, d.harts);
  const machine = new Machine({
    memory: d.memory,
    shared: true,
    hartId: d.hartId,
    harts: d.harts,
    smp: channel,
    ramBase: d.ramBase,
    ramBytes: d.ramBytes,
    clintShared: d.clintShared,
    jit: d.jit ?? false,
  });
  const entry = machine.load(d.program, d.entry);
  machine.reset(entry, d.stackTop);
  // All workers finish loading before any guest instructions execute.
  Atomics.add(channel.i32, 3, 1);
  Atomics.notify(channel.i32, 3);
  while (Atomics.load(channel.i32, 3) < d.harts) {
    const count = Atomics.load(channel.i32, 3);
    if (count < d.harts) Atomics.wait(channel.i32, 3, count, 1000);
  }
  // Run budgeted chunks; park in Atomics.wait whenever the guest WFIs, and
  // wake only when an interrupt this hart could take is pending (mip & mie).
  // The gate read between the two wake checks closes the lost-wakeup race:
  // a notifier stores msip, bumps the gate, then notifies.
  const start = machine.cpu.instret;
  while (d.budget - (machine.cpu.instret - start) > 0) {
    if (machine.run(d.budget - (machine.cpu.instret - start)) !== 'idle') break;
    for (;;) {
      if (machine.idleWakeable()) break;
      const expected = channel.gateValue(d.hartId);
      if (machine.idleWakeable()) break;
      channel.wait(d.hartId, expected, machine.idleWaitMs() ?? Number.POSITIVE_INFINITY);
    }
    machine.wakeFromIdle();
  }

  return {
    hartId: d.hartId,
    stop: machine.cpu.stop,
    exitCode: machine.cpu.exitCode,
    instret: machine.cpu.instret,
    regs: Array.from(machine.cpu.regs),
    stats: { ...machine.stats() },
  };
}
