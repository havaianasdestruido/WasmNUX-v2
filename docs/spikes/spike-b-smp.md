# Spike B: SMP

**Status: GO, with conditions.** N vCPU workers on one shared memory scale to
the host's core count, guest atomics are Wasm atomics, a WFI'd hart parks in
`Atomics.wait` instead of burning CPU, and the fenced RVWMO litmus shapes never
produce a forbidden outcome — on Node/V8, two vCPUs. The conditions are
structural, not incidental: under SMP every guest **store and AMO is a host
single-step** (the channel's write lock and LR/SC invalidation cannot run
inside compiled code yet), the per-core efficiency KPI cannot be settled on a
2-vCPU box, and none of this has run in a browser.

- Date: 2026-12-22
- Commit: `d2fe094` (branch `arena/09a5d5a1-wasmnux-v2`)
- Host: Node 22.22.3 (V8), linux/x64, 2 vCPUs, 3.9 GB — a shared CI-class box
- Code: `core/src/smp/{channel,hart,runtime,options,programs,types}.ts`,
  `core/src/devices/clint.ts` (shared CLINT), `core/src/machine/machine.ts`
  (idle wake/park, `onFence`), `core/src/jit/{cfg,engine}.ts` (`smpStores`),
  `benchmarks/suites/smp.ts`, `host/src/smp.ts`
- Tests: `core/test/{smp,litmus,clint-shared}.test.ts`,
  `benchmarks/test/smp.test.ts` — 23 new tests; full suite 506 / 30 files
- Benchmarks: `benchmarks/suites/smp.ts`, results in
  `benchmarks/results/20261222T184358Z-d2fe094-smp.json`

---

## 1. The question

ROADMAP §5 Phase 0: _"N vCPU workers on shared memory; guest atomics (LR/SC,
AMO) ↔ Wasm atomics; memory-model validation; `Atomics.wait` for idle (no
spin)"_, with §4's KPI _"SMP scaling on parallel workloads (`make -j`, up to
8 vCPUs): ≥ 0.8× per core (stretch 0.9×)"_.

Four things had to be true:

1. Several worker threads can share one guest RAM and one CLINT, and a guest
   on one hart can interrupt a guest on another (IPI) and wake it from idle.
2. Guest `LR/SC` and `AMO` keep their architectural meaning when two harts
   race on the same words.
3. The observable memory behaviour is allowed by RVWMO — in particular, the
   outcomes the model forbids never appear, with and without `fence`.
4. A hart in `WFI` costs the host approximately nothing until an interrupt
   is due, instead of spinning out its instruction budget.

## 2. What was built

The spike landed as five commits:

1. **Shared CLINT + WFI park** (`09af95c`). One `Clint.createShared` block
   (msip/mtimecmp/epoch in a `SharedArrayBuffer`, Atomics for every access)
   backs all harts; the epoch is an absolute wall clock so every worker
   derives the same `mtime`. The hart loop parks in
   `channel.wait(id, gate, idleWaitMs())` whenever the guest WFIs, re-checking
   `mip & mie` around the gate read (the lost-wakeup-closing double check),
   and leaves the park through `wakeFromIdle()`. Cross-hart MSIP writes and
   mtimecmp re-arms signal the parked hart's gate (`SmpChannel.signal`).
   Node workers (`core/src/smp/runtime.ts`) and browser workers
   (`host/src/smp.ts`) each create exactly one shared CLINT.
2. **RVWMO litmus + `onFence`** (`f780203`). SB and MP shapes run for tens of
   thousands of iterations through a generation/ack handshake in guest RAM,
   bucketing every `(r0, r1)` into an in-guest histogram. Guest `fence` now
   reaches the host (`onFence`), where it performs a seqcst read-modify-write
   — a full memory barrier on every V8 target.
3. **SMP bench suite** (`cdbc4cc`): `npm run spike -- b` runs three cases —
   weak scaling, WFI-park vs spin-wait CPU cost, AMO contention — with
   per-repetition checksum/counter verification.
