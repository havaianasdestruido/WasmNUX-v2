import { openOpfsBlockDevice } from '../src/storage/block.ts';
import { openOpfsSnapshot, SnapshotStore } from '../src/storage/snapshot.ts';
import { openSyncBlockDevice } from '../src/storage/sync-block.ts';
self.onmessage = async (event: MessageEvent<{ name: string; mode: string; value?: number }>) => {
  try {
    const { name, mode, value = 7 } = event.data;
    // Sync access handles are worker-only: every mode below opens the device
    // here, on the worker thread, which is the point of the primitive.
    if (mode === 'sync-write') {
      const disk = await openSyncBlockDevice(name, 16);
      const pattern = new Uint8Array(512).fill(value);
      disk.writeSync(value % 16, pattern);
      disk.flush();
      disk.close();
      self.postMessage({ ok: true });
      return;
    }
    if (mode === 'sync-verify') {
      // Write + concurrent-open rejection + close + reopen + read-back, all
      // on the worker thread where the API exists.
      const d1 = await openSyncBlockDevice(name, 16);
      d1.writeSync(15, new Uint8Array(512).fill(9));
      d1.flush();
      let busyRejected = false;
      try {
        await openSyncBlockDevice(name, 16);
      } catch (error) {
        busyRejected = error instanceof DOMException && error.name === 'NoModificationAllowedError';
      }
      d1.close();
      const d2 = await openSyncBlockDevice(name, 16);
      const sector15 = d2.readSync(15, 1)[0];
      const sector5 = d2.readSync(5, 1)[0];
      d2.close();
      self.postMessage({ busyRejected, sector15, sector5 });
      return;
    }
    if (mode === 'sync-read') {
      const disk = await openSyncBlockDevice(name, 16);
      const sector = value % 16;
      const data = disk.readSync(sector, 1);
      disk.close();
      self.postMessage({ bytes: Array.from(data.slice(0, 4)) });
      return;
    }
    if (mode === 'disk-write') {
      const disk = await openOpfsBlockDevice(name, 8);
      await disk.write(value, new Uint8Array(512).fill(value + 1));
      self.postMessage({ bytes: Array.from((await disk.read(value, 1)).slice(0, 1)) });
      return;
    }
    const store = await openOpfsSnapshot(name);
    if (mode === 'write') await store.replace(new Uint8Array([value]));
    else if (mode === 'stage') {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('wasmnux-snapshots-v1');
      const file = await dir.getFileHandle(name);
      const stalled = new SnapshotStore(
        {
          getFile: () => file.getFile(),
          createWritable: async () => {
            const stream = await file.createWritable();
            return {
              write: async (data) => {
                await stream.write(data);
                self.postMessage({ staged: true });
                await new Promise(() => {}); // controller terminates this worker before close
              },
              close: () => stream.close(),
              abort: () => stream.abort(),
            };
          },
        },
        async (action) => await navigator.locks.request(`wasmnux:snapshot:v1:${name}`, action),
      );
      await stalled.replace(new Uint8Array([99]));
    }
    self.postMessage({ bytes: Array.from(await store.read()) });
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
