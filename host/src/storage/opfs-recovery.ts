import { JOURNAL_HEADER_BYTES, JournaledCowDevice } from './journal.ts';
import { openOpfsSyncFile, type OpenSyncFile } from './opfs-sync.ts';
import { SyncBlockDevice, type SyncAccessHandleLike } from './sync.ts';

const SECTORS = 64;
const SECTOR_SIZE = 512;
const CHUNK_SIZE = 4096;
const LOG_CAPACITY = 65536;
const BASE_FILL = 0x5a;

function readExact(handle: SyncAccessHandleLike, offset: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    const count = handle.read(out.subarray(done), offset + done);
    if (count <= 0) throw new Error('short recovery-probe read');
    done += count;
  }
  return out;
}

function writeExact(handle: SyncAccessHandleLike, offset: number, bytes: Uint8Array): void {
  let done = 0;
  while (done < bytes.length) {
    const count = handle.write(bytes.subarray(done), offset + done);
    if (count <= 0) throw new Error('short recovery-probe write');
    done += count;
  }
}

function checkSector(
  device: { read(sector: number, count: number): Uint8Array },
  sector: number,
  value: number,
): void {
  const bytes = device.read(sector, 1);
  if (!bytes.every((byte) => byte === value)) throw new Error(`recovery mismatch in sector ${sector}`);
}

/** Exercise durable commit, torn-tail recovery and append-after-recovery on real OPFS. */
export async function verifyOpfsJournalRecovery(): Promise<Record<string, number | boolean>> {
  const id = crypto.randomUUID();
  const rawName = `recovery-raw-${id}`;
  const logName = `recovery-log-${id}`;
  let rawFile: OpenSyncFile | undefined;
  let logFile: OpenSyncFile | undefined;
  let raw: SyncBlockDevice | undefined;
  let logHandle: SyncAccessHandleLike | undefined;

  const closePair = (): void => {
    let failure: unknown;
    try {
      raw?.close();
    } catch (error) {
      failure = error;
    }
    try {
      logHandle?.close();
    } catch (error) {
      failure ??= error;
    }
    raw = undefined;
    logHandle = undefined;
    if (failure) throw failure;
  };
  const openPair = async (initialize: boolean): Promise<void> => {
    rawFile = await openOpfsSyncFile(rawName);
    logFile = await openOpfsSyncFile(logName);
    logHandle = logFile.handle;
    if (initialize) rawFile.handle.truncate(SECTORS * SECTOR_SIZE);
    raw = new SyncBlockDevice(rawFile.handle, SECTORS, SECTOR_SIZE);
    if (initialize) {
      raw.write(0, new Uint8Array(SECTORS * SECTOR_SIZE).fill(BASE_FILL));
      raw.flush();
    }
  };
  const removePair = async (): Promise<void> => {
    const results = await Promise.allSettled(
      [rawFile?.remove(), logFile?.remove()].filter(Boolean) as Promise<void>[],
    );
    const failure = results.find((result) => result.status === 'rejected') as
      PromiseRejectedResult | undefined;
    if (failure) throw failure.reason;
  };

  try {
    await openPair(true);
    let cow = JournaledCowDevice.create(logHandle!, raw!, CHUNK_SIZE, LOG_CAPACITY);
    cow.write(0, new Uint8Array(SECTOR_SIZE).fill(0x11));
    cow.flush();
    const committedTail = JOURNAL_HEADER_BYTES + cow.logBytesUsed;
    checkSector(raw!, 0, BASE_FILL); // COW must not mutate the base image
    closePair();

    await openPair(false);
    cow = JournaledCowDevice.open(logHandle!, raw!);
    checkSector(cow, 0, 0x11);
    checkSector(cow, 8, BASE_FILL);
    cow.write(8, new Uint8Array(SECTOR_SIZE).fill(0x22));
    cow.flush();
    const crashed = readExact(logHandle!, 0, logHandle!.getSize());
    crashed.fill(0, committedTail + 17);
    writeExact(logHandle!, 0, crashed);
    logHandle!.flush();
    closePair();

    await openPair(false);
    cow = JournaledCowDevice.open(logHandle!, raw!);
    checkSector(cow, 0, 0x11);
    checkSector(cow, 8, BASE_FILL); // torn second transaction was not published
    cow.write(16, new Uint8Array(SECTOR_SIZE).fill(0x33));
    cow.flush();
    closePair();

    await openPair(false);
    cow = JournaledCowDevice.open(logHandle!, raw!);
    checkSector(cow, 0, 0x11);
    checkSector(cow, 8, BASE_FILL);
    checkSector(cow, 16, 0x33);
    checkSector(raw!, 16, BASE_FILL);
    closePair();
    await removePair();
    return { recoveryVerified: true, reopenCount: 3, tornTailIgnored: true, baseUnchanged: true };
  } catch (error) {
    try {
      closePair();
    } catch {
      // Preserve the recovery failure.
    }
    await Promise.allSettled([rawFile?.remove(), logFile?.remove()].filter(Boolean) as Promise<void>[]);
    throw error;
  }
}
