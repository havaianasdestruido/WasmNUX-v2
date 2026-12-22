interface SyncHandle {
  getSize(): number;
  read(buffer: Uint8Array, options: { at: number }): number;
  write(buffer: Uint8Array, options: { at: number }): number;
  flush(): void;
  truncate(size: number): void;
  close(): void;
}
interface BucketFile {
  createSyncAccessHandle(): Promise<SyncHandle>;
}
interface BucketDirectory {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<BucketFile>;
}
interface Bucket {
  persisted(): Promise<boolean>;
  estimate(): Promise<{ usage?: number; quota?: number }>;
  getDirectory(): Promise<BucketDirectory>;
  setExpires(expires: number): Promise<void>;
}
interface BucketManager {
  open(name: string, options: { persisted: boolean; quota: number }): Promise<Bucket>;
  delete(name: string): Promise<void>;
  keys(): Promise<string[]>;
}

async function writeAll(handle: SyncHandle, bytes: Uint8Array): Promise<void> {
  let done = 0;
  while (done < bytes.length) {
    const count = handle.write(bytes.subarray(done), { at: done });
    if (count <= 0) throw new Error('short bucket-probe write');
    done += count;
  }
}

async function readAll(handle: SyncHandle, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const count = handle.read(bytes.subarray(done), { at: done });
    if (count <= 0) throw new Error('short bucket-probe read');
    done += count;
  }
  return bytes;
}

/** Probe real bucket persistence and expiration eviction without filling the host disk. */
export async function probeStorageBucket(): Promise<Record<string, string | number | boolean>> {
  const manager = (navigator as unknown as { storageBuckets?: BucketManager }).storageBuckets;
  const result: Record<string, string | number | boolean> = {
    storageBuckets: typeof manager?.open === 'function',
    bucketPersistenceRequested: true,
    evictionUnderPressureTested: false,
  };
  if (!manager || typeof manager.open !== 'function') return result;
  const name = `wnx-spike-c-${crypto.randomUUID()}`;
  const options = { persisted: true, quota: 32 * 1024 * 1024 };
  try {
    let bucket = await manager.open(name, options);
    const root = await bucket.getDirectory();
    const file = await root.getFileHandle('sync-probe', { create: true });
    let handle = await file.createSyncAccessHandle();
    try {
      handle.truncate(4096);
      await writeAll(handle, new Uint8Array(4096).fill(0x5a));
      handle.flush();
    } finally {
      handle.close();
    }
    handle = await file.createSyncAccessHandle();
    try {
      const bytes = await readAll(handle, 4096);
      if (!bytes.every((byte) => byte === 0x5a)) throw new Error('bucket sync read mismatch');
    } finally {
      handle.close();
    }
    const [persisted, estimate] = await Promise.all([bucket.persisted(), bucket.estimate()]);
    Object.assign(result, {
      bucketPersisted: persisted,
      bucketQuotaBytes: estimate.quota ?? 0,
      bucketUsageBytes: estimate.usage ?? 0,
      bucketSyncReadVerified: true,
    });

    // The Storage Buckets explainer guarantees lazy deletion on open after
    // expiry. This tests eviction mechanics without risky host-wide pressure.
    await bucket.setExpires(Date.now() + 25);
    await new Promise((resolve) => setTimeout(resolve, 40));
    bucket = await manager.open(name, options);
    const reopenedRoot = await bucket.getDirectory();
    let evicted = false;
    try {
      await reopenedRoot.getFileHandle('sync-probe');
    } catch (error) {
      if ((error as { name?: string }).name === 'NotFoundError') evicted = true;
      else throw error;
    }
    if (!evicted) throw new Error('expired bucket retained its old OPFS file');
    result['expiredBucketEvicted'] = true;
  } catch (error) {
    result['bucketProbeError'] = String((error as Error).stack ?? error);
  }
  try {
    await manager.delete(name);
    result['bucketDeleteVerified'] = !(await manager.keys()).includes(name);
  } catch (error) {
    result['bucketCleanupError'] = String((error as Error).stack ?? error);
  }
  return result;
}
