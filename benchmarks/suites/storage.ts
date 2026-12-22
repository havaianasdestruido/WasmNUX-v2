/**
 * Spike C suite: is OPFS fast and durable enough to be a block device?
 *
 * ADR-0005 asks four questions before it can be Accepted, and each maps to a
 * case here (Chromium only — OPFS sync access handles do not exist in Node, so
 * `storageSuite()` is registered with a null factory there and the suite runs
 * via `npm run bench:browser -- --suite storage`):
 *
 *  1. `createSyncAccessHandle()` throughput/latency for 4 KiB random and
 *     sequential I/O → `sync-io-seq`, `sync-io-random4k`.
 *  2. Optimal chunk size for a Debian boot read pattern → `chunk-sweep`:
 *     a cold 64 MiB image read as an 8 MiB sequential head plus 512 random
 *     4 KiB reads, served in chunks of 4 KiB … 4 MiB. Small chunks pay
 *     per-call overhead; large chunks pay read amplification; the winner is
 *     the fastest total.
 *  3. Storage Buckets durability and eviction → `durability-probe` (recorded,
 *     not timed): bucket API presence, `persist()`/`persisted()`, and
 *     `storage.estimate()` quota/usage. Actual eviction under pressure is not
 *     scriptable from a page and stays an explicit gap in the spike report.
 *  4. Cost of `flush()`/`close()` per fsync → `fsync-cost`: the same 4 KiB
 *     writes under three flush policies (every write, every 16, close only).
 *
 * The timed jobs run inside `/bench-storage-worker.js` (bundled by
 * `browser.ts` from `storage-worker-entry.ts`): `createSyncAccessHandle` is
 * worker-only, and the worker's own `performance.now()` keeps spawn cost out
 * of every sample.
 */

import type { BenchCase, Outcome, Suite, Variant } from '../src/types.ts';
import type { StorageJob, StorageJobResult } from '../src/storage-jobs.ts';

const MiB = 1024 * 1024;
const KiB = 1024;

let seq = 0;
function jobName(): string {
  return `bench-${Date.now().toString(36)}-${seq++}`;
}

/** Marshal one job to the storage worker and back. */
function runJob(job: StorageJob): Promise<Outcome> {
  return new Promise<Outcome>((resolve, reject) => {
    const worker = new Worker('/bench-storage-worker.js', { type: 'module' });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error(`storage job timeout (${job.kind})`));
    }, 120_000);
    worker.onmessage = (event: MessageEvent<StorageJobResult & { error?: string }>) => {
      clearTimeout(timer);
      worker.terminate();
      const r = event.data;
      if (r.error) reject(new Error(`[${job.kind}] ${r.error}`));
      else
        resolve({
          ms: r.ms,
          instructions: r.instructions,
          stats: r.stats,
          meta: r.meta,
        });
    };
    worker.onerror = (event) => {
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(event.message || 'storage worker failed'));
    };
    worker.postMessage(job);
  });
}

// -- case 1: sequential throughput ------------------------------------------

function syncIoSeqCase(totalBytes = 32 * MiB, chunk = 64 * KiB): BenchCase {
  const one = (dir: 'write' | 'read'): Promise<Outcome> =>
    runJob({ kind: 'seq', dir, totalBytes, chunk, name: jobName() });
  return {
    name: 'sync-io-seq',
    description: `Sequential ${chunk / KiB} KiB read/write over ${totalBytes / MiB} MiB through one access handle (MB/s)`,
    showMeta: true,
    metric: {
      name: 'MB/s',
      value: (_b, stats) => (stats?.['mbs'] as number) ?? 0,
      digits: 1,
      lowerIsBetter: false,
    },
    variants: [
      { name: 'write', run: () => one('write') },
      { name: 'read', run: () => one('read') },
    ],
  };
}

// -- case 2: 4 KiB random I/O ------------------------------------------------

function syncIoRandomCase(ops = 4096, imageMiB = 16): BenchCase {
  const one = (dir: 'write' | 'read'): Promise<Outcome> =>
    runJob({ kind: 'random', dir, ops, imageMiB, name: jobName() });
  return {
    name: 'sync-io-random4k',
    description: `${ops} random 4 KiB read/write over a ${imageMiB} MiB image (kIOPS)`,
    showMeta: true,
    metric: {
      name: 'kIOPS',
      value: (_b, stats) => (stats?.['kops'] as number) ?? 0,
      digits: 1,
      lowerIsBetter: false,
    },
    variants: [
      { name: 'write', run: () => one('write') },
      { name: 'read', run: () => one('read') },
    ],
  };
}

// -- case 3: chunk-size sweep on a boot-like read pattern --------------------

