import type { Outcome } from '../../../benchmarks/src/types.ts';
import type { StorageSpikeConfig } from './spike.ts';
import type { StorageWorkerRequest } from './worker.ts';

interface StorageWorkerResponse {
  ok: boolean;
  outcome?: Outcome;
  capabilities?: Record<string, string | number | boolean>;
  error?: string;
}

/** RPC only for setup/teardown and capabilities; all timed I/O stays inside the worker. */
async function callStorageWorker<T>(request: StorageWorkerRequest, workerUrl: URL): Promise<T> {
  const worker = new Worker(workerUrl, { type: 'module' });
  try {
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('storage spike worker timeout')), 120_000);
      worker.onmessage = (event: MessageEvent<StorageWorkerResponse>) => {
        clearTimeout(timer);
        if (!event.data.ok) reject(new Error(event.data.error ?? 'storage worker failed'));
        else resolve(event.data as T);
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event.message));
      };
      worker.postMessage(request);
    });
  } finally {
    worker.terminate();
  }
}

export async function runBrowserStorageCase(config: StorageSpikeConfig, workerUrl: URL): Promise<Outcome> {
  const response = await callStorageWorker<StorageWorkerResponse>({ kind: 'case', config }, workerUrl);
  if (!response.outcome) throw new Error('storage worker returned no outcome');
  return response.outcome;
}

export async function runBrowserStorageCapabilities(
  workerUrl: URL,
): Promise<Record<string, string | number | boolean>> {
  const response = await callStorageWorker<StorageWorkerResponse>({ kind: 'capabilities' }, workerUrl);
  if (!response.capabilities) throw new Error('storage worker returned no capabilities');
  return response.capabilities;
}

export async function runBrowserStorageRecovery(
  workerUrl: URL,
): Promise<Record<string, string | number | boolean>> {
  const response = await callStorageWorker<StorageWorkerResponse>({ kind: 'verify-recovery' }, workerUrl);
  if (!response.capabilities) throw new Error('storage worker returned no recovery result');
  return response.capabilities;
}