4. **JIT under SMP** (`d2fe094`): the engine no longer yields to the
   interpreter just because SMP is on. `EngineOptions.smpStores` ends CFG
   blocks before plain stores and AMOs, so the interpreter retires them
   through the channel (write lock + reservation invalidation) while loads,
   branches and ALU execute compiled. Plain `fence` joined `fence.i` on the
   host single-step list so the barrier fires in both tiers.
5. **This report** plus ADR-0002/ADR-0004 checkpoints.

Correctness is not a claim in this report, it is in the suite: 506 tests
including LR/SC stress and AMO counters under both tiers, litmus under both
tiers, cross-hart IPI wakes, timer-deadline wakes, and shared-CLINT
visibility.

## 3. Results

All numbers are the committed run
`benchmarks/results/20261222T184358Z-d2fe094-smp.json` (default sampling:
best of up to 25 samples, adaptive until ≥ 20 ms), on the host above.

### 3.1 Weak scaling (every hart runs the same 8 M-instruction ALU loop)

Wall time includes worker spawn and the start barrier — what a `make -j`
pays too. `vs ref` is median throughput against the 1-hart interpreted run.

| variant     | best ms | median MIPS | vs ref |
| ----------- | ------: | ----------: | -----: |
| 1 hart      |   395.5 |        18.9 |  x1.00 |
| 2 harts     |   537.5 |        28.3 |  x1.50 |
| 4 harts     |   999.9 |        31.4 |  x1.66 |
| 8 harts     |  2121.9 |        30.0 |  x1.58 |
| 1 hart jit  |   176.8 |        42.8 |  x2.26 |
| 2 harts jit |   244.5 |        60.5 |  x3.20 |
| 4 harts jit |   502.0 |        61.9 |  x3.27 |

- **Saturation at the core count, as it must be:** interpreted throughput
  peaks at 4 harts (x1.66) and the JIT curve peaks at 4 harts (x3.27); the
  8-hart point documents oversubscription, not efficiency. Per-core
  efficiency at 2 harts is 0.75× from this run — the sample spread in the
  result file (range/median up to 17%) means this box cannot distinguish
  0.75 from the 0.8× KPI, let alone measure 4–8 cores. **The KPI is
  unproven, not failed: it needs a ≥ 4-core host.**
- **The JIT is worth 2.3× single-hart and lifts the 2-hart point to x3.20**
  against the interpreted baseline. The ALU loop contains no stores, so it
  is fully compilable under `smpStores`; §4.4 is about what happens when it
  is not.

### 3.2 Idle: WFI park vs busy spin (4 harts, one 1 s CLINT deadline)

The metric is host CPU milliseconds for the whole run (worker spawn
included), not guest throughput.

| variant           | best ms | host cpu ms |
| ----------------- | ------: | ----------: |
| 4 harts wfi-park  |  1060.6 |         955 |
| 4 harts spin-wait |  1055.9 |        2068 |

- Both variants wait the same wall-clock second (deadline precision: wake
  within ~60 ms of the 1 s mark, dominated by the 65 536-instruction chunk
  tick). Parking costs **2.2× less host CPU** than spinning — and the park
  figure is dominated by the one-off spawn/setup of four workers (~1 s CPU);
  a hart parked for 10 s would add ~0 to it while the spin would add ~20 s.
  The KPI's "_no spin_" property holds; the exact idle-CPU number for a
  long-lived pool is a follow-up.
- Under the interpreted tier the park retired **76 instructions total**
  across four harts for the whole second; the spin retired 9.7 M.

### 3.3 AMO contention (300 000 `amoadd.w` per hart on one shared counter)

