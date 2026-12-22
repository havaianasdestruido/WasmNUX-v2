import { JOURNAL_RECORD_BYTES, JournaledCowDevice } from './journal.ts';
import { probeStorageBucket } from './storage-buckets.ts';
import type { BlockDevice } from './sync.ts';
import type { Outcome } from '../../../benchmarks/src/types.ts';

export type StorageCase = 'random-write' | 'random-read' | 'sequential-read' | 'sequential-flush';
export interface StorageSpikeConfig {
  case: StorageCase;
  chunkSize: number;
  scale: number;
  backend: 'overlay' | 'raw';
}

export interface StorageBackends {
  evidence: 'opfs-sync' | 'memory-mock';
  raw?: BlockDevice;
  overlay?: JournaledCowDevice;
  close(): Promise<void>;
}

export type OpenStorageBackends = (config: StorageSpikeConfig) => Promise<StorageBackends>;

export const STORAGE_SECTORS = 2048;
export const STORAGE_SECTOR_SIZE = 512;
export const STORAGE_BASE_FILL = 0x5a;
export const RANDOM_IO_BYTES = 4096;
export const SEQUENTIAL_IO_BYTES = 65536;
const MIN_LOG_CAPACITY = 16 * 1024 * 1024;
const MAX_LOG_CAPACITY = 256 * 1024 * 1024;

export function storageIoBytes(storageCase: StorageCase): number {
  return storageCase.startsWith('sequential') ? SEQUENTIAL_IO_BYTES : RANDOM_IO_BYTES;
}

export function storageOperationCount(config: Pick<StorageSpikeConfig, 'case' | 'scale'>): number {
  if (!Number.isFinite(config.scale) || config.scale <= 0 || config.scale > 16) {
    throw new RangeError('storage scale must be in (0, 16]');
  }
  const baseline = config.case.startsWith('sequential') ? 16 : 128;
  return Math.max(1, Math.round(baseline * config.scale));
}

/** Upper bound for this deterministic workload, including any read-setup write. */
export function storageLogCapacity(config: StorageSpikeConfig): number {
  const operations = storageOperationCount(config);
  const deviceBytes = STORAGE_SECTORS * STORAGE_SECTOR_SIZE;
  const ioBytes = storageIoBytes(config.case);
  let required: number;
  if (config.case === 'random-read' || config.case === 'sequential-read') {
    const chunks = deviceBytes / config.chunkSize;
    required = deviceBytes + chunks * JOURNAL_RECORD_BYTES + JOURNAL_RECORD_BYTES;
  } else {
    // All I/O sizes and chunk sizes are powers of two and all requests aligned.
    const chunksPerIo = Math.max(1, ioBytes / config.chunkSize);
    required = operations * (chunksPerIo * (config.chunkSize + JOURNAL_RECORD_BYTES) + JOURNAL_RECORD_BYTES);
  }
  const capacity = Math.max(MIN_LOG_CAPACITY, Math.ceil((required + 4096) / 4096) * 4096);
  if (!Number.isSafeInteger(capacity) || capacity > MAX_LOG_CAPACITY) {
    throw new RangeError('storage workload exceeds the spike log capacity');
  }
  return capacity;
}

