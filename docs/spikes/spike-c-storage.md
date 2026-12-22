# Spike C — synchronous OPFS block I/O and journaled COW

- **Date:** 2026-12-20
- **Decision:** **GO** for the sync-access-handle mechanism and the tested journal/recovery mechanics; **NO-GO** for the current COW implementation as a performance- or durability-qualified product disk.
- **Raw evidence:** [`benchmarks/results/20261220-spike-c-chromium.json`](../../benchmarks/results/20261220-spike-c-chromium.json), recorded at clean commit `d7203c27e939ea4b4864da47653f260d98107b19` (`dirty: false`).
- **Implementation:** `host/src/storage/{sync,opfs-sync,journal,spike,opfs-spike,opfs-recovery,storage-buckets}.ts`; suite in `benchmarks/suites/storage.ts`.

## Question and method

Spike C asked whether worker-only OPFS sync access handles can back a block device, which COW chunk size is appropriate, and what Storage Buckets tells us about durability and eviction.

The deterministic host-block workload uses a fresh 1 MiB base image filled with `0x5a` for every repetition. Raw and overlay variants start from identical bytes. The overlay uses a second real OPFS file for its fixed-size journal; the base is never modified. Unique files are closed and removed after every sample.

At scale 1 each case performs:

| Case                     | Timed work                                                          | Verification, outside the timed region   |
| ------------------------ | ------------------------------------------------------------------- | ---------------------------------------- |
| Random read              | 128 aligned 4 KiB reads at deterministic random sectors             | Every byte of every read                 |
| Random write             | 128 aligned 4 KiB writes at deterministic random sectors            | Every byte of every final written extent |
| Sequential read          | 16 aligned 64 KiB reads, 1 MiB total                                | Every byte of every read                 |
| Sequential write + flush | 16 aligned 64 KiB writes, 1 MiB total, one explicit flush per write | Every byte of every written extent       |

Read cases first write a deterministic 1 MiB pattern; that setup is not timed. Each variant has one warm-up and five recorded repetitions. Full-chunk overlay writes do not read the base; partial chunks use read-modify-write. Journal `write()` and raw block `write()` are both non-durable until `flush()`, so the A/B comparison has equivalent flush semantics.

**Environment:** Chromium 158.0.8127.0, Linux x64, 2 logical CPUs, 3940 MiB reported RAM, `crossOriginIsolated: true`. Default-origin quota was 10,737,418,240 bytes and initial usage was zero. These are synthetic host-block microbenchmarks, not `fio`, ext4, virtio-blk, or a Debian boot trace.

## Results

Wall time is the median of five samples, with the minimum–maximum range in parentheses. MB/s is decimal megabytes divided by that median wall time; it is not the median of per-sample ratios. IOPS is operations divided by median wall seconds. Operation p95 is calculated within each repetition and then summarized by the median of the five p95 values. Flush p95 uses the same method over the 16 explicit flushes in the sequential-write case; `—` means there was only one final flush, not a distribution.

