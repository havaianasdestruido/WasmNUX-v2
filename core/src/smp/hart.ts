/** Shared hart entry point for Node and browser workers. */
import { Machine } from '../machine/machine.ts';
import type { EngineOptions } from '../jit/engine.ts';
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
  /** Execution tier for this hart (Spike B JIT SMP). */
  jit?: boolean | EngineOptions;
  /** Control pages in the shared memory (one per hart for `regalloc: 'memory'`). */
  controlPages?: number;
  /** Shared CLINT register state; absent for single-hart runs. */
  clintState?: SharedArrayBuffer;
}

export function runHart(d: HartData): SmpHartResult {
  const channel = new SmpChannel(d.channel, d.harts);
  const memoryRegalloc = typeof d.jit === 'object' && d.jit !== null && d.jit.config?.regalloc === 'memory';
  const machine = new Machine({
    memory: d.memory,
    shared: true,
    hartId: d.hartId,
    harts: d.harts,
    jit: d.jit ?? false,
    controlPage: memoryRegalloc,
    controlPages: memoryRegalloc ? (d.controlPages ?? d.harts) : undefined,
    controlPageIndex: d.hartId,
    smp: channel,
    ramBase: d.ramBase,
    ramBytes: d.ramBytes,
    clintState: d.clintState,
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
  machine.run(d.budget);
  const stats = machine.stats();

  return {
    hartId: d.hartId,
    stop: machine.cpu.stop,
    exitCode: machine.cpu.exitCode,
    instret: machine.cpu.instret,
    regs: Array.from(machine.cpu.regs),
    jitInstructions: stats.jitInstructions,
    regionsCompiled: stats.regionsCompiled,
  };
}