function percentile95(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

/** Run one fresh backend per sample; setup and verification are outside the timed region. */
export async function measureStorageCase(
  config: StorageSpikeConfig,
  open: OpenStorageBackends,
): Promise<Outcome> {
  const operations = storageOperationCount(config);
  const ioBytes = storageIoBytes(config.case);
  const ioSectors = ioBytes / STORAGE_SECTOR_SIZE;
  const backends = await open(config);
  try {
    const device = config.backend === 'raw' ? backends.raw : backends.overlay;
    if (!device) throw new Error(`requested ${config.backend} backend was not opened`);
    if (config.case === 'random-read' || config.case === 'sequential-read') {
      const initial = new Uint8Array(STORAGE_SECTORS * STORAGE_SECTOR_SIZE);
      for (let i = 0; i < initial.length; i++) initial[i] = i & 0xff;
      device.write(0, initial);
      device.flush();
    }
    const data = new Uint8Array(ioBytes);
    const expectedWrites = new Map<number, number>();
    const reads: Array<{ sector: number; bytes: Uint8Array }> = [];
    const operationLatencies: number[] = [];
    const flushLatencies: number[] = [];
    let random = 0x51f15eed;
    const nextRandomSector = (): number => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      const randomSectors = RANDOM_IO_BYTES / STORAGE_SECTOR_SIZE;
      const sector = random % (STORAGE_SECTORS - randomSectors);
      return sector - (sector % randomSectors);
    };
    const started = performance.now();
    let flushes = 0;
    let finalFlushMs = 0;
    for (let i = 0; i < operations; i++) {
      const operationStarted = performance.now();
      if (config.case === 'random-read' || config.case === 'sequential-read') {
        const sector =
          config.case === 'sequential-read' ? (i * ioSectors) % STORAGE_SECTORS : nextRandomSector();
        reads.push({ sector, bytes: device.read(sector, ioSectors) });
        operationLatencies.push(performance.now() - operationStarted);
      } else {
        const sector =
          config.case === 'sequential-flush' ? (i * ioSectors) % STORAGE_SECTORS : nextRandomSector();
        data.fill(i & 0xff);
        device.write(sector, data);
        expectedWrites.set(sector, i & 0xff);
        if (config.case === 'sequential-flush') {
          const flushStarted = performance.now();
          device.flush();
          flushLatencies.push(performance.now() - flushStarted);
          flushes++;
        }
        operationLatencies.push(performance.now() - operationStarted);
      }
    }
    if (config.case !== 'sequential-flush') {
      const flushStarted = performance.now();
      device.flush();
      finalFlushMs = performance.now() - flushStarted;
      flushes++;
    }
    const ms = performance.now() - started;

    // Check every byte after stopping the clock. A fast but corrupt backend is
    // not a valid sample and must not reach the report.
    for (const { sector, bytes } of reads) {
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== ((sector * STORAGE_SECTOR_SIZE + i) & 0xff)) {
          throw new Error(`storage read mismatch at sector ${sector}, byte ${i}`);
        }
      }
    }
    for (const [sector, value] of expectedWrites) {
      const bytes = device.read(sector, ioSectors);
      for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== value) throw new Error(`storage write mismatch at sector ${sector}, byte ${i}`);
      }
    }

    return {
      ms,
      instructions: operations * ioBytes,
      stats: {
        operations,
        flushes,
        logBytesUsed: backends.overlay?.logBytesUsed ?? 0,
        operationP95Ms: percentile95(operationLatencies),
        flushP95Ms: percentile95(flushLatencies),
      },
      meta: {
        case: config.case,
        backend: backends.evidence,
        device: config.backend,
        chunkSize: config.chunkSize,
        operations,
        ioBytes,
        baseFill: STORAGE_BASE_FILL,
        logCapacity: backends.overlay?.logCapacity ?? 0,
        finalFlushMs,
        verifiedReads: reads.length,
        verifiedWrites: expectedWrites.size,
        synthetic: true,
      },
    };
  } finally {
    await backends.close();
  }
}

export async function storageCapabilities(): Promise<Record<string, string | number | boolean>> {
  const storage = navigator.storage;
  const estimate = await storage.estimate();
  let persisted = false;
  let persistRequested = false;
  try {
    persisted = await storage.persisted();
    persistRequested = await storage.persist();
  } catch {
    // Capability denial is a result, not a reason to lose the timing samples.
  }
  return {
    quotaBytes: estimate.quota ?? 0,
    usageBytes: estimate.usage ?? 0,
    persistedBefore: persisted,
    persistGranted: persistRequested,
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    ...(await probeStorageBucket()),
  };
}
