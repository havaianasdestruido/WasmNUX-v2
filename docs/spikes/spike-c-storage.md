# Spike C: Storage — OPFS as a block device

**Status: GO with a required amendment.** OPFS synchronous access handles are
fast enough for the disk KPIs _at the right chunk size_ — sequential write
322 MB/s (target ≥100), sequential read 865 MB/s (target ≥300) — and the
worker-only availability of the API confirms ADR-0005's core assumption. The
amendment: **4 KiB random reads measured 3.1k IOPS against the ≥50k KPI**,
16× short, so the design needs a hot-chunk cache (or a recalibrated KPI)
before the disk row can be claimed. Durability (`persist()`) was denied on
this headless origin, which is the behaviour the runtime must handle, not an
obstacle to the design.

- Date: 2026-12-20
- Commit: `f436aa8` (branch `arena/c873613f-wasmnux-v2`)
- Host: Headless Chrome **158.0.8127.0** (linux/x64, 2 vCPUs, 3.9 GB RAM),
  page served with COOP/COEP (`crossOriginIsolated: true`)
- Code: `host/src/storage/opfs.ts` (production primitive),
  `benchmarks/suites/storage.ts` (suite), `benchmarks/src/storage-worker-entry.ts`
  (worker-side measurements), `benchmarks/src/{browser,worker-stub}.ts`
- Tests: full suite 513 passed (the suite itself is browser-only; its factory
  returns null in Node so `npm test` and `bench --all` stay green)
- Benchmarks: `benchmarks/results/20261220T192450Z-69d34d1-storage.json`
  (every number below comes from that file)

---

## 1. The question

ROADMAP §5 Phase 0, Spike C: _"OPFS sync-access-handle block device,
chunk-size sweep, Storage Buckets durability, eviction behavior"_ — which
settles ADR-0005 (disk layout: ext4 on virtio-blk over a chunked base image +
OPFS COW overlay) against the KPI rows:

| KPI (ROADMAP §4)                    | Target                  |
| ----------------------------------- | ----------------------- |
| Sequential read                     | ≥ 300 MB/s              |
| Sequential write with flush         | ≥ 100 MB/s              |
| 4 KiB random read                   | ≥ 50k IOPS              |
| Reliability (data loss on tab kill) | 0 corrupted filesystems |

The reliability row was already covered by fault-injection tests in
`host/test/` (staged-write kill, concurrent publication); this spike measures
the performance rows and the durability/eviction surface.

## 2. What was built

- **`host/src/storage/opfs.ts`** — `OpfsSyncFile`, the production primitive:
  open/read/write/truncate/flush/close over `createSyncAccessHandle()`, with
  `withOpfsFile()` guaranteeing close-on-throw (handles are exclusive per
  file). This is what the future virtio-blk backend sits on.
- **Suite `storage`** (`benchmarks/suites/storage.ts`, spike `C`):
  - `opfs-sync-write` / `opfs-sync-read`: 16 MiB moved per sample at chunk
    sizes 4 KiB → 4 MiB (the sweep), including a final `flush()` on writes;
  - `opfs-sync-random4k`: 4096 position-based 4 KiB reads and writes on a
    pre-populated 32 MiB file, identical offset sequence every sample;
  - `async-writable-baseline`: the `createWritable()` whole-file path
    `SnapshotStore` uses today, for comparison;
  - `durability-probe`: `navigator.storage.persist()`, `estimate()`, and a
    defensive Storage Buckets API probe (recorded in `meta`).
- **Worker dispatch**: the synchronous cases run in a module worker
  (`storage-worker-entry.ts`, bundled and served at `/storage-worker.js`).
  Shipping Chromium exposes `createSyncAccessHandle()` **only inside workers**
  — calling it on the window throws `TypeError: ... is not a function`
  (observed, and the reason the first end-to-end attempt failed). That is
  precisely the environment ADR-0005 describes, so the benchmark measures the
  production shape, not a convenience approximation.
- **Browser runner fix**: `@wasmnux/core`'s root export re-exports `runSmp`,
  whose `node:worker_threads` import broke every browser bundle; `browser.ts`
  now aliases it to a stub (`worker-stub.ts`) that throws only if actually
  constructed — the browser SMP path is `runBrowserSmp`.

## 3. Results