| Case                     | Variant    |         Median ms (range) |        MB/s |       IOPS | Operation p95 ms | Flush p95 ms |
| ------------------------ | ---------- | ------------------------: | ----------: | ---------: | ---------------: | -----------: |
| Random read              | raw sync   |    42.175 (40.870–43.225) |      12.431 |     3035.0 |            0.430 |            — |
| Random read              | COW 4 KiB  |    36.580 (26.680–41.770) |      14.333 |     3499.2 |            0.400 |            — |
| Random read              | COW 16 KiB |    32.955 (25.090–43.785) |      15.909 | **3884.1** |            0.390 |            — |
| Random read              | COW 64 KiB |    44.145 (37.790–45.240) |      11.876 |     2899.5 |            0.405 |            — |
| Random write             | raw sync   |    62.520 (52.360–67.930) |       8.386 |     2047.3 |            0.585 |            — |
| Random write             | COW 4 KiB  | 204.745 (187.445–212.530) |       2.561 |      625.2 |            1.830 |            — |
| Random write             | COW 16 KiB | 245.745 (232.875–259.545) |       2.133 |      520.9 |            2.240 |            — |
| Random write             | COW 64 KiB | 294.860 (255.535–313.275) |       1.778 |      434.1 |            2.700 |            — |
| Sequential read          | raw sync   |       5.335 (4.960–6.965) | **196.547** |          — |            0.735 |            — |
| Sequential read          | COW 4 KiB  |    84.830 (74.800–89.500) |      12.361 |          — |            6.255 |            — |
| Sequential read          | COW 16 KiB |    18.220 (17.620–20.215) |      57.551 |          — |            1.585 |            — |
| Sequential read          | COW 64 KiB |       7.040 (6.155–7.545) | **148.945** |          — |            0.740 |            — |
| Sequential write + flush | raw sync   |      9.710 (8.765–11.715) | **107.989** |          — |            0.705 |        0.005 |
| Sequential write + flush | COW 4 KiB  | 266.965 (225.815–287.110) |       3.928 |          — |           21.590 |        0.055 |
| Sequential write + flush | COW 16 KiB |    83.635 (76.105–97.290) |      12.538 |          — |            8.070 |        0.035 |
| Sequential write + flush | COW 64 KiB |    34.115 (32.305–35.380) |  **30.737** |          — |            3.985 |        0.035 |

All recorded samples passed full read-back verification. Random-read spread was substantial (for example 25.090–43.785 ms for 16 KiB COW), so these are measurements on this host, not stable cross-browser gates.

### KPI comparison

| Roadmap row                        | Target                  | Measured host-block result                                                                                          | Decision                                 |
| ---------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| Sequential read                    | ≥300 MB/s               | Raw 196.547; best COW 148.945 (64 KiB)                                                                              | **NO-GO**                                |
| Sequential write with flush        | ≥100 MB/s               | Raw 107.989; best COW 30.737 (64 KiB)                                                                               | Raw is marginal and noisy; **COW NO-GO** |
| 4 KiB random read                  | ≥50,000 IOPS            | Raw 3035.0; best COW 3884.1 (16 KiB)                                                                                | **NO-GO** (best is 7.8% of target)       |
| Data loss on tab kill / power loss | 0 corrupted filesystems | Targeted journal faults and real OPFS reopen/torn-tail probes pass; no guest filesystem or physical power-loss test | **NOT QUALIFIED**                        |

The raw sequential-write median crosses 100 MB/s, but its wall-time range corresponds to approximately 89.5–119.6 MB/s. It must not be treated as a stable pass. More importantly, the proposed COW path is well below the target.

### Chunk choice and write amplification

No tested chunk size wins every workload:

- 16 KiB was fastest for random reads.
- 4 KiB was fastest for random COW writes.
- 64 KiB was fastest for sequential COW reads and writes.

For 128 random 4 KiB writes (524,288 guest payload bytes), the journal grew by:

| Chunk size | Journal bytes | Payload amplification |
| ---------- | ------------: | --------------------: |
| 4 KiB      |       534,528 |                1.019× |
| 16 KiB     |     2,107,392 |                4.019× |
| 64 KiB     |     8,398,848 |               16.019× |

The current format writes a header and payload separately for every chunk plus a commit record. A 64 KiB guest write therefore becomes many small OPFS operations with 4 KiB chunks. This is an implementation cost, not proof that OPFS itself cannot go faster. Batching adjacent records, clean-chunk caching, compaction, and a Debian boot trace are the next measurements.

## Recovery, durability, and eviction evidence

### Journal fault injection

`host/test/journal.test.ts` covers cross-chunk writes, aligned and partial discard, short reads/writes, corrupt payload rejection, changed geometry, torn uncommitted tails, append after recovery, full-chunk base-read avoidance, and ambiguous flush failure. A device is poisoned after an I/O error until reopened so it cannot append over an uncertain tail.

The real Chromium probe in `host/src/storage/opfs-recovery.ts` passed before every recorded run:

