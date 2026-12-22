/** Worker entry: executes storage benchmark jobs off the main thread. */
import { runStorageJob, type StorageJob } from './storage-jobs.ts';

self.onmessage = async (event: MessageEvent<StorageJob>) => {
  try {
    const result = await runStorageJob(event.data);
    self.postMessage(result);
  } catch (error) {
    self.postMessage({ error: `${event.data.kind}: ${String(error)}` });
  }
};
