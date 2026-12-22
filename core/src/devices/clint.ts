/**
 * CLINT (core-local interruptor) at the QEMU `virt` address, plus the
 * sifive_test finisher and a minimal PLIC.
 *
 * The CLINT is what makes the SMP spike possible: `mtime` is shared by every
 * hart and each hart owns an `msip` word, so a vCPU worker can be woken with a
 * single `Atomics.store` + `Atomics.notify` on guest RAM instead of spinning
 * (see docs/spikes/spike-b-smp.md).
 *
 * The PLIC here implements the register layout and priority/threshold semantics
 * but keeps claim/complete simple; full level-triggered wiring lands with the
 * device work in Phase 1.
 */

import { truncate, type Device } from './bus.ts';

export const CLINT_BASE = 0x02000000;
export const CLINT_SIZE = 0x10000;
export const TEST_BASE = 0x00100000;
export const TEST_SIZE = 0x1000;
export const PLIC_BASE = 0x0c000000;
export const PLIC_SIZE = 0x4000000;

/** CLINT register offsets. */
const MSIP = 0x0000; // 4 bytes per hart
const MTIMECMP = 0x4000; // 8 bytes per hart
const MTIME = 0xbff8; // 8 bytes, shared

export interface ClintOptions {
  harts?: number;
  /** Time source in nanoseconds; defaults to the host monotonic clock.
   * With `shared`, the default becomes an absolute wall clock
   * (`timeOrigin + now`) so every hart derives the same `mtime` from the
   * shared epoch; inject `now` only together with a matching epoch written
   * by {@link Clint.createShared}. */
  now?: () => bigint;
  /** Shared backing for msip/mtimecmp/epoch so all harts see one CLINT.
   * Create it with {@link Clint.createShared}. */
  shared?: SharedArrayBuffer;
  /** Called when a hart's timer interrupt becomes pending. */
  onTimerPending?: (hart: number, pending: boolean) => void;
  /** Called when a hart's software interrupt is raised by another hart. */
  onSoftwareInterrupt?: (hart: number) => void;
  /** Called when a hart's `mtimecmp` is written (setCompare or MMIO), but not
   * on tick — wakes a hart parked in WFI so it recomputes its timer wait. */
  onTimerDeadline?: (hart: number) => void;
}

/** Absolute wall-clock nanoseconds, kept in BigInt so the ~1.7e18 value never
 * passes through a Number. `timeOrigin + now` is the current wall clock in any
 * context: Node worker threads share `timeOrigin`; browser workers sum back to
 * the same wall clock. `timeOrigin` is rounded at µs (×1e3 stays < 2^53) and
 * scaled to ns in BigInt; `now` is process-local so its ns value is small. */
function absoluteNowNs(): bigint {
  return (
    BigInt(Math.round(performance.timeOrigin * 1e3)) * 1_000n + BigInt(Math.round(performance.now() * 1e6))
  );
}

export class Clint implements Device {
  readonly name = 'clint';
  readonly base = CLINT_BASE;
  readonly size = CLINT_SIZE;
  readonly harts: number;

  private readonly msip: Int32Array;
  private readonly mtimecmp: BigUint64Array;
  private mtime = 0n;
  private readonly now: () => bigint;
  /** CLINT timebase: QEMU virt runs mtime at 10 MHz. */
  static readonly FREQ_HZ = 10_000_000;

  /** Shared-buffer size: msip Int32[harts], pad to 8, mtimecmp
   * BigUint64[harts], epochNs BigInt64. */
  static sharedSize(harts: number): number {
    return ((harts * 4 + 7) & ~7) + harts * 8 + 8;
  }

  /** Allocate a shared CLINT buffer: msip zeroed, mtimecmp disarmed (all
   * ones), epochNs written (default: the absolute clock the shared `now`
   * default reads). */
  static createShared(harts: number, epochNs?: bigint): SharedArrayBuffer {
    if (!Number.isInteger(harts) || harts < 1) throw new RangeError('CLINT needs at least one hart');
    const sab = new SharedArrayBuffer(Clint.sharedSize(harts));
    const cmpOffset = (harts * 4 + 7) & ~7;
    new BigUint64Array(sab, cmpOffset, harts).fill(0xffffffffffffffffn);
    new BigInt64Array(sab, cmpOffset + harts * 8, 1)[0] = epochNs ?? absoluteNowNs();
    return sab;
  }

