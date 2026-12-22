// Shared-CLINT tests (Spike B, commit 1): the same mtimecmp/mtime/MSIP
// register state must be visible through every `Clint` instance that wraps
// one `Clint.createShared` block, with Atomics (seqcst) as the ordering —
// the primitive the multi-process pool (host/src/smp.ts) uses to arm and
// clear cross-hart timer/software interrupts without any message round trip.
import { describe, expect, it } from 'vitest';
import { Clint } from '../src/devices/clint.ts';
import { SmpChannel } from '../src/smp/channel.ts';

describe('shared CLINT instances', () => {
  it('createShared sizes the block for the hart count', () => {
    // msip Int32[harts] padded to 8, mtimecmp BigUint64[harts], epochNs.
    expect(Clint.sharedSize(4)).toBe(56);
    expect(Clint.sharedSize(1)).toBe(24);
    expect(() => Clint.createShared(0)).toThrow(RangeError);
    expect(() => Clint.createShared(-1)).toThrow(RangeError);
  });

  it('the constructor rejects a too-small shared buffer', () => {
    expect(() => new Clint({ harts: 4, shared: new SharedArrayBuffer(55) })).toThrow(RangeError);
  });

  it('MSIP raised by one instance is visible to the other', () => {
    const shared = Clint.createShared(2, 0n);
    const a = new Clint({ harts: 2, shared, now: () => 0n });
    const b = new Clint({ harts: 2, shared, now: () => 0n });
    expect(a.softwareInterruptPending(1)).toBe(false);
    expect(b.softwareInterruptPending(1)).toBe(false);

    a.raiseSoftwareInterrupt(1);
    expect(a.softwareInterruptPending(1)).toBe(true);
    expect(b.softwareInterruptPending(1)).toBe(true);

    b.clearSoftwareInterrupt(1);
    expect(b.softwareInterruptPending(1)).toBe(false);
    expect(a.softwareInterruptPending(1)).toBe(false);
  });

  it('a timer programmed through one instance fires on the other', () => {
    const shared = Clint.createShared(2, 0n);
    const a = new Clint({ harts: 2, shared, now: () => 0n });
    const b = new Clint({ harts: 2, shared, now: () => 0n });

    expect(b.timerInterruptPending(1)).toBe(false);
    a.setCompare(1, 1_000n);
    // mtime is a per-instance cache refreshed by tick(); both instances must
    // tick the same shared clock to observe the shared comparison as due.
    a.tick(100_000n); // 100_000 ns after the epoch = tick 1_000 at 10 MHz
    b.tick(100_000n);
    expect(b.timerInterruptPending(1)).toBe(true);
    expect(a.timerInterruptPending(1)).toBe(true);
    // msUntilTimer reads the shared comparison: already due → 0.
    expect(a.msUntilTimer(1)).toBe(0);
  });

  it('both instances observe the same mtime', () => {
    const shared = Clint.createShared(2, 0n);
    const a = new Clint({ harts: 2, shared, now: () => 0n });
    const b = new Clint({ harts: 2, shared, now: () => 0n });

    a.tick(123_456n);
    b.tick(123_456n);
    expect(a.time).toBe(b.time);
    expect(a.time).toBe(1234n); // 123_456 ns / 100 ns per tick at 10 MHz
  });

  it('msUntilTimer reads the shared mtimecmp', () => {
    const shared = Clint.createShared(2, 0n);
    const a = new Clint({ harts: 2, shared, now: () => 0n });
    const b = new Clint({ harts: 2, shared, now: () => 0n });
    b.tick(0n);

    // Disarmed → no deadline.
    expect(a.msUntilTimer(1)).toBeNull();

    // One tick (100 ns) away: rounded up to 1 ms so the worker's
    // Atomics.wait(timeoutMs) can never miss a sub-millisecond edge.
    a.setCompare(1, b.time + 1n);
    expect(b.msUntilTimer(1)).toBe(1);

    // 25_000 ticks = 2.5 ms → ceil → 3.
    a.setCompare(1, b.time + 25_000n);
    expect(b.msUntilTimer(1)).toBe(3);

    // Due now (mtime ≥ mtimecmp) → 0: wake immediately, do not sleep.
    b.tick(3_000_000n); // mtime = 30_000 ≥ cmp 25_000
    expect(b.msUntilTimer(1)).toBe(0);

    // A -1n comparison is a 64-bit all-ones value (never due), not a past one.
    a.setCompare(1, -1n);
    expect(b.msUntilTimer(1)).toBeNull();
  });
});

describe('SmpChannel.signal', () => {
  it('wakes a waiter blocked on the gate it bumps', () => {
    const channel = new SmpChannel(SmpChannel.createShared(1), 1);
    expect(channel.gateValue(0)).toBe(0);
    channel.signal(0);
    expect(channel.gateValue(0)).toBe(1);
  });

  it('wait returns not-equal when the gate already moved', () => {
    const channel = new SmpChannel(SmpChannel.createShared(1), 1);
    channel.signal(0);
    expect(channel.wait(0, 0, 0)).toBe('not-equal');
  });

  it('wait times out without a signal', () => {
    const channel = new SmpChannel(SmpChannel.createShared(1), 1);
    expect(channel.wait(0, 0, 10)).toBe('timed-out');
  });
});