function chunkSweepCase(): BenchCase {
  const sizes = [4, 16, 64, 256, 1024, 4096]; // KiB
  return {
    name: 'chunk-sweep',
    description:
      'Cold boot read pattern (8 MiB sequential head + 512 random 4 KiB reads over 64 MiB) served in chunks of 4 KiB … 4 MiB (lower total ms wins; meta shows read amplification)',
    showMeta: true,
    metric: {
      name: 'pattern ms',
      value: (best) => best.ms,
      digits: 1,
      lowerIsBetter: true,
    },
    variants: sizes.map((kib) => ({
      name: `${kib} KiB chunks`,
      run: () => runJob({ kind: 'sweep', chunkBytes: kib * KiB, name: jobName() }),
    })),
  };
}

// -- case 4: fsync / flush policies -----------------------------------------

function fsyncCostCase(writes = 200): BenchCase {
  const run = (flushEvery: number): Promise<Outcome> =>
    runJob({ kind: 'fsync', writes, flushEvery, name: jobName() });
  return {
    name: 'fsync-cost',
    description: `${writes} × 4 KiB writes under three flush policies — what a guest fsync costs (lower total ms; meta counts flushes)`,
    showMeta: true,
    metric: { name: 'total ms', value: (best) => best.ms, digits: 1, lowerIsBetter: true },
    variants: [
      { name: 'flush every write', run: () => run(1) },
      { name: 'flush every 16', run: () => run(16) },
      { name: 'close only (batched)', run: () => run(0) },
    ],
  };
}

// -- case 5: durability / eviction probe ------------------------------------

function durabilityProbeCase(): BenchCase {
  return {
    name: 'durability-probe',
    description:
      'Storage Buckets presence, persist()/persisted(), and storage.estimate() quota (recorded, not timed; real eviction is not scriptable from a page)',
    showMeta: true,
    metric: { name: 'probe ms', value: (best) => best.ms, digits: 2, lowerIsBetter: true },
    variants: [
      {
        name: 'probe',
        run: async (): Promise<Outcome> => {
          const t0 = performance.now();
          const meta: Record<string, string | number | boolean> = {};
          meta['bucketsApi'] = 'storageBuckets' in navigator;
          if ('storageBuckets' in navigator) {
            try {
              // Chromium 158 shape: buckets.open(name, opts) -> bucket with
              // its own persist()/persisted()/estimate()/getDirectory().
              const buckets = (
                navigator as unknown as {
                  storageBuckets: {
                    open(
                      n: string,
                      o?: { persisted?: boolean },
                    ): Promise<{
                      persist(): Promise<boolean>;
                      persisted(): Promise<boolean>;
                      estimate(): Promise<StorageEstimate>;
                      getDirectory(): Promise<FileSystemDirectoryHandle>;
                    }>;
                  };
                }
              ).storageBuckets;
              const b = await buckets.open('wasmnux-probe');
              meta['bucketOpen'] = true;
              meta['bucketPersist'] = await b.persist();
              meta['bucketPersisted'] = await b.persisted();
              const be = await b.estimate();
              meta['bucketQuotaMB'] = Math.round((be.quota ?? 0) / MiB);
              await b.getDirectory();
              meta['bucketDir'] = true;
            } catch (error) {
              meta['bucketsError'] = String(error).slice(0, 80);
            }
          }
          try {
            meta['persistRequested'] = await navigator.storage.persist();
          } catch {
            meta['persistRequested'] = false;
          }
          try {
            meta['persisted'] = await navigator.storage.persisted();
          } catch {
            /* older browsers */
          }
          try {
            const est = await navigator.storage.estimate();
            meta['quotaMB'] = Math.round((est.quota ?? 0) / MiB);
            meta['usageMB'] = Math.round((est.usage ?? 0) / MiB);
          } catch {
            /* no estimate */
          }
          return { ms: performance.now() - t0, instructions: 1, meta };
        },
      },
    ],
  };
}

// -- case 6: enforced storage cap (unpersisted origin) ----------------------

function fileCapCase(): BenchCase {
  return {
    name: 'file-cap',
    description:
      'Largest single file and largest two-file total OPFS will accept on an unpersisted origin (MiB) — estimate() reports the potential quota, this records what is actually enforced',
    showMeta: true,
    metric: {
      name: 'max total MiB',
      value: (_b, stats) => (stats?.['maxTotalMB'] as number) ?? 0,
      digits: 0,
      lowerIsBetter: false,
    },
    variants: [
      {
        name: 'enforced cap',
        run: () => runJob({ kind: 'filecap', name: jobName() }),
      },
    ],
  };
}

// -- suite -------------------------------------------------------------------

/** True only where OPFS sync access handles exist (a worker-capable browser). */
export function storageAvailable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage !== 'undefined' &&
    typeof navigator.storage.getDirectory === 'function'
  );
}

export function storageSuite(): Suite {
  return {
    id: 'storage',
    title: 'Spike C: OPFS sync block device, chunk sweep, durability',
    spike: 'C',
    cases: [
      syncIoSeqCase(),
      syncIoRandomCase(),
      chunkSweepCase(),
      fsyncCostCase(),
      durabilityProbeCase(),
      fileCapCase(),
    ],
  };
}
