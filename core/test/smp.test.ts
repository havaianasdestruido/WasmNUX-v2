import { describe, expect, it } from 'vitest';
import {
  assemble,
  Machine,
  SharedClint,
  SmpChannel,
  SMP_DATA,
  amoCounterProgram,
  createSharedClint,
  hartIdProgram,
  lrscLockProgram,
  messagePassingProgram,
  wfiIpiProgram,
  wfiProgram,
} from '../src/index.ts';
import { runHart } from '../src/smp/hart.ts';
import { runSmp } from '../src/smp/runtime.ts';

const HARTS = 4;
const ITERS = 256;

async function sharedCounter() {
  return runSmp({
    harts: HARTS,
    program: amoCounterProgram(ITERS).bytes,
    entry: 0x80000000,
    stackTop: 0x81000000,
    budget: 5_000_000,
  });
}

describe('SMP channel', () => {
  it('rejects undersized buffers and invalid hart ids', () => {
    expect(() => new SmpChannel(new SharedArrayBuffer(4), 2)).toThrow();
    const c = new SmpChannel(SmpChannel.createShared(2), 2);
    expect(() => c.lr(2, 0, new Int32Array(4), 0)).toThrow();
  });

  it('invalidates an LR after an overlapping store, even when the old value is restored', () => {
    const c = new SmpChannel(SmpChannel.createShared(2), 2);
    const data = new Int32Array(new SharedArrayBuffer(16));
    data[0] = 1;
    expect(c.lr(0, 0x1000, data, 0)).toBe(1);
    c.beginWrite();
    data[0] = 2;
    c.endWrite(0x1001, 1);
    expect(c.sc(0, 0x1000, 3, data, 0)).toBe(false);
    data[0] = 1;
    c.lr(0, 0x1000, data, 0);
    c.beginWrite();
    data[0] = 2;
    c.endWrite(0x1000, 4);
    c.beginWrite();
    data[0] = 1;
    c.endWrite(0x1000, 4);
    expect(c.sc(0, 0x1000, 3, data, 0)).toBe(false);
    expect(data[0]).toBe(1);
  });

  it('consumes a reservation on a wrong-address SC', () => {
    const c = new SmpChannel(SmpChannel.createShared(1), 1);
    const data = new Int32Array(new SharedArrayBuffer(16));
    c.lr(0, 0x1000, data, 0);
    expect(c.sc(0, 0x1004, 9, data, 1)).toBe(false);
    expect(c.sc(0, 0x1000, 9, data, 0)).toBe(false);
  });

  it('does not accept SC without a prior LR', () => {
    const c = new SmpChannel(SmpChannel.createShared(1), 1);
    const data = new Int32Array(new SharedArrayBuffer(16));
    expect(c.sc(0, 0, 9, data, 0)).toBe(false);
  });

  it('supports gates with explicit state changes', () => {
    const c = new SmpChannel(SmpChannel.createShared(2), 2);
    c.setGate(0, 1);
    expect(c.wait(0, 0, 0)).toBe('not-equal');
    expect(c.gateValue(1)).toBe(0);
  });
});

describe('SMP runtime safety', () => {
  it('rejects invalid timeout and instruction budgets before launching workers', async () => {
    const opts = {
      harts: 1,
      program: hartIdProgram().bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 1,
    };
    await expect(runSmp({ ...opts, timeoutMs: 0 })).rejects.toThrow(/timeoutMs/);
    await expect(runSmp({ ...opts, timeoutMs: Infinity })).rejects.toThrow(/timeoutMs/);
    await expect(runSmp({ ...opts, budget: Infinity })).rejects.toThrow(/budget/);
  });

  it('times out and terminates workers even when a run cannot complete', async () => {
    await expect(
      runSmp({
        harts: 2,
        program: hartIdProgram().bytes,
        entry: 0x80000000,
        stackTop: 0x81000000,
        budget: 1_000_000,
        timeoutMs: 1,
      }),
    ).rejects.toThrow(/timed out/);
  }, 10_000);
});

