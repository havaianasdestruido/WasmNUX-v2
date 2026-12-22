import { truncate, type Device } from './bus.ts';
import { CLINT_BASE, CLINT_SIZE } from './clint.ts';
import type { SmpChannel } from '../smp/channel.ts';

const MSIP = 0x0000;
const MTIMECMP = 0x4000;
const MTIME = 0xbff8;
const NO_DEADLINE = 0xffffffffffffffffn;

function align8(value: number): number {
  return (value + 7) & ~7;
}

/** Layout and initial contents of the CLINT shared by every hart worker. */
export function createSharedClint(harts: number, nowMs = Date.now()): SharedArrayBuffer {
  if (!Number.isInteger(harts) || harts < 1 || harts > 64) throw new RangeError('invalid hart count');
  if (!Number.isFinite(nowMs)) throw new RangeError('invalid CLINT epoch');
  const cmpOffset = align8(16 + harts * 4);
  const buffer = new SharedArrayBuffer(cmpOffset + harts * 8);
  const words = new BigInt64Array(buffer, 0, 2);
  Atomics.store(words, 0, BigInt(Math.round(nowMs)) * 1_000_000n);
  Atomics.store(words, 1, 0n);
  const compare = new BigInt64Array(buffer, cmpOffset, harts);
  for (let hart = 0; hart < harts; hart++) Atomics.store(compare, hart, NO_DEADLINE);
  return buffer;
}

/**
 * QEMU-virt CLINT registers in SharedArrayBuffer.
 *
 * Each worker attaches to the same epoch, mtime, msip array and mtimecmp array.
 * MSIP writes ping the target hart's SmpChannel gate, so WFI can sleep in
 * Atomics.wait instead of polling. The spike uses Atomics for every shared
 * register access; multi-word guest writes retain the RISC-V recommended
 * read/compare/retry responsibility in the guest driver.
 */
export class SharedClint implements Device {
  readonly name = 'clint';
  readonly base = CLINT_BASE;
  readonly size = CLINT_SIZE;
  readonly harts: number;
  private readonly epoch: BigInt64Array;
  private readonly mtime: BigInt64Array;
  private readonly msip: Int32Array;
  private readonly compare: BigInt64Array;
  private readonly cmpOffset: number;
  private timerWasPending = false;

  constructor(
    readonly buffer: SharedArrayBuffer,
    harts: number,
    private readonly hartId: number,
    private readonly channel: SmpChannel,
  ) {
    if (!Number.isInteger(harts) || harts < 1 || channel.harts !== harts) {
      throw new RangeError('CLINT/channel hart count mismatch');
    }
    if (!Number.isInteger(hartId) || hartId < 0 || hartId >= harts) throw new RangeError('invalid hart id');
    this.harts = harts;
    this.cmpOffset = align8(16 + harts * 4);
    if (buffer.byteLength !== this.cmpOffset + harts * 8) throw new RangeError('invalid shared CLINT size');
    this.epoch = new BigInt64Array(buffer, 0, 1);
    this.mtime = new BigInt64Array(buffer, 8, 1);
    this.msip = new Int32Array(buffer, 16, harts);
    this.compare = new BigInt64Array(buffer, this.cmpOffset, harts);
  }

  private wake(hart: number): void {
    this.channel.ping(hart);
  }

  private deadline(hart: number): bigint {
    return BigInt.asUintN(64, Atomics.load(this.compare, hart));
  }

  tick(nowNs: bigint): void {
    const elapsed = nowNs - Atomics.load(this.epoch, 0);
    const ticks = elapsed <= 0n ? 0n : elapsed / 100n; // QEMU virt: 10 MHz
    Atomics.store(this.mtime, 0, ticks);
    const pending = this.timerInterruptPending(this.hartId);
    if (pending && !this.timerWasPending) this.wake(this.hartId);
    this.timerWasPending = pending;
  }

  get time(): bigint {
    return Atomics.load(this.mtime, 0);
  }

