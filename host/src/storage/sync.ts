/** Minimal synchronous byte-range primitive shared by OPFS and fault-injection tests. */
export interface SyncAccessHandleLike {
  getSize(): number;
  read(buffer: Uint8Array, offset: number): number;
  write(buffer: Uint8Array, offset: number): number;
  flush(): void;
  truncate(size: number): void;
  close(): void;
}

export interface BlockReader {
  readonly sectors: number;
  readonly sectorSize: number;
  read(sector: number, count: number): Uint8Array;
}

export interface BlockDevice extends BlockReader {
  write(sector: number, data: Uint8Array): void;
  flush(): void;
  close(): void;
}

export function checkedRange(
  sectors: number,
  sectorSize: number,
  sector: number,
  count: number,
  bytes?: number,
): void {
  if (
    !Number.isSafeInteger(sector) ||
    !Number.isSafeInteger(count) ||
    sector < 0 ||
    count < 0 ||
    sector > sectors ||
    count > sectors - sector ||
    (bytes !== undefined && bytes !== count * sectorSize)
  ) {
    throw new RangeError('block range outside device');
  }
}

/** Fixed-geometry sector device over a synchronous access handle. */
export class SyncBlockDevice implements BlockDevice {
  constructor(
    private readonly handle: SyncAccessHandleLike,
    readonly sectors: number,
    readonly sectorSize = 512,
  ) {
    if (!Number.isSafeInteger(sectors) || sectors < 1 || ![512, 4096].includes(sectorSize)) {
      throw new RangeError('invalid block geometry');
    }
    const bytes = sectors * sectorSize;
    if (!Number.isSafeInteger(bytes) || handle.getSize() < bytes) {
      throw new RangeError('block backing file is too small');
    }
  }

  read(sector: number, count: number): Uint8Array {
    checkedRange(this.sectors, this.sectorSize, sector, count);
    const out = new Uint8Array(count * this.sectorSize);
    let done = 0;
    while (done < out.length) {
      const n = this.handle.read(out.subarray(done), sector * this.sectorSize + done);
      if (n <= 0) throw new Error('short block read');
      done += n;
    }
    return out;
  }

  write(sector: number, data: Uint8Array): void {
    checkedRange(this.sectors, this.sectorSize, sector, data.length / this.sectorSize, data.length);
    if (data.length % this.sectorSize !== 0) throw new RangeError('whole sectors required');
    let done = 0;
    while (done < data.length) {
      const n = this.handle.write(data.subarray(done), sector * this.sectorSize + done);
      if (n <= 0) throw new Error('short block write');
      done += n;
    }
  }

  flush(): void {
    this.handle.flush();
  }

  close(): void {
    this.handle.close();
  }
}

/** In-memory reference backend; it is never evidence of OPFS performance. */
export class MemorySyncHandle implements SyncAccessHandleLike {
  private bytes: Uint8Array;
  closed = false;
  flushes = 0;
  constructor(size = 0) {
    this.bytes = new Uint8Array(size);
  }
  private active(): void {
    if (this.closed) throw new Error('handle is closed');
  }
  getSize(): number {
    this.active();
    return this.bytes.length;
  }
  read(buffer: Uint8Array, offset: number): number {
    this.active();
    if (offset < 0 || offset > this.bytes.length) throw new RangeError('read outside file');
    const n = Math.min(buffer.length, this.bytes.length - offset);
    buffer.set(this.bytes.subarray(offset, offset + n));
    return n;
  }
  write(buffer: Uint8Array, offset: number): number {
    this.active();
    if (offset < 0 || offset + buffer.length > this.bytes.length) throw new RangeError('write outside file');
    this.bytes.set(buffer, offset);
    return buffer.length;
  }
  flush(): void {
    this.active();
    this.flushes++;
  }
  truncate(size: number): void {
    this.active();
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('invalid file size');
    const next = new Uint8Array(size);
    next.set(this.bytes.subarray(0, size));
    this.bytes = next;
  }
  close(): void {
    this.closed = true;
  }
}

export class MemoryBlockDevice implements BlockDevice {
  readonly sectorSize = 512;
  flushes = 0;
  closed = false;
  constructor(
    readonly sectors: number,
    fill = 0,
  ) {
    this.bytes = new Uint8Array(sectors * this.sectorSize).fill(fill);
  }
  private readonly bytes: Uint8Array;
  read(sector: number, count: number): Uint8Array {
    checkedRange(this.sectors, this.sectorSize, sector, count);
    return this.bytes.slice(sector * 512, (sector + count) * 512);
  }
  write(sector: number, data: Uint8Array): void {
    checkedRange(this.sectors, this.sectorSize, sector, data.length / 512, data.length);
    if (data.length % 512 !== 0) throw new RangeError('whole sectors required');
    this.bytes.set(data, sector * 512);
  }
  flush(): void {
    this.flushes++;
  }
  close(): void {
    this.closed = true;
  }
}
