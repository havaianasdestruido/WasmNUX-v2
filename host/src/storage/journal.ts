import { checkedRange, type BlockReader, type SyncAccessHandleLike } from './sync.ts';

export const JOURNAL_HEADER_BYTES = 4096;
export const JOURNAL_RECORD_BYTES = 40;
const MAGIC = new TextEncoder().encode('WNXCOW01');
const RECORD_MAGIC = 0x314b4e57;
const VERSION = 1;
const WRITE = 1;
const DISCARD = 2;
const COMMIT = 3;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ChunkRef {
  kind: 'data' | 'discard';
  offset: number;
  chunk: number;
}

interface Update {
  type: typeof WRITE | typeof DISCARD;
  chunk: number;
  payload: Uint8Array;
}

/**
 * Checksummed commit-log COW overlay. One writer per sync access handle.
 * Writes become durable only when flush() returns, matching raw block semantics.
 */
export class JournaledCowDevice implements BlockReader {
  readonly sectorSize: number;
  readonly sectors: number;
  private readonly chunks = new Map<number, ChunkRef>();
  private tail = JOURNAL_HEADER_BYTES;
  private nextTx = 1;
  private failure: unknown;
  private readonly logEnd: number;

  private constructor(
    private readonly handle: SyncAccessHandleLike,
    private readonly base: BlockReader,
    readonly chunkSize: number,
    readonly logCapacity: number,
  ) {
    this.sectorSize = base.sectorSize;
    this.sectors = base.sectors;
    this.logEnd = JOURNAL_HEADER_BYTES + logCapacity;
  }

  static create(
    handle: SyncAccessHandleLike,
    base: BlockReader,
    chunkSize: number,
    logCapacity: number,
  ): JournaledCowDevice {
    validateGeometry(base, chunkSize, logCapacity);
    if (handle.getSize() !== 0) throw new Error('refusing to replace a nonempty overlay');
    const device = new JournaledCowDevice(handle, base, chunkSize, logCapacity);
    handle.truncate(device.logEnd);
    const header = new Uint8Array(JOURNAL_HEADER_BYTES);
    header.set(MAGIC);
    const view = new DataView(header.buffer);
    view.setUint32(8, VERSION, true);
    view.setUint32(12, base.sectorSize, true);
    view.setUint32(16, base.sectors, true);
    view.setUint32(20, chunkSize, true);
    view.setUint32(24, logCapacity, true);
    view.setUint32(28, crc32(header.subarray(0, 28)), true);
    device.writeExact(0, header);
    handle.flush();
    return device;
  }

  static open(
    handle: SyncAccessHandleLike,
    base: BlockReader,
    expectedChunkSize?: number,
  ): JournaledCowDevice {
    if (handle.getSize() < JOURNAL_HEADER_BYTES) throw new Error('invalid overlay header');
    const header = deviceRead(handle, 0, JOURNAL_HEADER_BYTES);
    if (!MAGIC.every((byte, index) => header[index] === byte)) throw new Error('invalid overlay magic');
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    if (view.getUint32(28, true) !== crc32(header.subarray(0, 28)))
      throw new Error('overlay header CRC mismatch');
    const sectorSize = view.getUint32(12, true);
    const sectors = view.getUint32(16, true);
    const chunkSize = view.getUint32(20, true);
    const logCapacity = view.getUint32(24, true);
    if (
      view.getUint32(8, true) !== VERSION ||
      sectorSize !== base.sectorSize ||
      sectors !== base.sectors ||
      (expectedChunkSize !== undefined && chunkSize !== expectedChunkSize)
    ) {
      throw new Error('overlay geometry mismatch');
    }
    validateGeometry(base, chunkSize, logCapacity);
    if (handle.getSize() !== JOURNAL_HEADER_BYTES + logCapacity) throw new Error('overlay size mismatch');
    const device = new JournaledCowDevice(handle, base, chunkSize, logCapacity);
    device.recover();
    return device;
  }

  get logBytesUsed(): number {
    return this.tail - JOURNAL_HEADER_BYTES;
  }

  read(sector: number, count: number): Uint8Array {
    this.assertHealthy();
    checkedRange(this.sectors, this.sectorSize, sector, count);
    const out = new Uint8Array(count * this.sectorSize);
    let done = 0;
    while (done < out.length) {
      const absolute = sector * this.sectorSize + done;
      const chunk = Math.floor(absolute / this.chunkSize);
      const chunkOffset = absolute - chunk * this.chunkSize;
      const length = Math.min(out.length - done, this.chunkSize - chunkOffset);
      const ref = this.chunks.get(chunk);
      if (!ref) {
        const baseSector = (chunk * this.chunkSize) / this.sectorSize;
        const bytes = this.base.read(baseSector + chunkOffset / this.sectorSize, length / this.sectorSize);
        out.set(bytes, done);
      } else if (ref.kind === 'discard') {
        out.fill(0, done, done + length);
      } else {
        out.set(deviceRead(this.handle, ref.offset + chunkOffset, length), done);
      }
      done += length;
    }
    return out;
  }