  setCompare(hart: number, value: bigint): void {
    this.checkHart(hart);
    Atomics.store(this.compare, hart, BigInt.asUintN(64, value));
    if (this.timerInterruptPending(hart)) this.wake(hart);
  }

  softwareInterruptPending(hart: number): boolean {
    this.checkHart(hart);
    return Atomics.load(this.msip, hart) !== 0;
  }

  timerInterruptPending(hart: number): boolean {
    this.checkHart(hart);
    return BigInt.asUintN(64, Atomics.load(this.mtime, 0)) >= this.deadline(hart);
  }

  /** Bounded Atomics.wait timeout; zero means the deadline is already due. */
  nextWakeMs(hart: number): number {
    const deadline = this.deadline(hart);
    const remaining = deadline - BigInt.asUintN(64, Atomics.load(this.mtime, 0));
    if (remaining <= 0n) return 0;
    if (deadline === NO_DEADLINE) return 1000;
    return Math.max(1, Math.min(1000, Number((remaining * 100n + 999_999n) / 1_000_000n)));
  }

  read(offset: number, size: number): number {
    return truncate(size === 8 ? Number(this.read64(offset) & 0xffffffffn) : this.read32(offset), size);
  }

  read32(offset: number): number {
    if (offset >= MTIME && offset < MTIME + 8) {
      const value = Atomics.load(this.mtime, 0);
      return Number(offset === MTIME ? value & 0xffffffffn : (value >> 32n) & 0xffffffffn) | 0;
    }
    if (offset >= MTIMECMP && offset < MTIMECMP + this.harts * 8) {
      const hart = (offset - MTIMECMP) >> 3;
      const value = this.deadline(hart);
      return Number((offset - MTIMECMP) % 8 === 0 ? value & 0xffffffffn : (value >> 32n) & 0xffffffffn) | 0;
    }
    if (offset >= MSIP && offset < MSIP + this.harts * 4) {
      return Atomics.load(this.msip, offset >> 2);
    }
    return 0;
  }

  private read64(offset: number): bigint {
    if (offset >= MTIME && offset < MTIME + 8) return Atomics.load(this.mtime, 0);
    if (offset >= MTIMECMP && offset < MTIMECMP + this.harts * 8) {
      return this.deadline((offset - MTIMECMP) >> 3);
    }
    return BigInt(this.read32(offset));
  }

  write(offset: number, size: number, value: number): void {
    const v = truncate(value, size);
    if (offset >= MTIME && offset < MTIME + 8) {
      const previous = Atomics.load(this.mtime, 0);
      const next =
        offset === MTIME
          ? (previous & ~0xffffffffn) | BigInt(v >>> 0)
          : (previous & 0xffffffffn) | (BigInt(v >>> 0) << 32n);
      Atomics.store(this.mtime, 0, next);
      return;
    }
    if (offset >= MTIMECMP && offset < MTIMECMP + this.harts * 8) {
      const hart = (offset - MTIMECMP) >> 3;
      const previous = this.deadline(hart);
      const next =
        (offset - MTIMECMP) % 8 === 0
          ? (previous & ~0xffffffffn) | BigInt(v >>> 0)
          : (previous & 0xffffffffn) | (BigInt(v >>> 0) << 32n);
      Atomics.store(this.compare, hart, next);
      if (this.timerInterruptPending(hart)) this.wake(hart);
      return;
    }
    if (offset >= MSIP && offset < MSIP + this.harts * 4) {
      const hart = offset >> 2;
      Atomics.store(this.msip, hart, v & 1);
      if ((v & 1) !== 0) this.wake(hart);
    }
  }

  raiseSoftwareInterrupt(hart: number): void {
    this.checkHart(hart);
    Atomics.store(this.msip, hart, 1);
    this.wake(hart);
  }

  clearSoftwareInterrupt(hart: number): void {
    this.checkHart(hart);
    Atomics.store(this.msip, hart, 0);
  }

  private checkHart(hart: number): void {
    if (!Number.isInteger(hart) || hart < 0 || hart >= this.harts) throw new RangeError('invalid hart id');
  }
}
