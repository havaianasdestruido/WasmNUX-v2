import type { AsyncSuite, AsyncVariant, MetricSpec, Outcome } from '../src/types.ts';
import type { StorageCase, StorageSpikeConfig } from '../../host/src/storage/spike.ts';

export type RunStorageCase = (config: StorageSpikeConfig) => Promise<Outcome>;
export type StorageCapabilities = () => Promise<Record<string, string | number | boolean>>;

const throughput: MetricSpec = {
  name: 'MB/s',
  digits: 2,
  value: (best) => best.instructions / 1_000_000 / (best.ms / 1000),
};
const flushCost: MetricSpec = {
  name: 'ms/write+flush',
  digits: 3,
  lowerIsBetter: true,
  value: (best, stats) => best.ms / (stats?.['operations'] ?? 1),
};

/** Same deterministic I/O on raw sync handles and chunked-base + journaled COW. */
export function storageSuite(
  scale: number,
  runCase: RunStorageCase,
  capabilities?: StorageCapabilities,
  verifyRecovery?: () => Promise<Record<string, string | number | boolean>>,
): AsyncSuite {
  const run =
    (config: StorageSpikeConfig): (() => Promise<Outcome>) =>
    async () => {
      const outcome = await runCase(config);
      if (capabilities) outcome.meta = { ...outcome.meta, ...(await capabilities()) };
      return outcome;
    };
  const variant = (name: string, config: StorageSpikeConfig): AsyncVariant => ({
    name,
    comparable: true,
    run: run(config),
  });
  const variants = (storageCase: StorageCase) => {
    const config = (backend: 'raw' | 'overlay', chunkSize: number): StorageSpikeConfig => ({
      case: storageCase,
      backend,
      chunkSize,
      scale,
    });
    return [
      variant('raw-sync', config('raw', 4096)),
      variant('cow-4KiB', config('overlay', 4096)),
      variant('cow-16KiB', config('overlay', 16384)),
      variant('cow-64KiB', config('overlay', 65536)),
    ];
  };
  return {
    id: 'storage',
    title: 'Spike C: synchronous OPFS block I/O and chunked COW',
    spike: 'C',
    verify: async () => {
      const caps = await capabilities?.();
      if (caps && Number(caps['quotaBytes']) < 32 * 1024 * 1024) {
        throw new Error('OPFS quota is too small for the Spike C working set');
      }
      if (caps?.['bucketProbeError'] || caps?.['bucketCleanupError']) {
        throw new Error(
          `Storage Bucket probe failed: ${String(caps['bucketProbeError'] ?? caps['bucketCleanupError'])}`,
        );
      }
      if (caps?.['storageBuckets']) {
        if (caps['bucketSyncReadVerified'] !== true || caps['expiredBucketEvicted'] !== true) {
          throw new Error('Storage Bucket sync-read or expiration-eviction probe did not pass');
        }
      }
      // Real read-back and durable recovery checks before any timing is recorded.
      await runCase({ case: 'random-write', backend: 'overlay', chunkSize: 4096, scale: 0.01 });
      await verifyRecovery?.();
    },
    cases: [
      {
        name: 'random-read',
        description: '128 aligned 4 KiB reads at scale 1; full read-back verification is untimed.',
        variants: variants('random-read'),
        metric: throughput,
        showMeta: true,
      },
      {
        name: 'random-write',
        description: '128 aligned 4 KiB writes at scale 1; full read-back verification is untimed.',
        variants: variants('random-write'),
        metric: throughput,
        showMeta: true,
      },
      {
        name: 'sequential-read',
        description: '16 aligned 64 KiB reads (1 MiB) at scale 1; full verification is untimed.',
        variants: variants('sequential-read'),
        metric: throughput,
        showMeta: true,
      },
      {
        name: 'sequential-flush',
        description:
          '16 aligned 64 KiB writes (1 MiB) at scale 1, each followed by a real sync-handle flush.',
        variants: variants('sequential-flush'),
        metric: flushCost,
        showMeta: true,
      },
    ],
  };
}
