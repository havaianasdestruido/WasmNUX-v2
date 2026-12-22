/**
 * Storage benchmark jobs — the actual OPFS I/O, written so it can run on
 * either side of a worker postMessage.
 *
 * `createSyncAccessHandle()` does not exist on the main thread, so every
 * timed job executes inside `storage-worker-entry.ts`; this module holds the
 * shared job types, the deterministic PRNG, and `runStorageJob` itself.
 * The suite (`suites/storage.ts`) only marshals jobs to the worker.
 */

import {
  openSyncBlockDevice,
  openRawSyncFile,
  removeDiskFile,
  DISK_DIR,
  type SyncBlockDevice,
} from '../../host/src/storage/sync-block.ts';

const MiB = 1024 * 1024;
const KiB = 1024;

/** Deterministic PRNG so every run reads the same "random" layout. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type StorageJob =
  | { kind: 'seq'; dir: 'write' | 'read'; totalBytes: number; chunk: number; name: string }
  | { kind: 'random'; dir: 'write' | 'read'; ops: number; imageMiB: number; name: string }
  | { kind: 'sweep'; chunkBytes: number; name: string }
  | { kind: 'fsync'; writes: number; flushEvery: number; name: string }
  | { kind: 'filecap'; name: string };

export interface StorageJobResult {
  ms: number;
  instructions: number;
  stats?: Record<string, number>;
  meta?: Record<string, string | number | boolean>;
}

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** One device session: open, run, close, delete the file. */
async function withDevice<T>(sectors: number, fileName: string, fn: (d: SyncBlockDevice) => T): Promise<T> {
  const d = await openSyncBlockDevice(fileName, sectors);
  try {
    return fn(d);
  } finally {
    d.close();
    // openSyncBlockDevice stores `<fileName>.img`; deleting the bare name
    // raised NotFoundError, which the catch in removeDiskFile hid — samples
    // then leaked 32 MiB each until the origin refused the next truncate.
    await removeDiskFile(`${fileName}.img`);
  }
}

async function seqJob(job: Extract<StorageJob, { kind: 'seq' }>): Promise<StorageJobResult> {
  const { dir, totalBytes, chunk, name } = job;
  const sectors = totalBytes / 512;
  const blocks = totalBytes / chunk;
  return withDevice(sectors, name, (d) => {
    const payload = new Uint8Array(chunk).fill(0xa5);
    if (dir === 'read' && !d.readSync(0, 1).every((b) => b === 0xa5)) {
      // One session per sample: pre-fill inside it, untimed (the file is
      // deleted when the session ends).
      for (let i = 0; i < blocks; i++) d.writeSync((i * chunk) / 512, payload);
      d.flush();
    }
    const t0 = performance.now();
    if (dir === 'write') {
      for (let i = 0; i < blocks; i++) d.writeSync((i * chunk) / 512, payload);
      d.flush();
    } else {
      for (let i = 0; i < blocks; i++) d.readSync((i * chunk) / 512, chunk / 512);
    }
    const ms = performance.now() - t0;
    return {
      ms,
      instructions: blocks,
      stats: { mbs: round(totalBytes / MiB / (ms / 1000)) },
    };
  });
}

async function randomJob(job: Extract<StorageJob, { kind: 'random' }>): Promise<StorageJobResult> {
  const { dir, ops, imageMiB, name } = job;
  const totalBytes = imageMiB * MiB;
  const sectors = totalBytes / 512;
  const rand = mulberry32(0xc0ffee);
  const offsets = Array.from({ length: ops }, () => Math.floor(rand() * (totalBytes / KiB)) * (KiB / 512));
  return withDevice(sectors, name, (d) => {
    const payload = new Uint8Array(KiB).fill(0x5a);
    if (dir === 'read' && !d.readSync(0, 1).every((b) => b === 0x5a)) {
      for (const off of offsets) d.writeSync(off, payload);
      d.flush();
    }
    const t0 = performance.now();
    if (dir === 'write') {
      for (const off of offsets) d.writeSync(off, payload);
      d.flush();
    } else {
      for (const off of offsets) d.readSync(off, KiB / 512);
    }
    const ms = performance.now() - t0;
    return {
      ms,
      instructions: ops,
      stats: { kops: round(ops / 1000 / (ms / 1000)) },
    };
  });
}

