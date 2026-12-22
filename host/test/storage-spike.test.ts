import { describe, expect, it } from 'vitest';
import { runNodeStorageCase } from '../src/storage/node-spike.ts';
import {
  measureStorageCase,
  storageLogCapacity,
  storageOperationCount,
  type StorageBackends,
  type StorageSpikeConfig,
} from '../src/storage/spike.ts';
import { MemorySyncHandle, SyncBlockDevice, type BlockDevice } from '../src/storage/sync.ts';

describe('Spike C synthetic storage workload', () => {
  it.each(['raw', 'overlay'] as const)('verifies %s reads, writes and flushes', async (backend) => {
    for (const storageCase of [
      'random-read',
      'random-write',
      'sequential-read',
      'sequential-flush',
    ] as const) {
      const outcome = await runNodeStorageCase({ case: storageCase, backend, chunkSize: 4096, scale: 0.01 });
      expect(outcome.meta?.['backend']).toBe('memory-mock');
      expect(outcome.meta?.['operations']).toBe(1);
      expect(outcome.stats?.['operationP95Ms']).toBeGreaterThanOrEqual(0);
      if (storageCase === 'random-read' || storageCase === 'sequential-read')
        expect(outcome.meta?.['verifiedReads']).toBe(1);
      else expect(outcome.meta?.['verifiedWrites']).toBe(1);
      if (storageCase === 'sequential-flush') expect(outcome.stats?.['flushes']).toBe(1);
    }
  });

  it('accounts for every chunk in a large sequential COW write', async () => {
    const outcome = await runNodeStorageCase({
      case: 'sequential-flush',
      backend: 'overlay',
      chunkSize: 4096,
      scale: 1,
    });
    expect(outcome.meta?.['operations']).toBe(16);
    expect(outcome.meta?.['ioBytes']).toBe(65536);
    expect(outcome.instructions).toBe(1024 * 1024);
    expect(outcome.stats?.['logBytesUsed']).toBe(16 * (16 * (4096 + 40) + 40));
  });

  it('bounds log allocation and rejects excessive scale', () => {
    const config: StorageSpikeConfig = {
      case: 'random-write',
      backend: 'overlay',
      chunkSize: 65536,
      scale: 16,
    };
    expect(storageOperationCount(config)).toBe(2048);
    expect(storageLogCapacity(config)).toBeLessThanOrEqual(256 * 1024 * 1024);
    expect(() => storageOperationCount({ ...config, scale: 17 })).toThrow(RangeError);
    expect(() => storageLogCapacity({ ...config, scale: 0 })).toThrow(RangeError);
    expect(() => new SyncBlockDevice(new MemorySyncHandle(511), 1)).toThrow(/backing file/);
  });

  it('rejects corrupt read-back and always closes the backend', async () => {
    let closed = false;
    const raw: BlockDevice = {
      sectors: 2048,
      sectorSize: 512,
      read: (_sector, count) => new Uint8Array(count * 512).fill(0xff),
      write: () => {},
      flush: () => {},
      close: () => {
        closed = true;
      },
    };
    const open = async (): Promise<StorageBackends> => ({
      evidence: 'memory-mock',
      raw,
      close: async () => raw.close(),
    });
    await expect(
      measureStorageCase({ case: 'random-write', backend: 'raw', chunkSize: 4096, scale: 0.01 }, open),
    ).rejects.toThrow(/write mismatch/);
    expect(closed).toBe(true);
  });
});
