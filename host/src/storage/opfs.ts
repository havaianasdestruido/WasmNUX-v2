/**
 * OPFS synchronous byte-range file (Spike C).
 *
 * `createSyncAccessHandle()` is the only synchronous, byte-range-addressable
 * storage primitive a worker has, which is exactly what a virtio-blk backend
 * needs: the guest blocks on I/O and cannot await a promise (ADR-0005).
 * Handles are exclusive per file, so every open path here closes in a
 * `finally` and concurrent contexts must coordinate (Web Locks in the
 * snapshot layer; the device itself is single-writer).
 *
 * This module is the production primitive the Spike C benchmark measures
 * (chunk-size sweep, random IOPS, flush cost) and the future block backend
 * will be built on.
 */

export const SPIKE_C_DIR = 'wasmnux-spike-c-v1';

function validName(name: string): void {
  if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) throw new RangeError('invalid file name');
}

/** One open synchronous access handle. Not re-entrant; one owner at a time. */
export class OpfsSyncFile {
  private closed = false;
  private constructor(private readonly handle: FileSystemSyncAccessHandle) {}

  /** Open (creating if asked) a named file under the spike directory. */
  static async open(name: string, create = true): Promise<OpfsSyncFile> {
    validName(name);
    if (!navigator.storage?.getDirectory) throw new Error('OPFS required');
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(SPIKE_C_DIR, { create: true });
    const file = await dir.getFileHandle(name, { create });
    return new OpfsSyncFile(await file.createSyncAccessHandle());
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('handle closed');
  }

  get size(): number {
    this.ensureOpen();
    return this.handle.getSize();
  }

  /** Read `bytes.length` bytes at `offset`; returns the count actually read. */
  read(bytes: Uint8Array, offset: number): number {
    this.ensureOpen();
    return this.handle.read(bytes, { at: offset });
  }

  /** Write at `offset` (extending the file as needed); returns bytes written. */
  write(bytes: Uint8Array, offset: number): number {
    this.ensureOpen();
    return this.handle.write(bytes, { at: offset });
  }

  truncate(size: number): void {
    this.ensureOpen();
    this.handle.truncate(size);
  }

  /** Push buffered data to durable storage; the guest fsync acknowledgement. */
  flush(): void {
    this.ensureOpen();
    this.handle.flush();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.handle.flush();
    this.handle.close();
  }
}

/** Run `body` with an open handle, closing it even when the body throws. */
export async function withOpfsFile<T>(
  name: string,
  create: boolean,
  body: (file: OpfsSyncFile) => T,
): Promise<T> {
  const file = await OpfsSyncFile.open(name, create);
  try {
    return body(file);
  } finally {
    file.close();
  }
}