async function sweepJob(job: Extract<StorageJob, { kind: 'sweep' }>): Promise<StorageJobResult> {
  const imageBytes = 64 * MiB;
  const headBytes = 8 * MiB;
  const randomReads = 512;
  const rand = mulberry32(0xb007);
  const randomBlocks = Array.from({ length: randomReads }, () => Math.floor(rand() * (imageBytes / KiB)));
  const h = await openRawSyncFile(`${job.name}.img`);
  try {
    // Fill once per file; the job creates a fresh file each sample, so this
    // runs every sample (untimed — the timer starts below).
    if (h.getSize() < imageBytes) {
      h.truncate(imageBytes);
      const block = new Uint8Array(64 * KiB);
      for (let i = 0; i < imageBytes / block.length; i++) {
        block.fill(i & 0xff);
        h.write(block, { at: i * block.length });
      }
      h.flush();
    }
    const buf = new Uint8Array(job.chunkBytes);
    let bytesRead = 0;
    let calls = 0;
    const t0 = performance.now();
    for (let off = 0; off < headBytes; off += job.chunkBytes) {
      h.read(buf, { at: off });
      bytesRead += job.chunkBytes;
      calls++;
    }
    for (const kib of randomBlocks) {
      const chunkStart = Math.floor((kib * KiB) / job.chunkBytes) * job.chunkBytes;
      h.read(buf, { at: chunkStart });
      bytesRead += job.chunkBytes;
      calls++;
    }
    const ms = performance.now() - t0;
    const needed = headBytes + randomReads * KiB;
    return {
      ms,
      instructions: calls,
      stats: { amplification: round(bytesRead / needed), calls },
      meta: { chunkKiB: job.chunkBytes / KiB, bytesReadMiB: round(bytesRead / MiB) },
    };
  } finally {
    h.close();
    await removeDiskFile(`${job.name}.img`);
  }
}

async function fsyncJob(job: Extract<StorageJob, { kind: 'fsync' }>): Promise<StorageJobResult> {
  const sectors = (job.writes * KiB) / 512 + 16;
  const fileName = `${job.name}.img`;
  const d = await openSyncBlockDevice(fileName, sectors);
  try {
    const payload = new Uint8Array(KiB).fill(0x3c);
    let flushes = 0;
    const t0 = performance.now();
    for (let i = 0; i < job.writes; i++) {
      d.writeSync(i, payload);
      if (job.flushEvery > 0 && (i + 1) % job.flushEvery === 0) {
        d.flush();
        flushes++;
      }
    }
    const ms = performance.now() - t0;
    return {
      ms,
      instructions: job.writes,
      stats: { flushes, usPerWrite: round((ms * 1000) / job.writes) },
    };
  } finally {
    d.close();
    await removeDiskFile(fileName);
  }
}

/**
 * How far will OPFS actually let an *unpersisted* origin grow a file (and the
 * origin's files in total)? `storage.estimate()` reports the potential quota;
 * enforcement has been observed to bite far below it, which is exactly the
 * eviction/pressure behaviour ADR-0005 needs a number for.
 */
async function filecapJob(job: Extract<StorageJob, { kind: 'filecap' }>): Promise<StorageJobResult> {
  const t0 = performance.now();
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(DISK_DIR, { create: true });

  const tryTruncate = async (fileName: string, mb: number): Promise<boolean> => {
    const file = await dir.getFileHandle(fileName, { create: true });
    const h = await file.createSyncAccessHandle();
    try {
      h.truncate(mb * 1024 * 1024);
      return true;
    } catch {
      return false;
    } finally {
      h.close();
      await removeDiskFile(fileName);
    }
  };

  // Largest single fresh file.
  let maxFileMB = 0;
  for (const mb of [64, 128, 192, 224, 256, 384, 512, 1024, 2048]) {
    if (await tryTruncate(`${job.name}-f${mb}`, mb)) maxFileMB = mb;
    else break;
  }
  // Largest total across two live files (per-file vs per-origin).
  let maxTotalMB = 0;
  const keep: Array<{ h: FileSystemSyncAccessHandle; name: string }> = [];
  try {
    for (const mb of [64, 128, 192, 224, 256, 384, 512]) {
      const name = `${job.name}-t${mb}`;
      const file = await dir.getFileHandle(name, { create: true });
      const h = await file.createSyncAccessHandle();
      try {
        h.truncate(mb * 1024 * 1024);
        keep.push({ h, name });
        // second file of the same size must also fit
        const name2 = `${job.name}-t${mb}-b`;
        const file2 = await dir.getFileHandle(name2, { create: true });
        const h2 = await file2.createSyncAccessHandle();
        try {
          h2.truncate(mb * 1024 * 1024);
          maxTotalMB = mb * 2;
          h2.close();
          await removeDiskFile(name2);
        } catch {
          h2.close();
          await removeDiskFile(name2);
          break;
        }
      } catch {
        h.close();
        await removeDiskFile(name);
        break;
      }
    }
  } finally {
    for (const k of keep) {
      k.h.close();
      await removeDiskFile(k.name);
    }
  }
  const ms = performance.now() - t0;
  return {
    ms,
    instructions: 1,
    stats: { maxFileMB, maxTotalMB },
    meta: { maxFileMB, maxTotalMB },
  };
}

export async function runStorageJob(job: StorageJob): Promise<StorageJobResult> {
  switch (job.kind) {
    case 'seq':
      return seqJob(job);
    case 'random':
      return randomJob(job);
    case 'sweep':
      return sweepJob(job);
    case 'fsync':
      return fsyncJob(job);
    case 'filecap':
      return filecapJob(job);
  }
}
