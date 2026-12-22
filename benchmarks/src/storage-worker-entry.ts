/**
 * Worker-side operations for the Spike C storage benchmark.
 *
 * `createSyncAccessHandle()` is only exposed inside workers in shipping
 * Chromium (measured: calling it on the window throws
 * "createSyncAccessHandle is not a function"), which is exactly the
 * environment ADR-0005 assumes for the block device - so the synchronous
 * measurements run here, in a module worker served next to the bench bundle,
 * and the suite on the page is a thin dispatcher.
 */

import { OpfsSyncFile, withOpfsFile } from '@wasmnux/host/storage/opfs.ts';

export interface SweepRequest {
  op: 'sweep';
  direction: 'write' | 'read';
  chunkBytes: number;
  totalBytes: number;
}

export interface RandomRequest {
  op: 'random';
  mode: 'read' | 'write';
  ops: number;
  fileBytes: number;
}

export interface FixtureRequest {
  op: 'fixtures';
  totalBytes: number;
  randomBytes: number;
}

export type WorkerRequest = SweepRequest | RandomRequest | FixtureRequest;

export interface WorkerOutcome {
  ms: number;
  meta: Record<string, number>;
}

/** Deterministic pseudo-random offsets so every sample touches the same set. */
export function randomOffsets(count: number, slots: number): Int32Array {
  const out = new Int32Array(count);
  let state = 0x9e3779b9;
  for (let i = 0; i < count; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    out[i] = (state >>> 8) % slots;
  }
  return out;
}

async function ensureFixture(name: string, bytes: number): Promise<void> {
  await withOpfsFile(name, true, (file) => {
    if (file.size === bytes) return;
    file.truncate(0);
    const block = new Uint8Array(1024 * 1024);
    for (let at = 0; at < bytes; at += block.length) {
      const n = Math.min(block.length, bytes - at);
      file.write(n === block.length ? block : block.subarray(0, n), at);
    }
    file.flush();
  });
}

export async function handleRequest(request: WorkerRequest): Promise<WorkerOutcome> {
  const t0 = performance.now();
  if (request.op === 'fixtures') {
    await ensureFixture('sweep-read.bin', request.totalBytes);
    await ensureFixture('random.bin', request.randomBytes);
    await ensureFixture('async-write.bin', request.totalBytes);
    await withOpfsFile('random-write.bin', true, (file) => {
      if (file.size !== request.randomBytes) file.truncate(request.randomBytes);
    });
    return { ms: performance.now() - t0, meta: {} };
  }
  if (request.op === 'sweep') {
    const buffer = new Uint8Array(Math.min(request.chunkBytes, request.totalBytes));
    if (request.direction === 'write') {
      await withOpfsFile('sweep-write.bin', true, (file) => {
        file.truncate(0);
        for (let at = 0; at < request.totalBytes; at += buffer.length) {
          const n = Math.min(buffer.length, request.totalBytes - at);
          file.write(n === buffer.length ? buffer : buffer.subarray(0, n), at);
        }
        file.flush();
      });
    } else {
      await withOpfsFile('sweep-read.bin', false, (file) => {
        for (let at = 0; at < request.totalBytes; at += buffer.length) {
          const n = Math.min(buffer.length, request.totalBytes - at);
          file.read(n === buffer.length ? buffer : buffer.subarray(0, n), at);
        }
      });
    }
    return {
      ms: performance.now() - t0,
      meta: { chunkBytes: request.chunkBytes, totalBytes: request.totalBytes },
    };
  }
  const slots = request.fileBytes / 4096;
  const offsets = randomOffsets(request.ops, slots);
  const buffer = new Uint8Array(4096);
  if (request.mode === 'read') {
    await withOpfsFile('random.bin', false, (file) => {
      for (let i = 0; i < request.ops; i++) file.read(buffer, offsets[i]! * 4096);
    });
  } else {
    await withOpfsFile('random-write.bin', true, (file) => {
      for (let i = 0; i < request.ops; i++) file.write(buffer, offsets[i]! * 4096);
      file.flush();
    });
  }
  return { ms: performance.now() - t0, meta: {} };
}

/** Round-trip check the suite runs before any timing. */
export async function verifyRoundTrip(): Promise<void> {
  await withOpfsFile('verify.bin', true, (file) => {
    const probe = new Uint8Array([1, 3, 3, 7]);
    file.write(probe, 0);
    file.flush();
    const back = new Uint8Array(4);
    if (file.read(back, 0) !== 4 || back.some((b, i) => b !== probe[i]))
      throw new Error('sync access handle round-trip failed');
    file.truncate(0);
  });
  // Existence check for the handle API itself (main thread cannot do this).
  const handle = await OpfsSyncFile.open('verify.bin', false);
  handle.close();
}

declare global {
  interface WorkerGlobalScope {
    onmessage: ((event: MessageEvent<WorkerRequest | { op: 'verify' }>) => void) | null;
  }
}

const scope = self as unknown as WorkerGlobalScope & { postMessage(message: unknown): void };
scope.onmessage = (event) => {
  const { id, ...request } = event.data as { id: number } & (WorkerRequest | { op: 'verify' });
  void (async () => {
    try {
      if (request.op === 'verify') {
        await verifyRoundTrip();
        scope.postMessage({ id, ok: true });
        return;
      }
      const outcome = await handleRequest(request);
      scope.postMessage({ id, ok: true, outcome });
    } catch (error) {
      const err = error as Error;
      scope.postMessage({
        id,
        ok: false,
        error: `${request.op}: ${err.name}: ${err.message}\n${err.stack ?? ''}`,
      });
    }
  })();
};