  write(sector: number, data: Uint8Array): void {
    this.assertHealthy();
    checkedRange(this.sectors, this.sectorSize, sector, data.length / this.sectorSize, data.length);
    if (data.length % this.sectorSize !== 0) throw new RangeError('whole sectors required');
    const updates: Update[] = [];
    let done = 0;
    while (done < data.length) {
      const absolute = sector * this.sectorSize + done;
      const chunk = Math.floor(absolute / this.chunkSize);
      const chunkOffset = absolute - chunk * this.chunkSize;
      const length = Math.min(data.length - done, this.chunkSize - chunkOffset);
      const bytes =
        chunkOffset === 0 && length === this.chunkSize
          ? new Uint8Array(this.chunkSize)
          : this.materializeChunk(chunk);
      bytes.set(data.subarray(done, done + length), chunkOffset);
      updates.push({ type: WRITE, chunk, payload: bytes });
      done += length;
    }
    this.commit(updates);
  }

  /** Discard whole chunks where possible; partial chunks become zeroed COW writes. */
  discard(sector: number, count: number): void {
    this.assertHealthy();
    checkedRange(this.sectors, this.sectorSize, sector, count);
    const updates: Update[] = [];
    let done = 0;
    const total = count * this.sectorSize;
    while (done < total) {
      const absolute = sector * this.sectorSize + done;
      const chunk = Math.floor(absolute / this.chunkSize);
      const chunkOffset = absolute - chunk * this.chunkSize;
      const length = Math.min(total - done, this.chunkSize - chunkOffset);
      if (chunkOffset === 0 && length === this.chunkSize) {
        updates.push({ type: DISCARD, chunk, payload: new Uint8Array() });
      } else {
        const bytes = this.materializeChunk(chunk);
        bytes.fill(0, chunkOffset, chunkOffset + length);
        updates.push({ type: WRITE, chunk, payload: bytes });
      }
      done += length;
    }
    this.commit(updates);
  }

  flush(): void {
    this.assertHealthy();
    try {
      this.handle.flush();
    } catch (error) {
      // Durability is ambiguous after a flush error; do not append over a tail
      // until a fresh open has established which commit records survived.
      this.failure = error;
      throw error;
    }
  }

  private materializeChunk(chunk: number): Uint8Array {
    const ref = this.chunks.get(chunk);
    if (!ref) {
      return this.base.read((chunk * this.chunkSize) / this.sectorSize, this.chunkSize / this.sectorSize);
    }
    if (ref.kind === 'discard') return new Uint8Array(this.chunkSize);
    return deviceRead(this.handle, ref.offset, this.chunkSize);
  }

  private commit(updates: Update[]): void {
    if (updates.length === 0) return;
    const bytes = updates.reduce(
      (sum, update) => sum + JOURNAL_RECORD_BYTES + update.payload.length,
      JOURNAL_RECORD_BYTES,
    );
    if (this.tail + bytes > this.logEnd)
      throw new RangeError('overlay journal is full; compaction is required');
    if (this.nextTx > 0xffffffff)
      throw new RangeError('overlay transaction IDs exhausted; compaction is required');
    const tx = this.nextTx++;
    const start = this.tail;
    try {
      let offset = start;
      for (const update of updates) {
        if (update.type === WRITE && update.payload.length !== this.chunkSize) {
          throw new RangeError('write records contain a complete chunk');
        }
        offset = this.writeRecord(offset, tx, update.type, update.chunk, update.payload);
      }
      offset = this.writeRecord(offset, tx, COMMIT, 0, new Uint8Array());
      // Like a raw block write, this is not a durability boundary. flush()
      // persists the complete commit record and is where errors become ambiguous.
      let published = start;
      for (const update of updates) {
        if (update.type === WRITE)
          this.chunks.set(update.chunk, {
            kind: 'data',
            offset: published + JOURNAL_RECORD_BYTES,
            chunk: update.chunk,
          });
        else this.chunks.set(update.chunk, { kind: 'discard', offset: 0, chunk: update.chunk });
        published += JOURNAL_RECORD_BYTES + update.payload.length;
      }
      this.tail = offset;
    } catch (error) {
      // Never append after a partial write until a fresh open has scanned the
      // log and established the last complete commit tail.
      this.failure = error;
      throw error;
    }
  }

  private assertHealthy(): void {
    if (this.failure !== undefined) {
      throw new Error('overlay requires reopen after an I/O failure', { cause: this.failure });
    }
  }