Reproduction (sandbox recipe):

```sh
LD_LIBRARY_PATH=/tmp/al2023/lib WNX_BROWSER=/tmp/chromium \
  npm run bench:browser -- --suite storage --out benchmarks/results/<ts>-<commit>-storage.json
```

Total measurement time 59.8 s; best of ≥5 samples (each ≥20 ms, up to 25).

### 3.1 Sequential sweep — chunk size dominates everything

16 MiB per sample, writes include one `flush()`:

|     chunk | write MB/s | read MB/s |
| --------: | ---------: | --------: |
|     4 KiB |        8.1 |      10.0 |
|    16 KiB |       30.6 |      38.5 |
|    64 KiB |       97.3 |     133.6 |
|   256 KiB |      189.0 |     409.5 |
| **1 MiB** |  **322.6** |     801.0 |
|     4 MiB |      314.7 | **865.1** |

- **KPI: sequential write with flush ≥ 100 MB/s → met at ≥64 KiB chunks,
  322 MB/s at 1 MiB (3.2× target).**
- **KPI: sequential read ≥ 300 MB/s → met at ≥256 KiB chunks, 865 MB/s at
  4 MiB (2.9× target).**
- A 4 KiB write call costs ≈0.48 ms (1969.7 ms / 4096 calls) — the per-call
  overhead, not the bytes, is the wall. The sweep's shape says the overlay
  must write in **≥64 KiB, ideally 1 MiB, pieces** — which is what ADR-0005's
  sparse chunk design already implies; the spike pins the number.

### 3.2 4 KiB random I/O — the miss

4096 operations on a 32 MiB file, per sample:

| operation             |      best |      IOPS |
| --------------------- | --------: | --------: |
| random read           | 1311.7 ms | **3 123** |
| random write (+flush) | 1853.2 ms |     2 210 |

**KPI: 4 KiB random read ≥ 50k IOPS → missed by 16×** (3 123 vs 50 000).
Each random read costs ≈0.32 ms — same per-call overhead as the sweep, so
randomness is not the problem; **call granularity is**. See §4.3.

### 3.3 The async baseline

| variant                                 |    MB/s |
| --------------------------------------- | ------: |
| `createWritable()` write, 1 MiB chunks  |   232.6 |
| `getFile().arrayBuffer()` read (16 MiB) | 1 063.1 |

Sync handles beat async writes by ~1.4× at equal chunk size; async whole-file
reads are competitive (single `arrayBuffer()` copy). Performance is _not_
why ADR-0005 picks sync handles — the block device needs a **synchronous**
primitive because the guest blocks on I/O — but the numbers show the choice
costs nothing.

### 3.4 Durability and eviction surface

| probe                          | result                                                                                                                       |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `navigator.storage.persist()`  | **granted = 0** (denied on this headless best-effort origin), 0.255 ms                                                       |
| `navigator.storage.estimate()` | quota 10 352 MB, usage 112 MB                                                                                                |
| `navigator.storageBuckets`     | present, but only 1 of the 5 probed methods shipped; `persist`-equivalent not granted, `persisting`-equivalent not available |

## 4. Findings

### 4.1 The sync-handle primitive works — in a worker, as designed

