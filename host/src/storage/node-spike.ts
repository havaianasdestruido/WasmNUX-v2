import { JournaledCowDevice } from './journal.ts';
import {
  measureStorageCase,
  STORAGE_BASE_FILL,
  STORAGE_SECTORS,
  STORAGE_SECTOR_SIZE,
  storageLogCapacity,
  type StorageSpikeConfig,
} from './spike.ts';
import { MemorySyncHandle, SyncBlockDevice } from './sync.ts';

/** Deterministic reference/fault-injection backend, not an OPFS measurement. */
export async function runNodeStorageCase(config: StorageSpikeConfig) {
  return measureStorageCase(config, async () => {
    const rawHandle = new MemorySyncHandle(STORAGE_SECTORS * STORAGE_SECTOR_SIZE);
    const raw = new SyncBlockDevice(rawHandle, STORAGE_SECTORS, STORAGE_SECTOR_SIZE);
    raw.write(0, new Uint8Array(STORAGE_SECTORS * STORAGE_SECTOR_SIZE).fill(STORAGE_BASE_FILL));
    raw.flush();
    if (config.backend === 'raw') {
      return {
        evidence: 'memory-mock' as const,
        raw,
        close: async () => raw.close(),
      };
    }
    const logHandle = new MemorySyncHandle();
    const overlay = JournaledCowDevice.create(logHandle, raw, config.chunkSize, storageLogCapacity(config));
    return {
      evidence: 'memory-mock' as const,
      overlay,
      close: async () => {
        raw.close();
        logHandle.close();
      },
    };
  });
}
