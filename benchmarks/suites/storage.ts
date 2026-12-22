/**
 * Spike C: is OPFS fast and durable enough to be a block device?
 *
 * The ROADMAP asks for four things: a sync-access-handle block device
 * primitive, a chunk-size sweep, Storage Buckets durability, and eviction
 * behaviour. This suite measures them in a real browser (the factory returns
 * null in Node, where OPFS does not exist).
 *
 * The synchronous-handle measurements are dispatched to a module worker
 * (`/storage-worker.js`, bundled from `storage-worker-entry.ts`): shipping
 * Chromium only exposes `createSyncAccessHandle()` inside workers, which is
 * exactly the environment the block device will live in (ADR-0005). The
 * async `createWritable()` baseline and the durability probe run on the page,
 * where those APIs exist.
 *
 * KPI mapping (ROADMAP §4): sequential read ≥ 300 MB/s, sequential write with
 * flush ≥ 100 MB/s, 4 KiB random read ≥ 50k IOPS.
 */

import type { BenchCase, MetricSpec, Suite } from '../src/types.ts';

/** Bytes moved per timed sample of the sequential cases. */
const TOTAL_BYTES = 16 * 1024 * 1024;
/** Pre-populated file for the random-IO cases. */
const RANDOM_FILE_BYTES = 32 * 1024 * 1024;
/** Operations per timed sample of the random cases. */
const RANDOM_OPS = 4096;
const SWEEP_CHUNKS = [4096, 16_384, 65_536, 262_144, 1_048_576, 4_194_304];

const mbPerSec: MetricSpec = {
  name: 'MB/s',
  value: (best) => (best.ms > 0 ? TOTAL_BYTES / (1024 * 1024) / (best.ms / 1000) : 0),
  digits: 1,
};

const iops: MetricSpec = {
  name: 'IOPS',
  value: (best) => (best.ms > 0 ? RANDOM_OPS / (best.ms / 1000) : 0),
  digits: 0,
};

interface WorkerOutcome {
  ms: number;
  meta: Record<string, number>;
}

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<
  number,
  { resolve: (o: WorkerOutcome) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

function workerFor(): Worker {
  if (worker) return worker;
  worker = new Worker('/storage-worker.js', { type: 'module' });
  worker.onmessage = (event: MessageEvent) => {
    const { id, ok, outcome, error } = event.data as {
      id: number;
      ok: boolean;
      outcome?: WorkerOutcome;
      error?: string;
    };
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(outcome ?? { ms: 0, meta: {} });
    else entry.reject(new Error(error ?? 'storage worker failed'));
  };
  worker.onerror = (event) => {
    const error = new Error(`storage worker: ${event.message}`);
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };
  return worker;
}

/** Send one request to the storage worker and await its outcome. */
function workerRequest<T>(message: Record<string, unknown> & { op: string }): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`storage worker timeout on ${message.op}`));
    }, 120_000);
    pending.set(id, { resolve: resolve as (o: WorkerOutcome) => void, reject, timer });
    workerFor().postMessage({ ...message, id });
  });
}

function chunkLabel(size: number): string {
  return size >= 1024 * 1024 ? `${size / (1024 * 1024)} MiB` : `${size / 1024} KiB`;
}

