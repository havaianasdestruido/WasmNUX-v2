import { describe, expect, it } from 'vitest';
import {
  assemble,
  SmpChannel,
  SMP_DATA,
  amoCounterProgram,
  hartIdProgram,
  lrscLockProgram,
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

describe('SMP with the region JIT', () => {
  // Spike B commit 4: the engine runs under SMP with `smpStores` — stores
  // and AMOs are host single-steps (channel write lock + reservation
  // invalidation), loads and ALU compile. These tests pin both halves: the
  // tier must actually engage, and the host-stepped atomics must stay correct.
  const loopProgram = assemble(
    [
      '  .text',
      '  li sp, 0x81000000',
      '  li t0, 1000',
      'loop:',
      '  addi t0, t0, -1',
      '  bnez t0, loop',
      '  li a0, 7',
      '  li a7, 93',
      '  ecall',
    ].join('\n'),
    { base: 0x80000000 },
  ).bytes;

  it('compiles regions under SMP when jit is enabled', async () => {
    const run = await runSmp({
      harts: 2,
      program: loopProgram,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 1_000_000,
      timeoutMs: 10_000,
      jit: true,
    });
    expect(run.harts.map((r) => r.stop)).toEqual(['exit', 'exit']);
    expect(run.harts.map((r) => r.exitCode)).toEqual([7, 7]);
    for (const r of run.harts) expect(r.stats!.regionsCompiled!).toBeGreaterThan(0);
  }, 20_000);

  it('stays interpreter-only when jit is off', async () => {
    const run = await runSmp({
      harts: 2,
      program: loopProgram,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 1_000_000,
      timeoutMs: 10_000,
    });
    expect(run.harts.map((r) => r.exitCode)).toEqual([7, 7]);
    for (const r of run.harts) expect(r.stats!.regionsCompiled!).toBe(0);
  }, 20_000);

  it('guest atomics stay correct with the JIT on', async () => {
    const iters = 64;
    const amo = await runSmp({
      harts: HARTS,
      program: amoCounterProgram(iters).bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 10_000_000,
      timeoutMs: 30_000,
      jit: true,
    });
    expect(amo.harts.map((r) => r.stop)).toEqual(Array(HARTS).fill('exit'));
    const amoView = new Int32Array(amo.memory.buffer);
    expect(amoView[(SMP_DATA.counter - 0x80000000) >> 2]).toBe(HARTS * iters);

    const lock = await runSmp({
      harts: HARTS,
      program: lrscLockProgram(iters).bytes,
      entry: 0x80000000,
      stackTop: 0x81000000,
      budget: 50_000_000,
      timeoutMs: 30_000,
      jit: true,
    });
    expect(lock.harts.map((r) => r.stop)).toEqual(Array(HARTS).fill('exit'));
    const lockView = new Int32Array(lock.memory.buffer);
    expect(lockView[(SMP_DATA.cell - 0x80000000) >> 2]).toBe(HARTS * iters);
    expect(lockView[(SMP_DATA.lock - 0x80000000) >> 2]).toBe(0);
  }, 60_000);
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

describe('wake from idle (Spike B, commit 1)', () => {
  // A hart parked in WFI must be re-woken by a CLINT timer deadline armed
  // through the shared CLINT — no polling, no message — because that is what
  // lets a pool worker burn ~zero CPU% in WFI instead of spinning out its
  // budget (the CPU%-spin number itself is a spike-b bench; here only the
  // wake is asserted). mstatus.MIE stays 0, so the deadline resumes execution
  // after the WFI without taking a trap — the architectural WFI wake rule.
  it('a timer deadline parked in WFI resumes the hart', () => {
    const ramBase = 0x10000;
    const ramBytes = 65536;
    const entry = ramBase + 0x100;
    const stackTop = ramBase + ramBytes - 16;
    const src = [
      '  .text',
      `  li sp, 0x${stackTop.toString(16)}`,
      // Arm mtimecmp ~100 ms out (1_000_000 ticks × 100 ns at 10 MHz),
      // enable MTIE, WFI. No mtvec, no mstatus.MIE: the only way out of the
      // park is the deadline wake.
      '  li a1, 0x0200bff8',
      '  lw a2, 0(a1)',
      '  li t1, 1000000',
      '  add a2, a2, t1',
      '  li a1, 0x02004000',
      '  sw a2, 0(a1)',
      '  sw zero, 4(a1)',
      '  li t5, 128',
      '  csrw mie, t5',
      '  wfi',
      '  li a0, 42',
      '  li a7, 93',
      '  ecall',
    ].join('\n');
    const program = assemble(src, { base: entry }).bytes;
    const t0 = performance.now();
    const result = runHart({
      memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
      channel: SmpChannel.createShared(1),
      harts: 1,
      hartId: 0,
      program,
      entry,
      stackTop,
      budget: 10_000_000,
      ramBase,
      ramBytes,
    });
    const wallMs = performance.now() - t0;
    expect(result.stop).toBe('exit');
    expect(result.exitCode).toBe(42);
    // The deadline is 100 ms of wall time away and the park must actually
    // wait for it: leaving early (busy-spin exit, broken wake) lands far
    // below this; never waking exceeds the test's own patience instead.
    expect(wallMs).toBeGreaterThanOrEqual(90);
  });

  // A cross-hart IPI: hart0 raises MSIP[1] through the shared CLINT, which
  // signals hart1's gate; the parked hart must wake, trap to its handler
  // (mstatus.MIE is on), clear MSIP, and report handler-first execution.
  it('a cross-hart software interrupt (MSIP) wakes the parked hart', async () => {
    const entry = 0x80000000;
    const stackTop = 0x81000000;
    const src = [
      '  .text',
      `  li sp, 0x${stackTop.toString(16)}`,
      '  csrr t0, mhartid',
      '  bnez t0, hart1',
      // hart 0: wait until hart1 has armed its handler and published "ready"
      // (worker start order is arbitrary), delay so hart1 reaches WFI first,
      // then raise MSIP[1] — the normal park/wake path, not a pre-WFI race.
      `  li t3, ${SMP_DATA.cell}`,
      'wait_ready:',
      '  lw t4, 0(t3)',
      '  beqz t4, wait_ready',
      '  li t2, 100000',
      'delay:',
      '  addi t2, t2, -1',
      '  bnez t2, delay',
      '  li t3, 0x02000004', // MSIP[1]
      '  li t4, 1',
      '  sw t4, 0(t3)',
      '  li a0, 0',
      '  li a7, 93',
      '  ecall',
      'hart1:',
      '  la t6, handler',
      '  csrw mtvec, t6',
      '  li t6, 8', // MSIE
      '  csrw mie, t6',
      '  li t6, 8', // MSTATUS.MIE, armed before the park
      '  csrs mstatus, t6',
      `  li t3, ${SMP_DATA.cell}`,
      '  li t4, 1',
      '  sw t4, 0(t3)',
      '  wfi',
      `  li t3, ${SMP_DATA.out}`, // 1 iff the handler ran before the read
      '  lw a0, 0(t3)',
      '  li a7, 93',
      '  ecall',
      'handler:',
      '  li t3, 0x02000004', // clear MSIP[1] or the interrupt storms
      '  sw zero, 0(t3)',
      `  li t3, ${SMP_DATA.out}`,
      '  li t4, 1',
      '  sw t4, 0(t3)',
      '  mret',
    ].join('\n');
    const run = await runSmp({
      harts: 2,
      program: assemble(src, { base: entry }).bytes,
      entry,
      stackTop,
      budget: 20_000_000,
      timeoutMs: 10_000,
    });
    expect(run.harts.map((h) => h.stop)).toEqual(['exit', 'exit']);
    expect(run.harts.map((h) => h.exitCode)).toEqual([0, 1]);
    const view = new Int32Array(run.memory.buffer);
    expect(view[(SMP_DATA.out - entry) >> 2]).toBe(1);
  }, 20_000);
});
