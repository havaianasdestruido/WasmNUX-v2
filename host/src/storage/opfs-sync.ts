import type { SyncAccessHandleLike } from './sync.ts';

interface SyncHandle {
  getSize(): number;
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  flush(): void;
  truncate(size: number): void;
  close(): void;
}

interface FileHandle {
  createSyncAccessHandle(): Promise<SyncHandle>;
}

interface DirectoryHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandle>;
  removeEntry(name: string): Promise<void>;
}

/** Adapter for the worker-only FileSystemSyncAccessHandle API. */
export class OpfsSyncAccessHandle implements SyncAccessHandleLike {
  constructor(private readonly handle: SyncHandle) {}
  getSize(): number {
    return this.handle.getSize();
  }
  read(buffer: Uint8Array, offset: number): number {
    return this.handle.read(buffer, { at: offset });
  }
  write(buffer: Uint8Array, offset: number): number {
    return this.handle.write(buffer, { at: offset });
  }
  flush(): void {
    this.handle.flush();
  }
  truncate(size: number): void {
    this.handle.truncate(size);
  }
  close(): void {
    this.handle.close();
  }
}

export interface OpenSyncFile {
  handle: SyncAccessHandleLike;
  remove(): Promise<void>;
}

/** Open a private spike file. The caller must close the handle before remove(). */
export async function openOpfsSyncFile(name: string): Promise<OpenSyncFile> {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(name)) throw new RangeError('invalid OPFS file name');
  const storage = navigator.storage as unknown as {
    getDirectory?: () => Promise<DirectoryHandle>;
  };
  if (!storage.getDirectory) throw new Error('OPFS is unavailable');
  const root = await storage.getDirectory();
  const directory = await root.getDirectoryHandle('wasmnux-spike-c', { create: true });
  const file = await directory.getFileHandle(name, { create: true });
  if (typeof file.createSyncAccessHandle !== 'function') {
    throw new Error('createSyncAccessHandle is unavailable in this worker');
  }
  const handle = new OpfsSyncAccessHandle(await file.createSyncAccessHandle());
  let removed = false;
  return {
    handle,
    remove: async () => {
      if (removed) return;
      removed = true;
      await directory.removeEntry(name);
    },
  };
}