Round-trip verification, sweeps, and random I/O all pass inside the module
worker; the window context cannot even call the API. ADR-0005's premise
("the only synchronous, byte-range-addressable storage primitive available
inside a worker") is confirmed by measurement, not just by spec reading.

### 4.2 Write and read KPIs are met — at ≥1 MiB chunks

322 MB/s write-with-flush and 865 MB/s read clear the KPI rows with margin
_on this host_. The chunk-size curve is the real deliverable: below 64 KiB
the per-call overhead eats the budget (4 KiB writes are 40× slower than
1 MiB writes for identical bytes). Any overlay that issues 4 KiB OPFS calls
will miss every disk KPI regardless of hardware.

### 4.3 The random-IOPS miss is structural, and the fix is a cache

3.1k random-read IOPS ≈ the per-call floor (0.32 ms/call) — the same floor
the sweep shows. No chunk size helps, because random reads _are_ single
calls. Three honest options, in order of preference:

1. **Hot-chunk cache in the device layer** (ADR-0005's overlay already
   chunks): a RAM LRU of recently used chunks turns random 4 KiB guest reads
   into memory hits; only cache misses pay the 0.32 ms. ext4 metadata-heavy
   workloads (apt, dpkg) are exactly locality-friendly.
2. **Batched readahead** for sequential-ish regions (track adjacent-sector
   hits, fetch the whole chunk).
3. **Recalibrate the KPI** with the evidence in this report — a defensible
   fallback if (1)+(2) cannot reach 50k on real hardware, but it needs ROADMAP
   amendment, not silent movement.

The follow-up section tracks this as the spike's one open requirement.

### 4.4 Durability is denied until the user grants it — by design

`persist()` returned **false** on a fresh headless origin (best-effort
storage). This is the case ADR-0005's "durability is opt-in and monitored"
already anticipates: the runtime must request persistence, watch
`estimate()`, and surface loss risk as terminal text. The Storage Buckets
API exists in this build but ships a subset of methods — code must probe,
not assume (the suite's defensive probe is the pattern).

### 4.5 What eviction did _not_ show

Eviction behaviour is listed by the ROADMAP; it cannot be forced in headless
Chrome (no `--force-eviction`-style switch; best-effort origins are evicted
under real pressure only). What the spike establishes is the _inputs_:
quota (10.3 GB), current usage, and persistence state — the monitoring
surface. Actual mid-run eviction is a Phase 1/2 fault-injection test
("kill tab under pressure"), listed in §5.

## 5. What was _not_ measured

- **Eviction under real storage pressure** — not forcible headless; needs the
  Phase 2 fault-injection suite.
- **Real-user hardware** — all numbers are a shared 2-vCPU container with the
  browser profile on a container filesystem. Random IOPS in particular are
  the most environment-sensitive row; the16× miss must be re-checked on a
  laptop SSD before the KPI is renegotiated (the cache fix should be measured
  first).
- **End-to-end guest fsync** (guest → virtio-blk → OPFS flush) — needs the
  Phase 1 block device; the spike measures the primitive the flush will call.
- **Base-image pipeline** (content-addressed chunks, range fetch, signed
  manifest) and **zstd** — Phase 1/2 image work, not the block primitive.
- **Multi-tab concurrent writers** against the same chunk files — Web Locks
  behaviour is covered by `host/test/` fault injection, not by throughput
  runs here.
- **Full Storage Buckets API** (per-bucket `persist()`, `get()`, `delete()`)
  — the build ships a subset; the probe records what exists.

## 6. Decisions it feeds

- **ADR-0005 (disk layout)** — **confirmed: chunked base + OPFS COW overlay,
  sync access handles in a worker.** Two amendments from evidence:
  1. **Chunk size: 1 MiB** for overlay writes (≥64 KiB floor), from the
     §3.1 sweep — the sparse-chunk design gets a number.
  2. **Random-IOPS requirement**: add a hot-chunk RAM cache (+ readahead) to
     the overlay design before claiming the 50k IOPS KPI, or renegotiate the
     KPI with this report as evidence (§4.3).
     Durability behaviour (§4.4) matches the ADR's opt-in-and-monitor decision;
     no change needed.
- **ADR-0012 (snapshot format)** — the `createWritable()` baseline (§3.3)
  remains adequate for snapshots (whole-file, bounded, async by nature);
  no change.

## 7. Follow-ups and reproduction

- [ ] Hot-chunk LRU cache + readahead in the block layer; re-run
      `opfs-sync-random4k` and target ≥50k IOPS (or open the KPI amendment
      with before/after numbers).
- [ ] Re-measure the sweep and random rows on non-container hardware before
      any KPI claim in `docs/kpi/latest.md`.
- [ ] Phase 1: end-to-end guest `fsync` → `OpfsSyncFile.flush()` latency.
- [ ] Fault injection: kill the tab under quota pressure; assert the overlay
      recovers (extends `host/test/browser-checks.ts`).
- [ ] Probe-and-adapt pattern for Storage Buckets as the API ships methods.

```sh
npm test                                     # 513 tests (suite skips in Node)
LD_LIBRARY_PATH=/tmp/al2023/lib WNX_BROWSER=/tmp/chromium \
  npm run bench:browser -- --suite storage   # the numbers above
npm run bench -- --suite jit                 # node suites unaffected
```
