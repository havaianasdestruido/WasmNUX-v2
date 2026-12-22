import { describe, expect, it } from 'vitest';
import { crc32, JournaledCowDevice } from '../src/storage/journal.ts';
import { MemoryBlockDevice, MemorySyncHandle, type SyncAccessHandleLike } from '../src/storage/sync.ts';

const CAPACITY = 65536;
const BASE_SECTORS = 64;

function filled(): MemoryBlockDevice {
  const base = new MemoryBlockDevice(BASE_SECTORS);
  for (let sector = 0; sector < BASE_SECTORS; sector++) {
    const bytes = new Uint8Array(512).fill(sector);
    base.write(sector, bytes);
  }
  return base;
}

function sector(device: { read(sector: number, count: number): Uint8Array }, index: number): number[] {
  return [...device.read(index, 1)];
}

function snapshot(handle: MemorySyncHandle): Uint8Array {
  const bytes = new Uint8Array(handle.getSize());
  expect(handle.read(bytes, 0)).toBe(bytes.length);
  return bytes;
}

function restore(handle: MemorySyncHandle, bytes: Uint8Array): void {
  handle.truncate(bytes.length);
  expect(handle.write(bytes, 0)).toBe(bytes.length);
}

describe('journaled COW block device', () => {
  it('preserves the base, merges cross-chunk writes and recovers committed state', () => {
    const handle = new MemorySyncHandle();
    const device = JournaledCowDevice.create(handle, filled(), 4096, CAPACITY);
    expect(sector(device, 0)).toEqual(new Array(512).fill(0));
    const write = new Uint8Array(16 * 512);
    write.fill(0xa5);
    device.write(2, write); // crosses three 4 KiB chunks
    expect(sector(device, 1)).toEqual(new Array(512).fill(1));
    expect(sector(device, 2)[0]).toBe(0xa5);
    expect(sector(device, 17)[511]).toBe(0xa5);
    expect(sector(device, 18)).toEqual(new Array(512).fill(18));
    const reopened = JournaledCowDevice.open(handle, filled());
    expect(sector(reopened, 9)).toEqual(new Array(512).fill(0xa5));
    expect(sector(reopened, 40)).toEqual(new Array(512).fill(40));
  });

  it('recovers a partial write and ignores a torn uncommitted transaction', () => {
    const handle = new MemorySyncHandle();
    const device = JournaledCowDevice.create(handle, filled(), 4096, CAPACITY);
    device.write(0, new Uint8Array(512).fill(0x11));
    const committedTail = 4096 + device.logBytesUsed;
    device.write(8, new Uint8Array(512).fill(0x22));
    const crashed = snapshot(handle);
    crashed.fill(0, committedTail + 17); // tear the second transaction, retain fixed file size
    restore(handle, crashed);
    const recovered = JournaledCowDevice.open(handle, filled());
    expect(sector(recovered, 0)[0]).toBe(0x11);
    expect(sector(recovered, 8)).toEqual(new Array(512).fill(8));
    recovered.write(16, new Uint8Array(512).fill(0x33));
    const reopenedAgain = JournaledCowDevice.open(handle, filled());
    expect(sector(reopenedAgain, 0)[0]).toBe(0x11);
    expect(sector(reopenedAgain, 16)[0]).toBe(0x33);
    expect(sector(reopenedAgain, 8)).toEqual(new Array(512).fill(8));
  });

  it('supports aligned and partial discard, rejects invalid geometry and bounds', () => {
    const handle = new MemorySyncHandle();
    const device = JournaledCowDevice.create(handle, filled(), 4096, CAPACITY);
    device.discard(0, 8);
    expect(sector(device, 3)).toEqual(new Array(512).fill(0));
    device.write(9, new Uint8Array(512).fill(0x7f));
    device.discard(9, 1);
    expect(sector(device, 9)).toEqual(new Array(512).fill(0));
    expect(sector(device, 10)).toEqual(new Array(512).fill(10));
    expect(() => device.read(64, 1)).toThrow(RangeError);
    expect(() => device.write(0, new Uint8Array(1))).toThrow(RangeError);
    expect(() => JournaledCowDevice.create(new MemorySyncHandle(), filled(), 512, CAPACITY)).toThrow(
      RangeError,
    );
  });

  it('avoids base reads for full chunks and flushes only on request', () => {
    class CountingBase extends MemoryBlockDevice {
      reads = 0;
      override read(sector: number, count: number): Uint8Array {
        this.reads++;
        return super.read(sector, count);
      }
    }
    const fullBase = new CountingBase(BASE_SECTORS);
    const fullHandle = new MemorySyncHandle();
    const full = JournaledCowDevice.create(fullHandle, fullBase, 4096, CAPACITY);
    expect(fullHandle.flushes).toBe(1); // header creation
    full.write(0, new Uint8Array(4096).fill(7));
    expect(fullBase.reads).toBe(0);
    expect(fullHandle.flushes).toBe(1);
    full.flush();
    expect(fullHandle.flushes).toBe(2);

    const partialBase = new CountingBase(BASE_SECTORS);
    const partial = JournaledCowDevice.create(new MemorySyncHandle(), partialBase, 4096, CAPACITY);
    partial.write(0, new Uint8Array(512).fill(7));
    expect(partialBase.reads).toBe(1);
  });

  it('handles short I/O and recovers the durable outcome of an ambiguous flush', () => {
    const inner = new MemorySyncHandle();
    let flushes = 0;
    let failFlush = false;
    const handle: SyncAccessHandleLike = {
      getSize: () => inner.getSize(),
      read: (buffer, offset) => inner.read(buffer.subarray(0, Math.min(7, buffer.length)), offset),
      write: (buffer, offset) => inner.write(buffer.subarray(0, Math.min(7, buffer.length)), offset),
      flush: () => {
        flushes++;
        if (failFlush) throw new Error('injected flush failure');
        inner.flush();
      },
      truncate: (size) => inner.truncate(size),
      close: () => inner.close(),
    };
    const device = JournaledCowDevice.create(handle, filled(), 4096, CAPACITY);
    device.write(0, new Uint8Array(512).fill(0x44));
    device.flush();
    expect(sector(device, 0)[0]).toBe(0x44);
    failFlush = true;
    expect(() => {
      device.write(8, new Uint8Array(512).fill(0x55));
      device.flush();
    }).toThrow(/injected/);
    expect(() => device.read(0, 1)).toThrow(/requires reopen/);
    failFlush = false;
    const reopened = JournaledCowDevice.open(handle, filled());
    expect(sector(reopened, 0)[0]).toBe(0x44);
    expect(sector(reopened, 8)[0]).toBe(0x55); // all commit bytes preceded the failed flush
    expect(flushes).toBeGreaterThanOrEqual(4);
  });

  it('does not apply a payload whose checksum fails and rejects changed base geometry', () => {
    const handle = new MemorySyncHandle();
    const device = JournaledCowDevice.create(handle, filled(), 4096, CAPACITY);
    device.write(0, new Uint8Array(512).fill(3));
    const bytes = snapshot(handle);
    bytes[4096 + 40 + 20]! ^= 1;
    restore(handle, bytes);
    const recovered = JournaledCowDevice.open(handle, filled());
    expect(sector(recovered, 0)).toEqual(new Array(512).fill(0));
    expect(crc32(new Uint8Array([1, 2, 3]))).toBe(0x55bc801d);
    const validHandle = new MemorySyncHandle();
    JournaledCowDevice.create(validHandle, filled(), 4096, CAPACITY);
    expect(() => JournaledCowDevice.open(validHandle, new MemoryBlockDevice(32))).toThrow(/mismatch/);
  });
});
