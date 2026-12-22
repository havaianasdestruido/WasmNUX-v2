import { runOpfsStorageCase } from './opfs-spike.ts';
import { storageCapabilities, type StorageSpikeConfig } from './spike.ts';
import { verifyOpfsJournalRecovery } from './opfs-recovery.ts';

export type StorageWorkerRequest =
  { kind: 'case'; config: StorageSpikeConfig } | { kind: 'capabilities' } | { kind: 'verify-recovery' };

self.onmessage = async (event: MessageEvent<StorageWorkerRequest>) => {
  try {
    if (event.data.kind === 'capabilities') {
      self.postMessage({ ok: true, capabilities: await storageCapabilities() });
    } else if (event.data.kind === 'verify-recovery') {
      self.postMessage({ ok: true, capabilities: await verifyOpfsJournalRecovery() });
    } else {
      self.postMessage({ ok: true, outcome: await runOpfsStorageCase(event.data.config) });
    }
  } catch (error) {
    self.postMessage({ ok: false, error: String((error as Error).stack ?? error) });
  }
};
