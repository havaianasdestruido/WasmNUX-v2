# ADR-0005: Disk layout — ext4 on virtio-blk, chunked base image + OPFS COW overlay

- **Status:** Proposed — Spike C complete; current COW performance/durability is NO-GO
- **Related:** ADR-0001, ADR-0012
- **Evidence:** [Spike C](../spikes/spike-c-storage.md) and its clean Chromium JSON
- **Open evidence:** real ext4/virtio-blk/`fio`, other browsers, pressure eviction, and a batched/compacting COW design

## Context

The guest needs a real block device: `apt`, `dpkg`, systemd unit files, journal,
`fsck`, and every package's postinst assume POSIX filesystem semantics on a
device. The host offers the Origin Private File System (OPFS), whose
`createSyncAccessHandle()` is the only synchronous, byte-range-addressable
storage primitive available inside a worker — which is exactly what a virtio-blk
backend needs, because the guest blocks on I/O and cannot await a promise.

Two additional facts shape the design. First, a full Debian rootfs is hundreds
of MiB to GiB, and the first-visit budget is a byte budget, not just a time
budget. Second, the browser can evict origin storage at any time, so anything
the user cares about must be either reproducible from the network or explicitly
persisted.

## Decision

- **Filesystem in the guest: ext4**, on a **virtio-blk** device. No guest-visible
  novelty.
- **Two layers, one device.** A read-only, **content-addressed base image**
  fetched lazily in chunks over HTTP range requests, and a **per-instance COW
  overlay in OPFS** with sparse chunks. The block device the guest sees is the
  merge of the two.
- **Chunked, hashed, compressed base.** Chunks are content-addressed (so an
  upgraded base reuses unchanged chunks), range-fetchable (so only touched
  regions are ever downloaded), and listed in a **signed manifest**.
- **Durability is opt-in and monitored.** `navigator.storage.persist()` is
  requested, quota is watched, and low space surfaces as terminal text
  (ROADMAP §5, Phase 2: zero visible UI).
- **Crash consistency is the overlay's problem, not ext4's.** The overlay's
  metadata is journaled so a tab killed mid-write leaves a filesystem that
  `fsck`s clean; `fsync` from the guest must reach a durable OPFS flush before
  it is acknowledged.
- **TRIM/discard** frees overlay chunks, so deleted data actually frees browser
  storage.
- **Multi-tab safety** via a Web Locks single-writer lock: a second tab on the
  same instance gets a clear "instance in use" message rather than corruption.
- **Export/import** as a `.wnx` archive with integrity hashes.

**Rejected: overlayfs over an EROFS base inside the guest.** It complicates base
upgrades (an overlayfs upper layer survives a base swap only if the base's
inodes are stable, which EROFS does not guarantee across rebuilds) and moves a
policy decision into the guest kernel. Debian upgrades already go through `apt
dist-upgrade`, which works on a plain ext4 volume; host-side COW keeps the base
immutable and shareable between instances instead.

**Rejected: IndexedDB for block data.** No synchronous byte-range access from a
worker, and per-record overhead makes 4 KiB random I/O pathological. OPFS sync
access handles are the right primitive.

**Rejected: one big file per instance, no chunking.** It cannot be fetched
lazily, so first visit pays for the whole image, and it cannot be shared between
instances.

## Consequences

**Positive**

- The guest sees an ordinary ext4 disk: every package behaves normally, `fsck`
  works, snapshots are a host-side copy of overlay chunks.
- Lazy chunk fetch makes first-visit cost proportional to what the boot actually
  reads, which is the only way to hit the byte budget.
- Content addressing gives dedup across instances and a cheap integrity story
  (manifest is signed; chunks are their own hash).
- Snapshots and incremental export fall out of the chunk model for free.

**Negative / risks**

- **Sync access handles are Chromium-first.** Firefox and Safari support has
  landed unevenly; Tier-2 browsers may need an async fallback with a request
  queue, which changes latency characteristics. Spike C must measure both.
- **Eviction is outside our control.** `persist()` is a request, not a promise.
  The product has to treat the base image as always re-fetchable and warn before
  the overlay grows beyond what the user is willing to lose.
- **Chunk size is a real trade-off** and is not settled here: small chunks mean
  more requests and more metadata; large chunks mean wasted bytes on a sparse
  read pattern. Spike C sweeps it.
- **COW correctness is subtle.** A torn write that straddles a chunk boundary,
  a read of a partially-written chunk, and discard racing a write all need
  explicit fault-injection tests (ROADMAP §9).
- ext4 in the guest plus COW in the host means two levels of write amplification;
  `noatime`, a large guest `dirty_ratio`, and discard batching are the mitigations.

## What Spike C must answer before this becomes Accepted

1. `createSyncAccessHandle()` throughput and latency for 4 KiB random and
   sequential I/O, in Chromium, Firefox and Safari.
2. Optimal chunk size for a Debian boot read pattern.
3. Storage Buckets durability semantics and eviction behaviour under pressure.
4. Cost of a `flush()`/`close()` per fsync, and whether batching breaks the
   crash-consistency guarantee.

## 2026-11-20 implementation checkpoint

Status remains **Proposed**. The follow-up to #6 implements a deliberately
smaller `SnapshotStore` using OPFS temporary writable-file replacement and Web
Locks, with a 16 MiB ceiling. This is not the chunked sync-access-handle disk
specified above. It provides application-level atomic publication without
importing prototype journals or their formats. Worker termination and injected
pre-publication failures are tested in Chromium; power-loss durability, guest
fsync, quota/eviction, virtio-blk and the image pipeline remain unresolved.
See [host runtime](../host-runtime.md).

The continuation layers a fixed-geometry, maximum-32767-sector backend on those
snapshots. Every sector update is a locked read-modify-replace transaction. This
is usable host storage, but is not the sparse COW virtio disk chosen by this ADR.
Its O(capacity) writes are a deliberate bounded correctness step, not a performance
claim or resolution of the original disk-layout decision.

## 2026-12-20 Spike C decision

Real worker-only sync access handles and a checksummed commit-record COW journal
now exist, with short-I/O/fault tests and three real OPFS reopen cycles. Full-chunk
writes avoid base reads, and raw/overlay writes share explicit-flush semantics.
The mechanism is retained for another prototype.

The current design is **not Accepted**. At clean commit `d7203c2`, best measured
random-read throughput was 3884.1 IOPS (16 KiB COW) against 50,000; best COW
sequential read/write+flush were 148.945/30.737 MB/s (64 KiB) against 300/100.
Raw sequential write+flush was a noisy 107.989 MB/s median, not a stable gate.
No chunk size won every case, and 64 KiB random writes amplified 524,288 payload
bytes into 8,398,848 journal bytes. See [Spike C](../spikes/spike-c-storage.md)
and `benchmarks/results/20261220-spike-c-chromium.json` for all samples.

Default and named-bucket persistence requests were both denied. Named-bucket
sync reopen, expiration eviction and explicit deletion passed; storage-pressure
eviction and physical power loss were not tested. Acceptance still requires a
batched/compacting design, real guest filesystem and `fsync` fault injection,
pressure/quota tests, and Firefox/WebKit measurements.