  private writeRecord(offset: number, tx: number, type: number, chunk: number, payload: Uint8Array): number {
    const header = new Uint8Array(JOURNAL_RECORD_BYTES);
    const view = new DataView(header.buffer);
    view.setUint32(0, RECORD_MAGIC, true);
    view.setUint8(4, type);
    view.setUint16(6, JOURNAL_RECORD_BYTES, true);
    view.setUint32(8, payload.length, true);
    view.setUint32(12, chunk, true);
    view.setUint32(24, tx, true);
    view.setUint32(28, crc32(payload), true);
    view.setUint32(32, crc32(header.subarray(0, 32)), true);
    this.writeExact(offset, header);
    if (payload.length) this.writeExact(offset + JOURNAL_RECORD_BYTES, payload);
    return offset + JOURNAL_RECORD_BYTES + payload.length;
  }

  private recover(): void {
    this.chunks.clear();
    let offset = JOURNAL_HEADER_BYTES;
    let committedTail = offset;
    let pendingTx = -1;
    let pending: Array<{ type: number; chunk: number; offset: number; payload: number }> = [];
    let committedTx = 0;
    while (offset + JOURNAL_RECORD_BYTES <= this.logEnd) {
      const header = deviceRead(this.handle, offset, JOURNAL_RECORD_BYTES);
      const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
      const payloadBytes = view.getUint32(8, true);
      const total = JOURNAL_RECORD_BYTES + payloadBytes;
      if (
        view.getUint32(0, true) !== RECORD_MAGIC ||
        view.getUint16(6, true) !== JOURNAL_RECORD_BYTES ||
        view.getUint32(32, true) !== crc32(header.subarray(0, 32)) ||
        offset + total > this.logEnd
      ) {
        break;
      }
      const payload = deviceRead(this.handle, offset + JOURNAL_RECORD_BYTES, payloadBytes);
      if (view.getUint32(28, true) !== crc32(payload)) break;
      const type = view.getUint8(4);
      const tx = view.getUint32(24, true);
      const chunk = view.getUint32(12, true);
      if (type === WRITE || type === DISCARD) {
        if (chunk >= (this.sectors * this.sectorSize) / this.chunkSize) break;
        if (type === WRITE && payloadBytes !== this.chunkSize) break;
        if (type === DISCARD && payloadBytes !== 0) break;
        if (tx !== pendingTx) {
          // Records are append-only and transactions cannot overlap. A new tx
          // after an incomplete one is corruption, not a reason to skip ahead.
          if (pendingTx !== -1 || tx !== committedTx + 1) break;
          pendingTx = tx;
          pending = [];
        }
        pending.push({ type, chunk, offset: offset + JOURNAL_RECORD_BYTES, payload: payloadBytes });
      } else if (type === COMMIT && payloadBytes === 0 && tx === pendingTx && tx === committedTx + 1) {
        for (const record of pending) {
          if (record.type === WRITE)
            this.chunks.set(record.chunk, { kind: 'data', offset: record.offset, chunk: record.chunk });
          else this.chunks.set(record.chunk, { kind: 'discard', offset: 0, chunk: record.chunk });
        }
        offset += total;
        committedTail = offset;
        committedTx = tx;
        pendingTx = -1;
        pending = [];
        continue;
      } else {
        break;
      }
      offset += total;
    }
    if (this.handle.getSize() !== committedTail) {
      this.handle.truncate(committedTail);
      // The file's allocated log region is restored before the next append.
      this.handle.truncate(this.logEnd);
      this.handle.flush();
    }
    this.tail = committedTail;
    this.nextTx = committedTx + 1;
  }

  private writeExact(offset: number, bytes: Uint8Array): void {
    let done = 0;
    while (done < bytes.length) {
      const n = this.handle.write(bytes.subarray(done), offset + done);
      if (n <= 0) throw new Error('short overlay write');
      done += n;
    }
  }
}

function validateGeometry(base: BlockReader, chunkSize: number, logCapacity: number): void {
  if (
    !Number.isSafeInteger(base.sectors) ||
    base.sectors < 1 ||
    !Number.isSafeInteger(base.sectorSize) ||
    base.sectorSize < 512 ||
    base.sectorSize > 1024 * 1024 ||
    (base.sectorSize & (base.sectorSize - 1)) !== 0 ||
    !Number.isSafeInteger(base.sectors * base.sectorSize) ||
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < 4096 ||
    chunkSize > 1024 * 1024 ||
    (chunkSize & (chunkSize - 1)) !== 0 ||
    chunkSize % base.sectorSize !== 0 ||
    (base.sectors * base.sectorSize) % chunkSize !== 0 ||
    !Number.isSafeInteger(logCapacity) ||
    logCapacity < 65536 ||
    logCapacity % 4096 !== 0
  ) {
    throw new RangeError('invalid COW geometry');
  }
}

function deviceRead(handle: SyncAccessHandleLike, offset: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const n = handle.read(out.subarray(done), offset + done);
    if (n <= 0) throw new Error('short overlay read');
    done += n;
  }
  return out;
}