  constructor(opts: ClintOptions = {}) {
    this.harts = opts.harts ?? 1;
    if (opts.shared !== undefined) {
      const need = Clint.sharedSize(this.harts);
      if (opts.shared.byteLength < need) {
        throw new RangeError(`CLINT shared buffer too small: ${opts.shared.byteLength} < ${need}`);
      }
      const cmpOffset = (this.harts * 4 + 7) & ~7;
      this.msip = new Int32Array(opts.shared, 0, this.harts);
      this.mtimecmp = new BigUint64Array(opts.shared, cmpOffset, this.harts);
      // Written once by createShared before any worker starts.
      this.epochNs = new BigInt64Array(opts.shared, cmpOffset + this.harts * 8, 1)[0] ?? 0n;
      this.now = opts.now ?? absoluteNowNs;
    } else {
      this.msip = new Int32Array(this.harts);
      this.mtimecmp = new BigUint64Array(this.harts).fill(0xffffffffffffffffn);
      this.now = opts.now ?? (() => BigInt(Math.round(performance.now() * 1e6)));
      this.epochNs = this.now();
    }
    this.onTimerPending = opts.onTimerPending ?? (() => {});
    this.onSoftwareInterrupt = opts.onSoftwareInterrupt ?? (() => {});
    this.onTimerDeadline = opts.onTimerDeadline ?? (() => {});
    this.mtime = 0n;
  }

  private readonly onTimerPending: (hart: number, pending: boolean) => void;
  private readonly onSoftwareInterrupt: (hart: number) => void;
  private readonly onTimerDeadline: (hart: number) => void;
  private epochNs = 0n;

  /** The clock this instance reads; the machine passes it to {@link tick}. */
  nowNs(): bigint {
    return this.now();
  }

  // msip/mtimecmp go through Atomics on both shared and private backing, so
  // cross-hart visibility rules are identical either way.
  private msipGet(hart: number): number {
    return (Atomics.load(this.msip, hart) as number | undefined) ?? 0;
  }

  private msipSet(hart: number, value: number): void {
    Atomics.store(this.msip, hart, value);
  }

  private cmpGet(hart: number): bigint {
    return (Atomics.load(this.mtimecmp, hart) as bigint | undefined) ?? 0xffffffffffffffffn;
  }

  private cmpSet(hart: number, value: bigint): void {
    Atomics.store(this.mtimecmp, hart, value);
  }

  private nowNsToMtime(ns: bigint): bigint {
    return ns / (1_000_000_000n / BigInt(Clint.FREQ_HZ));
  }

  /** Refresh mtime from the clock and re-evaluate timer interrupts. */
  tick(nowNs: bigint): void {
    this.mtime = this.nowNsToMtime(nowNs - this.epochNs);
    for (let h = 0; h < this.harts; h++) {
      this.onTimerPending(h, this.mtime >= this.cmpGet(h));
    }
  }

  get time(): bigint {
    return this.mtime;
  }

  /** Set a hart's timer comparator (used by tests to force an interrupt). */
  setCompare(hart: number, value: bigint): void {
    const normalized = BigInt.asUintN(64, value);
    this.cmpSet(hart, normalized);
    this.onTimerPending(hart, this.mtime >= normalized);
    this.onTimerDeadline(hart);
  }

  /** Milliseconds until `hart`'s timer fires, rounded up; `null` when
   * disarmed (mtimecmp all-ones), `0` when already due. Used to park a WFI
   * hart in `Atomics.wait` instead of spinning. */
  msUntilTimer(hart: number): number | null {
    const cmp = this.cmpGet(hart);
    if (cmp === 0xffffffffffffffffn) return null;
    const delta = cmp - this.mtime;
    if (delta <= 0n) return 0;
    const ms = Number((delta * 1000n + BigInt(Clint.FREQ_HZ) - 1n) / BigInt(Clint.FREQ_HZ));
    return ms < 1 ? 1 : ms;
  }

  softwareInterruptPending(hart: number): boolean {
    return this.msipGet(hart) !== 0;
  }

  timerInterruptPending(hart: number): boolean {
    return this.mtime >= this.cmpGet(hart);
  }

