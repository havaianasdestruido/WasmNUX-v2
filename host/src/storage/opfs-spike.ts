import { JournaledCowDevice } from './journal.ts';
import { openOpfsSyncFile, type OpenSyncFile } from './opfs-sync.ts';
import {
  measureStorageCase,
  STORAGE_BASE_FILL,
  STORAGE_SECTORS,
  STORAGE_SECTOR_SIZE,
  storageLogCapacity,
  type StorageSpikeConfig,
} from './spike.ts';
import { SyncBlockDevice } from './sync.ts';

/** Real worker-only OPFS sync access handles; unique files are removed after every sample. */
export async function runOpfsStorageCase(config: StorageSpikeConfig) {
  return measureStorageCase(config, async () => {
    const id = crypto.randomUUID();
    let rawFile: OpenSyncFile | undefined;
    let logFile: OpenSyncFile | undefined;
    let raw: SyncBlockDevice | undefined;
    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      const closes = await Promise.allSettled([
        (async () => {
          if (raw) raw.close();
          else rawFile?.handle.close();
        })(),
        (async () => logFile?.handle.close())(),
      ]);
      const removals = await Promise.allSettled(
        [rawFile?.remove(), logFile?.remove()].filter(Boolean) as Promise<void>[],
      );
      const failure = [...closes, ...removals].find((result) => result.status === 'rejected') as
        PromiseRejectedResult | undefined;
      if (failure) throw failure.reason;
    };
    try {
      rawFile = await openOpfsSyncFile(`raw-${id}`);
      rawFile.handle.truncate(STORAGE_SECTORS * STORAGE_SECTOR_SIZE);
      raw = new SyncBlockDevice(rawFile.handle, STORAGE_SECTORS, STORAGE_SECTOR_SIZE);
      raw.write(0, new Uint8Array(STORAGE_SECTORS * STORAGE_SECTOR_SIZE).fill(STORAGE_BASE_FILL));
      raw.flush();
      if (config.backend === 'raw') {
        return { evidence: 'opfs-sync' as const, raw, close: cleanup };
      }
      logFile = await openOpfsSyncFile(`log-${id}`);
      const overlay = JournaledCowDevice.create(
        logFile.handle,
        raw,
        config.chunkSize,
        storageLogCapacity(config),
      );
      return { evidence: 'opfs-sync' as const, overlay, close: cleanup };
    } catch (error) {
      await cleanup().catch(() => {});
      throw error;
    }
  });
}