| variant | best ms | median MIPS | vs ref | counter   |
| ------- | ------: | ----------: | -----: | --------- |
| 1 hart  |   264.3 |         3.9 |  x1.00 | 300 000   |
| 2 harts |   420.8 |         5.2 |  x1.34 | 600 000   |
| 4 harts |   975.8 |         4.7 |  x1.22 | 1 200 000 |

Every counter lands exactly — guest AMO maps to `i32.atomic.rmw` and the
channel's reservation bookkeeping survives the races. Throughput does **not**
scale: every write takes the channel lock (ADR-0004 measured an atomic RMW
at ≈33× a plain access single-threaded; here the lock serializes the harts).
This is the price of exactness in Phase 0 and the reason the control-page
channel (§4.4, §6) exists as a follow-up.

### 3.4 Memory model (litmus)

Forbidden outcomes observed, out of the iterations shown:

| shape       | tier   | iterations | (0,0) SB-fence | (1,0) MP-fence |
| ----------- | ------ | ---------: | -------------: | -------------: |
| SB + fences | interp |     50 000 |              0 |                |
| MP + fences | interp |     50 000 |                |              0 |
| SB + fences | JIT    |      2 000 |              0 |                |
| MP + fences | JIT    |      2 000 |                |              0 |

The unfenced shapes are run as observation-only tests (5 000 iterations):
their weak outcomes are RVWMO-allowed and host-dependent — x86-TSO cannot
exhibit them, so asserting anything about them would be asserting about the
host. The fenced shapes are the assertion: with `fence` between the racing
accesses, SB `(0,0)` and MP `(1,0)` are forbidden by the model, and they are
never observed in either tier, tens of thousands of times. **This validates
the claim "our fenced behaviour refines RVWMO", not full RVWMO conformance**
— a conformance suite would need a host that can exhibit weak outcomes, or
a simulator.

### 3.5 JIT under SMP

- `smpStores` (§2.4) is pinned by tests: with `jit: true` every hart reports
  `regionsCompiled > 0` and the same checksum as the interpreter; with
  `jit: false`, zero regions. Guest atomics under the JIT land the AMO
  counters and the LR/SC lock exactly (4 harts × 64).
- Litmus under the JIT keeps the fenced outcomes forbidden (§3.4).
- Artifact worth knowing: a compiled wait loop spins at JIT speed against
  the other hart's host-stepped stores, so a JIT litmus iteration retires
  ~50–100 K instructions where the interpreted one retires ~800 — wall time
  is identical (~0.5 ms). Guest code that spins on shared flags pays this in
  `minstret`; it is a property of spinning, not of the model.

## 4. Findings

### 4.1 GO, with the conditions in the header

Everything the ROADMAP listed for Spike B works on Node/V8: shared memory,
shared CLINT, cross-hart IPI, timer wake from park, atomics, memory-model
litmus, JIT tier under SMP. The conditions (host-stepped stores, 2-vCPU
evidence, Node-only) are the honest boundaries of that GO.

### 4.2 The channel lock is exact and does not scale — by design, for now

§3.3 is the spike's uncomfortable number: AMO-heavy code gains 34% from a
second hart and then goes backwards. The lock also wraps every plain store
in the interpreter, so any write-heavy guest workload inherits it. Phase 0
chose exactness (a wrong LR/SC is a data-corruption bug in Debian) over
speed, and measured the cost instead of hand-waving it.

### 4.3 Parking works, and spawn is the floor

§3.2: `Atomics.wait` parking delivers the no-spin property with correct
deadline wake-ups. The number that surprised us is the floor: starting four
Node workers costs ~1 s of CPU, which dominates a 1 s park. Long-lived
worker pools (start once, park across requests) are therefore not an
optimisation, they are the only way the idle KPI looks as good as it should.

### 4.4 Compiled stores need the channel inside the guest's reach

