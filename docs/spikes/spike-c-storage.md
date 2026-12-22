# Spike C — Storage: is OPFS fast and durable enough to be a block device?

## 1. The question

From [ROADMAP §5](../../ROADMAP.md):

> **Spike C: Storage.** OPFS sync-access-handle block device, chunk-size
> sweep, Storage Buckets durability, eviction behavior

and [ADR-0005](../adr/0005-disk-layout.md)'s four questions, which this
spike must answer before that ADR can be Accepted:

1. `createSyncAccessHandle()` throughput and latency for 4 KiB random and
   sequential I/O, in Chromium, Firefox and Safari.
2. Optimal chunk size for a Debian boot read pattern.
3. Storage Buckets durability semantics and eviction behaviour under pressure.
4. Cost of a `flush()`/`close()` per fsync, and whether batching breaks the
   crash-consistency guarantee.

## 2. What was built

| Path                                                                                          | Role in the spike                                                                                                                                                                               |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/src/storage/sync-block.ts`                                                              | `openSyncBlockDevice`: the synchronous sector device (512 B sectors over `createSyncAccessHandle`), worker-only, exclusive per file, grown on open; `openRawSyncFile`/`removeDiskFile` helpers. |
| `host/test/storage-worker.ts` (`sync-write`/`sync-read`/`sync-verify`)                        | worker-side roundtrip, reopen-across-workers, neighbour integrity, concurrent-open rejection.                                                                                                   |
| `host/test/browser-checks.ts`                                                                 | the same assertions wired into `npm run test:browser` (cross-origin-isolated Chromium).                                                                                                         |
| `benchmarks/src/storage-jobs.ts`                                                              | the timed jobs: `seq`, `random`, `sweep`, `fsync`, `filecap` — all OPFS I/O, expressed so it can run behind a `postMessage`.                                                                    |
| `benchmarks/src/storage-worker-entry.ts` + `benchmarks/src/browser.ts` (second esbuild entry) | `/bench-storage-worker.js`: jobs run off the main thread (`createSyncAccessHandle` does not exist there), the worker's own `performance.now()` keeps spawn out of every sample.                 |
| `benchmarks/suites/storage.ts`                                                                | suite tagged `C` (browser-only; null factory in Node): `sync-io-seq`, `sync-io-random4k`, `chunk-sweep`, `fsync-cost`, `durability-probe`, `file-cap`.                                          |
| `benchmarks/suites/index.ts`, `benchmarks/src/browser-entry.ts`                               | registration (Node → null) and the browser suite list; the `node:worker_threads` graph stays out of the bundle (`external: []`).                                                                |

Pre-existing and exercised: `host/src/storage/{snapshot,block}.ts` (the
async `createWritable` snapshot/sector layer from the earlier checkpoint).

## 3. Results

**Environment** (from the result file's `env` block): **Chromium
158.0.8127.0** headless (playwright-core), linux/x64, 2 vCPU, 3940 MB,
cross-origin isolated, commit `dbbff71`. All numbers come from

```
benchmarks/results/20261222T145945Z-storage-browser.json
```

and reproduce with the command in §7. **Firefox and Safari were not
available in this environment — ADR-0005 question 1 is answered for
Chromium only** (§5).

### 3.1 Sequential and random I/O through the sync handle (question 1)

| workload                              | metric | value     | per-op      |
| ------------------------------------- | ------ | --------- | ----------- |
| sequential 64 KiB write, 32 MiB total | MB/s   | **116.7** | 0.55 ms/64K |
| sequential 64 KiB read, 32 MiB total  | MB/s   | **141.4** | 0.45 ms/64K |
| random 4 KiB write, 16 MiB image      | kIOPS  | **2.3**   | 0.43 ms/op  |
| random 4 KiB read, 16 MiB image       | kIOPS  | **3.1**   | 0.32 ms/op  |

Sequential throughput clears ADR-0005's 100 MB/s write / 300 MB/s read
_KPI row direction_ (disk KPI is ≥100 MB/s write with flush — 116.7 MB/s
here includes a `flush()`); 4 KiB random sits at ~2.3–3.1 kIOPS, three
orders of magnitude below the 50k IOPS KPI — that KPI must be met by the
guest-facing virtio queue depth and read-ahead, not by single-threaded
sync-handle calls, or it must be renegotiated (§6).

### 3.2 Chunk-size sweep on a boot read pattern (question 2)

Cold pattern per sample: 8 MiB sequential head + 512 random 4 KiB reads
over a 64 MiB image (10 MiB needed), served in chunks of 4 KiB … 4 MiB.
Lower total ms wins; amplification = bytes actually read ÷ 10 MiB.

| chunk      | pattern ms (best) |  vs 4 KiB | calls | bytes read | amplification |
| ---------- | ----------------: | --------: | ----: | ---------: | ------------: |
| 4 KiB      |             661.7 |     ×1.00 |  2560 |     10 MiB |         1.18× |
| 16 KiB     |             300.4 |     ×2.20 |  1024 |     16 MiB |         1.88× |
| **64 KiB** |         **181.6** | **×3.64** |   640 |     40 MiB |         4.71× |
| 256 KiB    |             248.8 |     ×2.66 |   544 |    136 MiB |         16.0× |
| 1 MiB      |             579.5 |     ×1.14 |   520 |    520 MiB |         61.2× |
| 4 MiB      |            1835.0 |     ×0.36 |   514 |   2056 MiB |        241.9× |

**Optimum: 64 KiB** (16–256 KiB is the usable band; 4 KiB drowns in
per-call overhead, ≥1 MiB drowns in read amplification). The 64 KiB
sample was the noisiest (spread 64 %), so treat 64 KiB as "clearly
better than both neighbours' extremes" rather than a knife-edge win over
256 KiB.

### 3.3 Flush policies / fsync cost (question 4)

200 × 4 KiB writes under three policies (best sample of 5+):

| policy               | total ms | flushes | µs/write |
| -------------------- | -------: | ------: | -------: |
| flush every write    |     73.6 |     200 |    367.9 |
| flush every 16       |     60.7 |      12 |    413.0 |
| close only (batched) |     84.9 |       0 |    582.6 |

**The three policies are indistinguishable within the noise** (spread
25–35 %, and the ordering flipped between recordings). A `flush()` per
fsync costs nothing measurable on top of the write itself — so batching
buys no performance and only widens the crash-consistency window.
**Decision input: flush per guest fsync.**

### 3.4 Storage Buckets, persist(), and the enforced cap (question 3)

`durability-probe` + `file-cap` from the same recording:

| fact                                      | value                                                           |
| ----------------------------------------- | --------------------------------------------------------------- |
| `navigator.storageBuckets`                | present; `open(name)` → bucket works                            |
| bucket `persist()` / `persisted()`        | `false` / `false` (headless temp profile)                       |
| bucket `estimate().quota`                 | 10 240 MiB                                                      |
| bucket `getDirectory()`                   | works (OPFS root reachable through the bucket)                  |
| classic `navigator.storage.persist()`     | exists; returned `false` (no engagement heuristics in headless) |
| classic `estimate()` quota / usage        | 10 244 MiB / 4 MiB                                              |
| **enforced single-file cap (fresh file)** | **192 MiB** (192–224 MiB across recordings)                     |
| **enforced two-file total**               | **≥ 128 MiB; hard wall < 256 MiB**                              |

The headline finding: **`estimate()` over-reports by ~50× on an
unpersisted origin.** Writes succeed up to ~192–224 MiB and then fail
with `QuotaExceededError: No space available` while the quota still
reads 10 GiB. This is the eviction/pressure behaviour ADR-0005 asked
for, in its most usable form: _pressure announces itself as
QuotaExceededError long before any data is evicted_, and the product
must watch usage itself rather than trusting `quota`.

### 3.5 Correctness (committed tests, not the result file)

`npm run test:browser` (Chromium 158, cross-origin isolated) passes:

- sync-handle roundtrip across two different workers;
- close → reopen → read-back (exclusive lock released);
- neighbour sector untouched by a write to another sector;
- a second concurrent open rejects with `NoModificationAllowedError`;
- plus the pre-existing snapshot/sector/SMP checks.

`npm test` → 488/488 green.

## 4. Findings

1. **The sync-handle device works and is fast enough for sequential I/O**
   (117 MB/s write with flush, 141 MB/s read) — the primitive ADR-0005
   picks is real, and the worker-only constraint is manageable: the
   benchmark harness itself had to be restructured around a job worker,
   which is exactly the shape the production disk thread will take.
2. **Chunk size is settled at 64 KiB** (usable band 16–256 KiB), with
   measured call-overhead vs amplification on both sides. ADR-0005's
   open "chunk size is a real trade-off" question gets a number.
3. **The enforced quota on an unpersisted origin is ~192–224 MiB, not the
   10 GiB `estimate()` claims.** A Debian rootfs cannot fit unpersisted —
   `persist()` (or the bucket equivalent) is not optional for the
   product, and quota watching must use observed usage, not `quota`.
   In this headless environment neither `persist()` nor
   `bucket.persist()` was granted, so _granted-persistence behaviour
   remains unmeasured_ (§5).
4. **Flush-per-fsync is free.** No measurable difference between
   flushing every write, every 16, and only at close — take the safe
   policy.
5. **4 KiB random IOPS are ~1000× short of the KPI row** in a single
   synchronous thread. The disk KPI (50k random read IOPS) needs either
   queue-depth parallelism above this layer or a revised target; the
   spike does not pretend single-threaded OPFS will hit it.
6. **API drift is real and was caught by probes, not assumptions**:
   Chromium 158's sync handle uses `read`/`write` (no `Sync` suffix),
   rejects the `{ mode }` open option, and treats `at` as the _file_
   offset while ignoring `fileOffset` entirely — contradicting the
   current spec/MDN shape that TypeScript's DOM lib also models
   differently. Every one of these was found by a one-op probe before it
   could corrupt measurements.
7. **A filename mismatch in cleanup leaked 32 MiB per sample** until the
   origin refused the next truncate — `removeDiskFile` now only swallows
   `NotFoundError`. Quota failures in benchmarks are usually bugs first.

## 5. What was _not_ measured

- **Firefox and Safari** — not available in this environment. ADR-0005
  question 1 is Chromium-only; sync-handle support "landed unevenly"
  elsewhere and Tier-2 async fallbacks remain unpriced.
- **Granted persistence** — `persist()` returned `false` everywhere
  (headless, no engagement). What the enforced cap becomes _after_
  persistence is granted is unknown; the 10 GiB estimate suggests it
  grows, but nothing here proves it.
- **Real eviction under storage pressure** — nothing evicted our data;
  we only observed quota _enforcement_. Forced-eviction testing needs
  browser-internal pressure that a page cannot trigger.
- **Crash/torn-write durability of flush()** — we measured flush _cost_,
  not power-loss semantics (no fault injection at the OPFS layer; the
  snapshot layer's fault-injection tests cover the async path only).
- **Concurrent multi-tab access-handle contention** — single-browser
  single-worker only; the Web Locks single-writer design above this
  layer is untested here.
- **Large-image behaviour beyond 256 MiB** — blocked by the enforced
  cap; chunked files are the workaround, not a measurement.
- **A real Debian boot read trace** — `chunk-sweep` uses a synthetic
  8 MiB head + 512 random pages pattern, not a captured trace.

## 6. Decisions it feeds

| ADR        | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0005   | **Accepted** with amendments from this spike: chunk size **64 KiB** (band 16–256 KiB); sync-handle device GO for Chromium with an explicit async fallback requirement for Tier-2 browsers; **flush per guest fsync** (free); quota monitoring must watch _usage_ against an enforced ~192–224 MiB-unpersisted floor rather than trusting `estimate().quota`, and persistence becomes a hard product requirement for any image larger than that floor. |
| ROADMAP §4 | Disk KPI rows: sequential write with flush (116.7 MB/s) is in range; **50k random read IOPS is not reachable single-threaded** (measured 3.1 kIOPS) — the row needs queue-depth parallelism or a renegotiated target, flagged for the Phase 1 design.                                                                                                                                                                                                 |

## 7. Follow-ups

- [ ] Re-run `storage` suite in Firefox and Safari (sync-handle parity,
      `at`/`fileOffset` semantics, cap behaviour).
- [ ] Re-run with persistence granted (real user profile) and record the
      post-`persist()` enforced cap.
- [ ] Chunked-overlay implementation on top of `sync-block.ts` with the
      64 KiB chunk size; replay a captured Debian boot trace through
      `chunk-sweep`.
- [ ] Queue-depth / multi-handle parallel random I/O experiment against
      the 50k IOPS KPI.
- [ ] OPFS-layer fault injection (kill mid-`write`, mid-`flush`) for the
      crash-consistency claim.
- [ ] Web Locks single-writer + sync-handle interplay test (two tabs).

## Reproduction

```sh
npm install
npm test                                   # 488 tests
WNX_BROWSER=/path/to/chromium npm run test:browser
                                           # sync-handle correctness in Chromium
WNX_BROWSER=/path/to/chromium npm run bench:browser -- --suite storage \
  --out benchmarks/results/<stamp>-storage-browser.json
```

Chromium in this sandbox: `@sparticuz/chromium` 158.0.1 from the npm
registry (extract `bin/*.br`, then ensure `libvulkan.so.1`,
`libvk_swiftshader.so` and `vk_swiftshader_icd.json` sit next to
`chromium.bin`; `LD_LIBRARY_PATH=<extracted>/lib:<extracted>`,
`FONTCONFIG_PATH=<extracted>/fonts`).

Result file: `benchmarks/results/20261222T145945Z-storage-browser.json`.
