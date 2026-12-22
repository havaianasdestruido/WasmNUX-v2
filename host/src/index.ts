/** Browser host primitives. No guest disk, shared devices, GPU or network backend yet. */
export { runBrowserSmp } from './smp.ts';
/**
 * Node-side SMP runner (worker_threads per hart) plus the result types both
 * runners share. Re-exported from core so benchmarks and tests import one
 * entry point regardless of platform.
 */
export { runSmp } from '../../core/src/smp/runtime.ts';
export type { SmpRunOptions, SmpRunResult, SmpHartResult } from '../../core/src/smp/types.ts';
export {
  SnapshotStore,
  openOpfsSnapshot,
  MAX_SNAPSHOT_BYTES,
  MAX_PENDING_SNAPSHOTS,
} from './storage/snapshot.ts';
/** @deprecated Kept for source compatibility; host subsystems remain incomplete. */
export const HOST_PLACEHOLDER = true;
export { SnapshotBlockDevice, openOpfsBlockDevice, SECTOR_BYTES, MAX_DISK_SECTORS } from './storage/block.ts';
export { openSyncBlockDevice, DISK_DIR, type SyncBlockDevice } from './storage/sync-block.ts';