describe('SMP stress', () => {
  it('amoadd.w is atomic across harts', async () => {
    const run = await sharedCounter();
    expect(run.harts.map((r) => r.stop)).toEqual(Array(HARTS).fill('exit'));
    const view = new Int32Array(run.memory.buffer);
    expect(view[(SMP_DATA.counter - 0x80000000) >> 2]).toBe(HARTS * ITERS);
  }, 30_000);

  it('lr/sc spinlock yields exactly HARTS*ITERS increments', async () => {
    const run = await runSmp({
      harts: HARTS,
      program: lrscLockProgram(ITERS).bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 50_000_000,
    });
    expect(run.harts.map((r) => r.stop)).toEqual(Array(HARTS).fill('exit'));
    const view = new Int32Array(run.memory.buffer);
    expect(view[(SMP_DATA.cell - 0x80000000) >> 2]).toBe(HARTS * ITERS);
    expect(view[(SMP_DATA.lock - 0x80000000) >> 2]).toBe(0);
  }, 30_000);

  it('each hart reports its own mhartid', async () => {
    const run = await runSmp({
      harts: HARTS,
      program: hartIdProgram().bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 1_000_000,
    });
    const ids = run.harts.map((r) => r.regs[10]!).sort((a, b) => a - b);
    expect(ids).toEqual([0, 1, 2, 3]);
  }, 30_000);
});

describe('shared hart entry point', () => {
  it.each([0, 2])('loads at the requested entry and retires at most %i instructions', (budget) => {
    const ramBase = 0x10000;
    const ramBytes = 65536;
    const entry = ramBase + 0x100;
    const stackTop = ramBase + ramBytes - 16;
    const program = assemble('addi a0, zero, 7\naddi a0, a0, 1\naddi a0, a0, 10', { base: entry }).bytes;
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });

    const result = runHart({
      memory,
      channel: SmpChannel.createShared(1),
      harts: 1,
      hartId: 0,
      program,
      entry,
      stackTop,
      budget,
      ramBase,
      ramBytes,
    });

    expect(result).toMatchObject({ hartId: 0, instret: budget });
    expect(result.regs[2]).toBe(stackTop);
    expect(result.regs[10]).toBe(budget === 0 ? 0 : 8);
    expect(new Uint8Array(memory.buffer, entry - ramBase, program.length)).toEqual(program);
  });
});

describe('Spike B shared devices, memory model and JIT', () => {
  it('runs release/acquire message passing without exposing stale data', async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const run = await runSmp({
        harts: 2,
        program: messagePassingProgram().bytes,
        entry: 0x80000000,
        stackTop: 0x81000000,
        budget: 1_000_000,
      });
      const view = new Int32Array(run.memory.buffer);
      expect(view[(SMP_DATA.out - 0x80000000) >> 2]).toBe(0x12345678);
      expect(view[(SMP_DATA.flag - 0x80000000) >> 2]).toBe(1);
    }
  }, 30_000);

  it('wakes a WFI hart with a shared MSIP and runs its handler', async () => {
    const run = await runSmp({
      harts: 2,
      program: wfiIpiProgram().bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 100_000,
      timeoutMs: 10_000,
    });
    expect(run.harts.map((hart) => hart.stop)).toEqual(['exit', 'exit']);
    expect(run.harts[1]!.regs[10]).toBe(0x42);
    expect(run.harts[1]!.idleMs).toBeGreaterThan(0);
    const channel = new SmpChannel(SmpChannel.createShared(2), 2);
    const clint = new SharedClint(run.clintState, 2, 0, channel);
    expect(clint.softwareInterruptPending(1)).toBe(false);
  }, 15_000);

  it('parks for a shared CLINT timer deadline instead of spinning', () => {
    const ramBase = 0x80000000;
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const channel = new SmpChannel(SmpChannel.createShared(1), 1);
    const machine = new Machine({
      memory,
      shared: true,
      harts: 1,
      hartId: 0,
      smp: channel,
      clintState: createSharedClint(1),
      ramBase,
      ramBytes: 65536,
      jit: false,
    });
    machine.load(wfiProgram().bytes, ramBase);
    machine.reset(ramBase, ramBase + 65536);
    const clint = machine.clint as SharedClint;
    clint.tick(BigInt(Date.now()) * 1_000_000n);
    clint.setCompare(0, clint.time + 200_000n); // 20 ms at 10 MHz
    machine.run(100);
    expect(machine.cpu.stop).toBe('exit');
    expect(machine.stats().idleMs).toBeGreaterThan(0);
    expect(machine.stats().wallMs).toBeGreaterThanOrEqual(machine.stats().idleMs);
  });

  it('executes hot arithmetic in the JIT while SMP memory stays coordinated', async () => {
    const run = await runSmp({
      harts: HARTS,
      program: amoCounterProgram(ITERS).bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 5_000_000,
      jit: true,
    });
    const view = new Int32Array(run.memory.buffer);
    expect(view[(SMP_DATA.counter - 0x80000000) >> 2]).toBe(HARTS * ITERS);
    expect(run.harts.some((hart) => (hart.jitInstructions ?? 0) > 0)).toBe(true);
  }, 30_000);
});