  read(offset: number, size: number): number {
    if (size === 8) {
      const v = this.read64(offset);
      // The interpreter's MMIO path is 32-bit wide; the machine splits 64-bit
      // accesses into two reads, so this branch is only for direct callers.
      return Number(v & 0xffffffffn) | 0;
    }
    return this.read32(offset);
  }

  read32(offset: number): number {
    if (offset >= MTIME && offset < MTIME + 8) {
      return offset === MTIME
        ? Number(this.mtime & 0xffffffffn) | 0
        : Number((this.mtime >> 32n) & 0xffffffffn) | 0;
    }
    if (offset >= MTIMECMP && offset < MTIMECMP + this.harts * 8) {
      const hart = (offset - MTIMECMP) >> 3;
      const v = this.cmpGet(hart);
      return (offset - MTIMECMP) % 8 === 0
        ? Number(v & 0xffffffffn) | 0
        : Number((v >> 32n) & 0xffffffffn) | 0;
    }
    if (offset >= MSIP && offset < MSIP + this.harts * 4) {
      return this.msipGet(offset >> 2);
    }
    return 0;
  }

  private read64(offset: number): bigint {
    if (offset >= MTIME && offset < MTIME + 8) return this.mtime;
    if (offset >= MTIMECMP && offset < MTIMECMP + this.harts * 8) {
      return this.cmpGet((offset - MTIMECMP) >> 3);
    }
    return BigInt(this.read32(offset));
  }

  write(offset: number, size: number, value: number): void {
    const v = truncate(value, size);
    if (offset >= MTIME && offset < MTIME + 8) {
      // mtime is writable in the spec; guests normally only read it.
      if (offset === MTIME) this.mtime = (this.mtime & ~0xffffffffn) | BigInt(v >>> 0);
      else this.mtime = (this.mtime & 0xffffffffn) | (BigInt(v >>> 0) << 32n);
      return;
    }
    if (offset >= MTIMECMP && offset < MTIMECMP + this.harts * 8) {
      const hart = (offset - MTIMECMP) >> 3;
      const cur = this.cmpGet(hart);
      const next =
        (offset - MTIMECMP) % 8 === 0
          ? (cur & ~0xffffffffn) | BigInt(v >>> 0)
          : (cur & 0xffffffffn) | (BigInt(v >>> 0) << 32n);
      this.cmpSet(hart, next);
      this.onTimerPending(hart, this.mtime >= next);
      this.onTimerDeadline(hart);
      return;
    }
    if (offset >= MSIP && offset < MSIP + this.harts * 4) {
      const hart = offset >> 2;
      this.msipSet(hart, v & 1);
      if ((v & 1) !== 0) this.onSoftwareInterrupt(hart);
      return;
    }
  }

  /** Raise a hart's software interrupt from the host (cross-vCPU IPI). */
  raiseSoftwareInterrupt(hart: number): void {
    this.msipSet(hart, 1);
    this.onSoftwareInterrupt(hart);
  }

  clearSoftwareInterrupt(hart: number): void {
    this.msipSet(hart, 0);
  }
}

/** sifive_test: writing a code ends the simulation. */
export const TEST_PASS = 0x5555;
export const TEST_FAIL = 0x3333;

export interface TestFinisherOptions {
  onFinish(code: number, failed: boolean): void;
}

export class TestFinisher implements Device {
  readonly name = 'sifive_test';
  readonly base = TEST_BASE;
  readonly size = TEST_SIZE;
  /** Last code written, for tests that inspect instead of exiting. */
  lastCode = 0;
  finished = false;

  constructor(private readonly opts: TestFinisherOptions) {}

  read(): number {
    return 0;
  }

  write(_offset: number, _size: number, value: number): void {
    const code = value & 0xffff;
    if (code !== TEST_PASS && code !== TEST_FAIL) return;
    this.lastCode = code;
    this.finished = true;
    this.opts.onFinish(code, code === TEST_FAIL);
  }
}

/**
 * Minimal PLIC: priorities, enable bits, threshold, claim/complete.
 *
 * Only the parts a driver actually pokes during boot are modelled; the wiring
 * from a device's interrupt line to a context is `raise(irq, level)`.
 */
export class Plic implements Device {
  readonly name = 'plic';
  readonly base = PLIC_BASE;
  readonly size = PLIC_SIZE;