export function storageSuite(): Suite | null {
  // OPFS does not exist in Node; the suite is browser-only by construction.
  if (!globalThis.navigator?.storage?.getDirectory) return null;

  const cases: BenchCase[] = [];

  for (const direction of ['write', 'read'] as const) {
    cases.push({
      name: `opfs-sync-${direction}`,
      description:
        direction === 'write'
          ? 'createSyncAccessHandle write loop + flush in a worker, chunk size swept (ADR-0005 primitive)'
          : 'createSyncAccessHandle sequential read of a pre-populated file in a worker, chunk size swept',
      variants: SWEEP_CHUNKS.map((size) => ({
        name: chunkLabel(size),
        run: async () => {
          const outcome = await workerRequest<WorkerOutcome>({
            op: 'sweep',
            direction,
            chunkBytes: size,
            totalBytes: TOTAL_BYTES,
          });
          return { ms: outcome.ms, instructions: 0, stats: {}, meta: outcome.meta };
        },
      })),
      metric: mbPerSec,
      showMeta: true,
    });
  }

  cases.push({
    name: 'opfs-sync-random4k',
    description: `${RANDOM_OPS} position-based 4 KiB operations on a ${RANDOM_FILE_BYTES / (1024 * 1024)} MiB file in a worker, same offset sequence every sample`,
    variants: [
      {
        name: 'random read',
        run: async () => {
          const outcome = await workerRequest<WorkerOutcome>({
            op: 'random',
            mode: 'read',
            ops: RANDOM_OPS,
            fileBytes: RANDOM_FILE_BYTES,
          });
          return { ms: outcome.ms, instructions: 0, stats: {}, meta: outcome.meta };
        },
      },
      {
        name: 'random write',
        run: async () => {
          const outcome = await workerRequest<WorkerOutcome>({
            op: 'random',
            mode: 'write',
            ops: RANDOM_OPS,
            fileBytes: RANDOM_FILE_BYTES,
          });
          return { ms: outcome.ms, instructions: 0, stats: {}, meta: outcome.meta };
        },
      },
    ],
    metric: iops,
    showMeta: true,
  });

  cases.push({
    name: 'async-writable-baseline',
    description:
      'the async whole-file path SnapshotStore uses today (on the page, where browser-checks runs it), for comparison with the sync-handle sweep',
    variants: [
      {
        name: 'write 1 MiB chunks',
        run: async () => {
          const buffer = new Uint8Array(1024 * 1024);
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle('wasmnux-spike-c-v1', { create: true });
          const handle = await dir.getFileHandle('async-write.bin', { create: true });
          const t0 = performance.now();
          const stream = await handle.createWritable();
          for (let at = 0; at < TOTAL_BYTES; at += buffer.length) await stream.write(buffer);
          await stream.close();
          return {
            ms: performance.now() - t0,
            instructions: 0,
            stats: {},
            meta: { totalBytes: TOTAL_BYTES },
          };
        },
      },
      {
        name: 'read whole file',
        run: async () => {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle('wasmnux-spike-c-v1', { create: true });
          const handle = await dir.getFileHandle('async-write.bin');
          const t0 = performance.now();
          const file = await handle.getFile();
          const bytes = await file.arrayBuffer();
          return {
            ms: performance.now() - t0,
            instructions: 0,
            stats: {},
            meta: { bytes: bytes.byteLength },
          };
        },
      },
    ],
    metric: mbPerSec,
    showMeta: true,
  });

  cases.push({
    name: 'durability-probe',
    description:
      'what this origin can promise: persist(), Storage Buckets, quota/usage. Eviction itself cannot be forced headless - see the spike report.',
    variants: [
      {
        name: 'storage.persist()',
        run: async () => {
          const t0 = performance.now();
          const granted = await navigator.storage.persist();
          const estimate = await navigator.storage.estimate();
          return {
            ms: performance.now() - t0,
            instructions: 0,
            stats: {},
            meta: {
              granted: granted ? 1 : 0,
              quotaMB: Math.round((estimate.quota ?? 0) / (1024 * 1024)),
              usageMB: Math.round((estimate.usage ?? 0) / (1024 * 1024)),
            },
          };
        },
      },
      {
        name: 'storageBuckets',
        run: async () => {
          const t0 = performance.now();
          const buckets = (navigator as Navigator & { storageBuckets?: Record<string, unknown> })
            .storageBuckets;
          // Probe the API surface instead of assuming it: builds differ on
          // which Storage Buckets methods are shipped.
          const methods = buckets
            ? ['persist', 'persisting', 'estimate', 'get', 'delete'].filter(
                (m) => typeof buckets[m] === 'function',
              )
            : [];
          let granted = 0;
          let persisted = 0;
          if (typeof buckets?.['persist'] === 'function')
            granted = (await (buckets['persist'] as () => Promise<boolean>)()) ? 1 : 0;
          if (typeof buckets?.['persisting'] === 'function')
            persisted = (await (buckets['persisting'] as () => Promise<boolean>)()) ? 1 : 0;
          return {
            ms: performance.now() - t0,
            instructions: 0,
            stats: {},
            meta: {
              available: buckets ? 1 : 0,
              methodCount: methods.length,
              granted,
              persisted,
            },
          };
        },
      },
    ],
    metric: {
      name: 'ms',
      lowerIsBetter: true,
      value: (best) => best.ms,
      digits: 3,
    },
    showMeta: true,
  });

  return {
    id: 'storage',
    title: 'Spike C: OPFS sync-access-handle block device',
    spike: 'C',
    cases,
    verify: async () => {
      // Round-trip the handle API in the worker (the only context that has
      // it), then create the fixtures the read and random cases assume.
      await workerRequest({ op: 'verify' });
      await workerRequest({
        op: 'fixtures',
        totalBytes: TOTAL_BYTES,
        randomBytes: RANDOM_FILE_BYTES,
      });
    },
  };
}