`smpStores` keeps correctness by single-stepping stores — fine for ALU-bound
work (§3.1: full JIT wins), wrong-shaped for memory-bound SMP. The principled
fix is the **control-page channel**: reservation/channel state in the
control page after guest RAM (guest stores to it already trap, ADR-0004),
where compiled code could invalidate reservations with `i32.atomic.rmw`
instead of exiting. That is a follow-up, not a blocker: it is only worth
doing if a real workload (§6) shows stores are the bottleneck.

### 4.5 `fence` had to become a real instruction

Before this spike, plain `fence` retired as a no-op in both tiers. The
litmus suite gave the counterfactual teeth: without a host-side full barrier
(`onFence`'s seqcst RMW), the fenced shapes would lean on the store lock
alone — which compiled stores do not take. Making `fence` a host single-step
in both tiers is what keeps §3.4's "under the JIT" rows true.

### 4.6 What the spike did not measure

- **In a browser.** `host/src/smp.ts` (Web Workers + the same channel/CLINT)
  is unit-tested in Node, but no number here came from a page. Chromium,
  Firefox and WebKit need the same suite before browser SMP is a claim.
- **More than two cores.** Every scaling conclusion beyond "saturates at the
  core count" needs a ≥ 4-core host; the KPI row is deliberately left
  unproven (§3.1).
- **Weak outcomes.** x86-TSO cannot exhibit them; the unfenced litmus rows
  are harness checks, not model evidence (§3.4).
- **Real parallel workloads.** `make -j` needs a booted guest with a
  filesystem — Phase 1. The scaling workload is the shape of that work, not
  the work.
- **Long-horizon idle.** The park number is a 1 s window with spawn inside
  it (§3.2); a pool over minutes was not measured.
- **QEMU comparison.** No QEMU in the sandbox (Spike A's standing caveat).

## 5. Decisions this spike feeds

| ADR                         | Input from this spike                                                                                                                                                                                                 |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0004 (guest RAM model)  | **Confirmed and costed.** One shared RAM + shared CLINT + channel works; every write serialized through the channel is exact and ~does not scale (§3.3). Control-page channel promoted from idea to follow-up (§4.4). |
| ADR-0002 (tiered execution) | **Extended.** The JIT runs under SMP with `smpStores`: blocks end before stores/AMOs, loads and ALU compile (§2.4, §3.5). Tiering remains mandatory — 2.3× single-hart even with host-stepped stores (§3.1).          |
| ROADMAP §4 (SMP KPI)        | Measured on 2 vCPUs: 0.75×/core at 2 harts with ±17% sample spread — **inconclusive, needs ≥ 4 cores** (§3.1).                                                                                                        |

## 6. Follow-ups

- [ ] Control-page channel: reservations (and ideally the write lock) in the
      control page so compiled stores participate — then re-run §3.3.
- [ ] Run the smp suite in a real browser (`host/src/smp.ts` path) under
      COOP/COEP; compare against the Node numbers.
- [ ] Re-measure scaling on a ≥ 4-core host and close the 0.8×/core KPI.
- [ ] Long-lived worker pool: amortise spawn, measure idle CPU over minutes.
- [ ] Weak-outcome observation on a weak host or simulator; add IRIW and
      dependency-ordering shapes to the litmus set.
- [ ] `bench:gate` baseline for the `smp` suite once a stable host exists
      (this box's spread is wider than the gate's tolerance).

## 7. Reproducing

```sh
npm install
npm test                                   # 506 tests, incl. litmus + shared CLINT
npm run spike -- b                         # the suite tagged for Spike B (~70 s)
npm run bench:record -- --suite smp        # rewrite benchmarks/results/*.json
npm run bench -- --suite smp --reps 1 --min-sample-ms 0   # quick look (~30 s)
```

Raw samples (every repetition, not just the best) are in
`benchmarks/results/20261222T184358Z-d2fe094-smp.json`; the tables above are
the `best`/`median` fields of that file. Result files are a history, not a
cache: a re-run on a busier box will move the absolutes — the rankings and
the forbidden-outcome zeros are the claims that must survive.