  private readonly priority: Int32Array;
  private readonly pending: Set<number> = new Set();
  private readonly claimed: Set<number> = new Set();
  /** context -> { threshold, enables } */
  private readonly contexts: Array<{ threshold: number; enables: Set<number> }>;

  constructor(
    private readonly harts = 1,
    private readonly maxIrqs = 1024,
  ) {
    this.priority = new Int32Array(maxIrqs + 1);
    // Two contexts per hart (S-mode then M-mode), as on QEMU virt.
    this.contexts = Array.from({ length: harts * 2 }, () => ({ threshold: 0, enables: new Set<number>() }));
  }

  raise(irq: number, level: boolean): void {
    if (level) this.pending.add(irq);
    else this.pending.delete(irq);
  }

  /** Best pending-and-enabled irq for a context, or 0. */
  bestFor(context: number): number {
    const ctx = this.contexts[context];
    if (!ctx) return 0;
    let best = 0;
    let bestPri = ctx.threshold;
    for (const irq of this.pending) {
      if (!ctx.enables.has(irq)) continue;
      if (this.claimed.has(irq)) continue;
      const pri = this.priority[irq] ?? 0;
      if (pri > bestPri) {
        best = irq;
        bestPri = pri;
      }
    }
    return best;
  }

  read(offset: number, size: number): number {
    const v = truncate(size === 4 ? this.read32(offset) : 0, size);
    return v;
  }

  private read32(offset: number): number {
    if (offset < 0x1000) return this.priority[offset >> 2] ?? 0;
    if (offset >= 0x1000 && offset < 0x2000) {
      // Pending bits, one per 32 irqs.
      const word = (offset - 0x1000) >> 2;
      let v = 0;
      for (const irq of this.pending) {
        if (irq >> 5 === word) v |= 1 << (irq & 31);
      }
      return v;
    }
    if (offset >= 0x2000 && offset < 0x2000 + this.contexts.length * 0x80) {
      const ctxIdx = ((offset - 0x2000) / 0x80) | 0;
      const within = offset - 0x2000 - ctxIdx * 0x80;
      const ctx = this.contexts[ctxIdx]!;
      if (within < 0x80) {
        const word = within >> 2;
        let v = 0;
        for (const irq of ctx.enables) if (irq >> 5 === word) v |= 1 << (irq & 31);
        return v;
      }
      return 0;
    }
    if (offset >= 0x200000) {
      // Claim register: context = (offset - 0x200000) / 0x1000
      const ctxIdx = ((offset - 0x200000) >> 12) | 0;
      const within = (offset - 0x200000) % 0x1000;
      if (within === 0) return this.contexts[ctxIdx]?.threshold ?? 0;
      if (within !== 4 || !this.contexts[ctxIdx]) return 0;
      const irq = this.bestFor(ctxIdx);
      if (irq) {
        this.claimed.add(irq);
        this.pending.delete(irq);
      }
      return irq;
    }
    return 0;
  }

  write(offset: number, size: number, value: number): void {
    if (size !== 4) return;
    const v = value | 0;
    if (offset < 0x1000) {
      const irq = offset >> 2;
      if (irq < this.priority.length) this.priority[irq] = v & 7;
      return;
    }
    if (offset >= 0x2000 && offset < 0x2000 + this.contexts.length * 0x80) {
      const ctxIdx = ((offset - 0x2000) / 0x80) | 0;
      const within = offset - 0x2000 - ctxIdx * 0x80;
      const ctx = this.contexts[ctxIdx]!;
      if (within < 0x80) {
        const word = within >> 2;
        for (let bit = 0; bit < 32; bit++) {
          const irq = (word << 5) | bit;
          if (irq > this.maxIrqs) continue;
          if ((v >>> bit) & 1) ctx.enables.add(irq);
          else ctx.enables.delete(irq);
        }
        return;
      }
      return;
    }
    if (offset >= 0x200000) {
      const ctxIdx = ((offset - 0x200000) >> 12) | 0;
      const ctx = this.contexts[ctxIdx];
      if (!ctx) return;
      const within = (offset - 0x200000) % 0x1000;
      if (within === 0) ctx.threshold = v & 7;
      else if (within === 4) this.claimed.delete(v);
      return;
    }
  }
}