- three close/reopen cycles preserved committed data;
- a torn second transaction was ignored;
- a later transaction appended and survived another reopen;
- the read-only base remained unchanged.

The regular `npm run test:browser` path runs this probe too. The JSON records `recoveryVerified: true`, `reopenCount: 3`, `tornTailIgnored: true`, and `baseUnchanged: true` in every sample.

These tests do **not** prove ext4 consistency, guest `fsync` propagation, physical power-loss durability, or freedom from all post-commit media corruption. A payload CRC failure is recovered by discarding that transaction as incomplete; the format is not a scrubber or backup system.

### Storage Buckets

The WICG [Storage Buckets explainer](https://github.com/WICG/storage-buckets/blob/main/explainer.md) states that persistence options are advisory and that opening an expired bucket guarantees lazy deletion. The probe exercised those mechanisms rather than inferring them from API presence:

| Probe                                              | Chromium result                                       |
| -------------------------------------------------- | ----------------------------------------------------- |
| Default `navigator.storage.persist()`              | **false**                                             |
| Named bucket opened with `persisted: true`         | **false** (`bucketPersisted: false`)                  |
| Requested / reported named-bucket quota            | 33,554,432 / 33,554,432 bytes                         |
| Named-bucket usage with 4 KiB probe                | 4262 bytes                                            |
| Sync write, close, reopen, and full read-back      | **pass**                                              |
| Expire bucket, reopen, and find old file absent    | **pass** (`expiredBucketEvicted: true`)               |
| Explicit bucket deletion and `keys()` verification | **pass**                                              |
| Eviction under actual storage pressure             | **not tested** (`evictionUnderPressureTested: false`) |

Expiration eviction is not storage-pressure eviction. No multi-GiB pressure test was run against the host. Because both persistence requests were denied, the current environment does not satisfy the product's durability requirement.

The small `flush()` call p95 values must not be interpreted as physical-media latency. Most measured time is in the write/record path, and browser API timing cannot establish when storage hardware has persisted data.

## Limitations and follow-ups

1. Add `fio` and real ext4/virtio-blk workloads, including a Debian boot read trace and guest `fsync`; synthetic host-block numbers do not close those KPI rows.
2. Batch journal headers/payloads and contiguous chunks, add clean-chunk caching and compaction, then repeat the chunk sweep. A full journal currently throws instead of compacting.
3. Test storage-pressure eviction in a disposable browser profile, request persistence with user consent, and monitor quota in the product.
4. Add instance-level Web Locks, real space-reclaiming discard, content-addressed lazy base fetching, signed manifests, and export/import. The spike's discard zeros data but does not reclaim the fixed log.
5. Measure Firefox and WebKit before claiming cross-browser support. Node's `memory-mock` suite is a correctness reference only and is not OPFS evidence.
6. Run guest-filesystem kill/power-fault campaigns before claiming the zero-corruption reliability KPI.

## Reproduction

```sh
npm ci
npm run lint
npm test
WNX_BROWSER=/path/to/chromium npm run test:browser
WNX_BROWSER=/path/to/chromium npm run bench:browser -- \
  --suite storage --reps 5 --scale 1 \
  --out benchmarks/results/20261220-spike-c-chromium.json
```

The recorded sandbox run used `WNX_BROWSER=/tmp/chromium` and
`LD_LIBRARY_PATH=/tmp/al2023/lib`; those paths are specific to its generated
Chromium runtime, not project requirements. `npm run spike -- c` runs only the
explicitly labelled Node `memory-mock` reference and must not be used as OPFS
evidence.

## Decision

**Retain sync OPFS access handles and the commit-record recovery model for the next prototype.** The mechanism works in real Chromium and the tested recovery properties are useful.

**Do not accept the current journal as the product disk design.** It misses the random-read and COW sequential KPI targets by wide margins, has no compaction or space-reclaiming discard, and persistence was denied. ADR-0005 therefore remains Proposed. A later design must batch I/O, prove guest-to-OPFS flush semantics, and pass real filesystem fault injection before acceptance.
