/**
 * Synchronous OPFS block device (ADR-0005's virtio-blk primitive).
 *
 * `createSyncAccessHandle()` is the only synchronous, byte-range-addressable
 * storage the browser gives a worker, and a guest that blocks on I/O cannot
 * await a promise - so this is the shape the real disk backend must take.
 *
 * Constraints the spike (Spike C) confirmed in Chromium 158 and this module
 * encodes:
 *
 *  - **Worker only.** The method is not even exposed on the main thread
 *    (`file.createSyncAccessHandle is not a function` there); callers must
 *    open the device from a worker.
 *  - **`read`/`write`, not `readSync`/`writeSync`.** The sync handle's
 *    methods carry no suffix (the handle itself is the synchronous part), and
 *    this Chromium rejects the `{ mode }` open option, so we open with the
 *    default mode.
 *  - **`at` addresses the *file*; `fileOffset` is ignored (Chromium 158).**
 *    The probe behind this (`docs/spikes/spike-c-storage.md` §3) shows a read
 *    with `{ at: 512 }` filling the buffer from index 0 with the bytes at
 *    file offset 512, while `{ fileOffset: 512 }` silently reads the cursor
 *    instead. Positional I/O must therefore pass `at` and hand the handle a
 *    subarray view for the buffer side.
 *  - **One access handle per file at a time.** A second open (another
 *    worker/tab) is rejected; multi-tab safety therefore has to come from a
 *    Web Locks single-writer above this layer, exactly as ADR-0005 says.
 *  - **Byte ranges, not sectors, are the unit the handle speaks.** Sectors
 *    (512 B) are the block device's contract and map 1:1 onto offsets here.
 *
 * The file lives at `<OPFS root>/wasmnux-disks-v1/<name>.img` and is grown on
 * open so `sectors` is always addressable.
 */

import { SECTOR_BYTES } from './block.ts';

/** Directory under the OPFS root that holds raw disk images. */
export const DISK_DIR = 'wasmnux-disks-v1';

export interface SyncBlockDevice {
  /** Read `count` sectors starting at `sector` (synchronous). */
  readSync(sector: number, count: number): Uint8Array;
  /** Write `data` (a multiple of the sector size) at `sector` (synchronous). */
  writeSync(sector: number, data: Uint8Array): void;
  /** Force buffered writes to durable storage - the guest's fsync path. */
  flush(): void;
  /** Flush and release the file's exclusive access-handle lock. */
  close(): void;
  readonly sectors: number;
}

/**
 * The raw handle shape the disk code relies on. The DOM lib models `read`/
 * `write` but only `{ at }` options; the spec (and Chromium) also take
 * `fileOffset` for positional I/O, which a block device cannot do without.
 */
export type RawSyncHandle = {
  /** `at` is the file offset; the buffer is filled from index 0. */
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};

/** Open a raw sync handle on `<DISK_DIR>/<fileName>` (worker only). */
export async function openRawSyncFile(fileName: string): Promise<RawSyncHandle> {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DISK_DIR, { create: true });
  const file = await dir.getFileHandle(fileName, { create: true });
  return (await file.createSyncAccessHandle()) as unknown as RawSyncHandle;
}

/** Delete `<DISK_DIR>/<fileName>` if it exists (anything else rethrows). */
export async function removeDiskFile(fileName: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DISK_DIR, { create: true });
  await dir.removeEntry(fileName).catch((error: DOMException) => {
    // Swallowing every error here once hid a filename mismatch that leaked a
    // 32 MiB file per benchmark sample until the origin refused the next
    // truncate — only "it was already gone" is acceptable.
    if (error.name !== 'NotFoundError') throw error;
  });
}

function checkSector(sector: number, count: number, sectors: number): void {
  if (!Number.isInteger(sector) || !Number.isInteger(count) || sector < 0 || count < 1)
    throw new RangeError('invalid sector range');
  if (sector + count > sectors) throw new RangeError('sector beyond device');
}

/**
 * Open (creating and growing as needed) a synchronous block device.
 * Rejects if the file is already open elsewhere (exclusive access handle).
 */
export async function openSyncBlockDevice(name: string, sectors: number): Promise<SyncBlockDevice> {
  if (!Number.isInteger(sectors) || sectors < 1) throw new RangeError('invalid sector count');
  // Not exposed on the main thread; NoModificationAllowedError if already open.
  const handle = await openRawSyncFile(`${name}.img`);
  const bytes = sectors * SECTOR_BYTES;
  if (handle.getSize() < bytes) handle.truncate(bytes);

  return {
    sectors,
    readSync(sector: number, count: number): Uint8Array {
      checkSector(sector, count, sectors);
      const out = new Uint8Array(count * SECTOR_BYTES);
      let at = 0;
      while (at < out.length) {
        // `at` (file offset) + subarray (buffer offset): this Chromium fills
        // the buffer from index 0 regardless of any buffer-side position.
        const n = handle.read(out.subarray(at), { at: sector * SECTOR_BYTES + at });
        if (n <= 0) throw new Error('OPFS short read');
        at += n;
      }
      return out;
    },
    writeSync(sector: number, data: Uint8Array): void {
      if (data.byteLength === 0 || data.byteLength % SECTOR_BYTES !== 0)
        throw new RangeError('write must be whole sectors');
      checkSector(sector, data.byteLength / SECTOR_BYTES, sectors);
      let at = 0;
      while (at < data.byteLength) {
        const n = handle.write(data.subarray(at), { at: sector * SECTOR_BYTES + at });
        if (n <= 0) throw new Error('OPFS short write');
        at += n;
      }
    },
    flush(): void {
      handle.flush();
    },
    close(): void {
      handle.flush();
      handle.close();
    },
  };
}
