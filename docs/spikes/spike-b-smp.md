# Spike B: SMP on worker threads

**Status: GO, with one recorded reservation.** N vCPU workers on one shared
`WebAssembly.Memory` run correct SMP guest code: zero RVWMO-forbidden outcomes
across nine litmus tests on both tiers, WFI parks on `Atomics.wait` burning
~2% of a core while a timer fires, and guest AMOs map onto Wasm atomics with
the interpreter's global lock as the correctness oracle. The reservation: the
first LR/SC stress run **found a real lost-update bug** (1–2 runs in 60 at four
harts), which is fixed by keeping LR/SC pairs in the interpreter until the two
reservation mechanisms are unified — LR/SC-heavy code is therefore not faster
under the JIT today, and does not have to be for the KPI.

- Date: 2026-12-20
- Commit: `fa1ee19` (branch `arena/c873613f-wasmnux-v2`)
- Host: Node 22.22.3 (V8), linux/x64, 2 vCPUs, 3.8 GB — a shared CI-class box
- Code: `core/src/smp/{runtime,hart,channel,programs,litmus,options,types}.ts`,
  `host/src/smp.ts`, `core/src/machine/{machine,memory}.ts` (WFI parking,
  control pages, `onFence`), `core/src/jit/{cfg,codegen,engine}.ts`, WFI/CLINT
  in `core/src/machine/clint.ts`
- Tests: `core/test/{smp-jit,rvwmo,wfi-park,fence-encode}.test.ts` — the suite
  is 513 tests / 31 files in total
- Benchmarks: `benchmarks/suites/smp.ts`, results in
  [`benchmarks/results/20261220T185432Z-fa1ee19-smp.json`](../../benchmarks/results/20261220T185432Z-fa1ee19-smp.json)
  (every number below comes from that file)

---

## 1. The question

ROADMAP §5 Phase 0, Spike B: _"Do N vCPU workers on one shared memory scale,
and do guest atomics map onto Wasm atomics?"_ (settles ADR-0004, informs
ADR-0002), plus the three sub-items the ROADMAP lists for SMP:

1. **JIT SMP** — does the region JIT execute shared-memory guest code, and is
   it faster than the interpreter?
2. **Idle parking** — can a WFI'd vCPU sleep on `Atomics.wait` instead of
   burning a core or stopping the worker?
3. **RVWMO validation** — does the emulator ever exhibit an outcome the RISC-V
   memory model forbids?

"Scale" has to be read against this host: **2 vCPUs**, so 4- and 8-hart runs
are oversubscribed by construction. The spike measures correctness first and
throughput second, and separates the two with an explicit worker-startup
floor (§3.1).

## 2. What was built

- **SMP runtime** (`core/src/smp/runtime.ts`, `hart.ts`): one worker thread
  per hart over one `SharedArrayBuffer`-backed `WebAssembly.Memory`, a shared
  `SmpChannel` (global write lock + LR/SC reservation + sense-reversing
  gates), and a **shared CLINT** (`msip`/`mtimecmp` in a SAB) so a cross-hart
  IPI or a moved `mtimecmp` wakes a parked hart.
- **WFI parking** (`core/src/machine/machine.ts`): `onIdle` parks on
  `Atomics.wait` in ≤100 ms slices, re-checking the interrupt pending state
  each wake; no wake source at all still stops with reason `idle`
  (pre-Spike-B behaviour preserved). Single-hart machines park on a private
  cell; SMP harts park on the channel gate and are woken by
  `wakeHart` (msip write, `mtimecmp` change, gate flip).
- **JIT SMP** (`core/src/jit/*`): `runner()` no longer forces the
  interpreter when an SMP channel is attached — shared RAM means the engine
  already emits Wasm atomics for the A extension. Register files in Wasm
  globals (trap bounds) or in a per-hart **control page**
  (`smpMemoryRegalloc`, `controlPageIndex = hartId`). `SmpHartResult` carries
  `jitInstructions`/`regionsCompiled` so a run can prove the JIT engaged.
- **Real FENCE** (`core/src/cpu/{asm,encoding,interp}.ts`,
  `core/src/machine/machine.ts`): the assembler now encodes
  `fm|pred|succ` properly (bare `fence` = `iorw,iorw`, operand form parsed);
  FENCE is a slow-path instruction whose host single-step runs
  `Machine.onFence` — a sequentially consistent RMW on a private cell when the
  memory is shared (LOCK-prefixed add on x86, release+acquire on ARM).
- **RVWMO litmus suite** (`core/src/smp/litmus.ts`): nine classic tests as
  real guest code — assembled by our assembler, executed by interpreter or JIT
  on 2 or 4 workers — with outcome histograms read back from guest RAM and
  checked against the outcomes RVWMO forbids for each program.
- **Bench suite** (`benchmarks/suites/smp.ts`, suite id `smp`, tag `B`):
  worker-startup floor, AMO counter and LR/SC spinlock at 2/4/8 harts × three
  tiers, all nine litmuses × two tiers, WFI-park vs busy-wait baseline, and
  fence cost. `verify()` runs a differential before any timing.

## 3. Results

Environment for every table: Node 22.22.3 (V8 12.x), linux/x64, 2 shared
vCPUs, 3.8 GB RAM; best-of ≥5 samples (up to 25, each ≥20 ms) from
`npm run bench:record -- --suite smp`; committed as
`benchmarks/results/20261220T185432Z-fa1ee19-smp.json`.

### 3.1 Worker startup is the floor under every SMP number

Empty program, same tiers, wall ms (lower is better):

| harts | interpreter | jit globals/trap | jit memory/inline |
| ----: | ----------: | ---------------: | ----------------: |
|     2 |       192.3 |            191.9 |             179.3 |
|     4 |       388.5 |            398.5 |             413.3 |
|     8 |       866.8 |            843.1 |             822.2 |

≈ **105 ms per hart** of spawn + Wasm instantiate before any guest code runs.
At this size the AMO counter's own work is milliseconds — the raw AMO wall
times in §3.2 mostly re-measure this floor, which is why the table also shows
startup-subtracted work time.

### 3.2 Scaling: AMO counter (1024 increments/hart) and LR/SC (512 sections/hart)

Wall ms, best sample; `work` = raw − same-tier startup floor from §3.1
(approximate: separate runs, ±10–15% sample spread):

|  case | harts | interpreter | jit g/t | jit m/i | interp work | jit g/t work |
| ----: | ----: | ----------: | ------: | ------: | ----------: | -----------: |
|   AMO |     2 |       199.6 |   196.7 |   195.4 |          ~7 |           ~5 |
|   AMO |     4 |       455.3 |   421.9 |   429.5 |         ~56 |          ~23 |
|   AMO |     8 |       871.7 |   836.2 |   821.5 |          ~5 |          ~-7 |
| LR/SC |     2 |       212.7 |   228.5 |   222.3 |         ~20 |          ~37 |
| LR/SC |     4 |       470.5 |   507.7 |   494.3 |         ~71 |         ~109 |
| LR/SC |     8 |       984.9 |  1003.7 |  1005.2 |        ~118 |         ~137 |

- AMO counter: identical retired counts on all three tiers (6154 / 12308 /
  24616 = `iters × harts + prologue`), so the tiers do equivalent work; at
  x4 the JIT's contended work is ~2.4× faster than the interpreter's global
  write lock, at x2/x8 the difference is inside the startup noise.
- LR/SC: **the JIT variants are 5–8% slower than the interpreter** — the
  recorded cost of §4.4 (pairs execute in the interpreter, one host round-trip
  per `lr`/`sc`, plus tier-down). Instruction counts are not comparable
  across tiers here (SC retry storms vary with timing); the suite reports wall
  ms for this reason.

### 3.3 RVWMO litmus: zero forbidden outcomes

`violations` is the count of observed outcomes RVWMO forbids for that
program — **0 in all 18 runs** (nine programs × two tiers; `verify()` and the
suite both refuse to record otherwise). Rounds = 2000/program (IRIW: 100),
best sample:

| litmus       | forbidden idx | interp rounds/s | jit rounds/s | jit vs ref |
| ------------ | ------------: | --------------: | -----------: | ---------: |
| sb (control) |          none |            7227 |     **9384** |  **×1.30** |
| sb-fence     |           {0} |            7047 |         5753 |      ×0.82 |
| sb-atomic    |           {0} |            7205 |         5586 |      ×0.78 |
| mp           |          none |            6161 |         5216 |      ×0.85 |
| mp-fence     |           {2} |            6201 |         5412 |      ×0.87 |
| lb           |          none |            7422 |         5577 |      ×0.75 |
| lb-fence     |           {3} |            7228 |         5638 |      ×0.78 |
| corr         |           {2} |            7346 |         5724 |      ×0.78 |
| iriw         |        {5,10} |              47 |           45 |      ×0.95 |

- The unfenced **SB control exhibits (0,0)** under the JIT (16% of outcomes
  in dedicated runs) — the harness can see weak behaviour, so the
  forbidden-outcome zeros are meaningful. The control runs with an
  atomic-only barrier: fence host-exits in the barrier stagger window entry
  past a store-buffer drain and hide (0,0) (measured: 0 in 80 000 rounds
  with the fenced barrier vs ~16% after).
- **IRIW is ~46 rounds/s on both tiers**: four harts, two barriers per round,
  two vCPUs — pure barrier ping-pong; the JIT retires 2.2 B spin-loop
  instructions to the interpreter's 75 M for the same wall time.
- Fenced programs are 15–25% **slower** under the JIT: every FENCE is a host
  round-trip (§4.3), two per barrier.

### 3.4 WFI parking vs busy-wait

| case               | variant     | wall ms | **host CPU ms** |
| ------------------ | ----------- | ------: | --------------: |
| timer WFI (150 ms) | interpreter |   145.6 |             9.4 |
| timer WFI (150 ms) | jit g/t     |   148.5 |         **2.5** |
| busy baseline      | interpreter |   171.5 |           201.1 |
| busy baseline      | jit g/t     |     6.6 |            10.3 |

A parked hart passes 148 ms of wall clock burning **2.5 ms of CPU (1.7%)** on
the JIT tier and 9.4 ms (6.4%) interpreted; the busy-wait baseline burns
~100% of a core (201 CPU ms / 171 wall ms). Parked runs retire 23
instructions; the busy baseline retires 6 000 005.

### 3.5 Fence cost

Identical 20 000-iteration loop, JIT tier: **0.323 ms without fences,
8.3 ms with one FENCE per iteration → ≈ 0.40 µs per FENCE** (host
round-trip + `Atomics.add` on the fence cell), a ×25.8 slowdown of that
loop.

## 4. Findings

### 4.1 Guest atomics map onto Wasm atomics — with the interpreter as oracle

AMO-counter results are bit-identical across tiers (cells and retire counts),
and the litmus histograms show zero RVWMO-forbidden outcomes under both the
interpreter's global-lock lowering and the JIT's `i32.atomic.rmw*` lowering.
The one place the mapping was **not** initially sound is §4.4.

### 4.2 "Scale" on this host means correctness at 8 harts, not throughput

With ~105 ms/hart of startup and 2 vCPUs, raw wall times at 8 harts are 95%
floor. The contended work that can be separated (AMO x4) shows the JIT's
atomics beating the interpreter's global lock ~2.4×, but a scaling curve
worthy of the KPI needs pre-warmed workers or longer runs — recorded as not
measured (§5).

### 4.3 FENCE was a no-op; it is now real, and it costs 0.4 µs

The litmus suite caught this immediately: fenced-SB (0,0) appeared under the
JIT because `fence` compiled to nothing and TSO alone does not forbid (0,0)
(that is exactly what `mfence` exists for on x86). FENCE now ends the block
and the host runs a real fence. The 0.4 µs cost is the reason barrier-heavy
litmus tests are slower under the JIT; inlining a `i32.atomic.rmw.add` fence
slot where a control page exists is the obvious optimisation (follow-up).

### 4.4 The LR/SC stress found a real bug: mixed reservation mechanisms

The first bench run failed its own assertion: `cell 1889 != 2048` at four
harts. Investigation (details in commit `fa1ee19`):

- A pure-JS mirror of the algorithm is clean (0/60, 80/80) once its own
  3-argument `compareExchange` bug is fixed — the platform is sound.
- The guest's plain-store unlock was replaced with `amoswap` (release
  semantics the pipeline does not guarantee for racing plain accesses —
  required on real weak hardware anyway); failures continued at the same
  rate, so that was necessary but not sufficient.
- A tier-split measurement showed "JIT" runs still execute 3–7% of
  instructions in the interpreter: **pairs split across tiers**. The JIT keeps
  reservations in per-hart control slots, the interpreter in the SMP channel,
  and the two never invalidate each other — JIT stores do not call
  `onWriteBegin/End`, so a channel reservation left by a spin-read can
  validate an SC while another hart holds the lock.

**Fix:** `lr.w`/`sc.w` join `fence.i`/CSR as interpreter slow-path — both
halves of a pair always use the one authoritative mechanism (the channel,
with its value check under the write lock). After the fix: **0/40 stress runs
lost updates** (was 1–2/60). The loop header gained a compilable `nop` so
regions do not collapse to null. Consequences: LR/SC-heavy code is 5–8%
slower under the JIT variants (§3.2), and the CodeRabbit regression test for
compiled LR/SC now exercises the interpreter path with a compiled prefix.

### 4.5 Parking works; the JIT parks better than the interpreter

`Atomics.wait` slices with a shared-CLINT wake keep CPU at 1.7% of wall
(JIT) — the interpreter's 9.4 ms is dispatch overhead around the park
boundary. The `idle` stop (no wake source) is preserved, so single-threaded
embedders see no behaviour change.

### 4.6 Barrier-shaped code favours the interpreter; uncontended atomics favour the JIT

The unfenced SB control is the JIT's best litmus (×1.30 — plain Wasm atomics
and in-region stores, no global lock); every program with FENCEs in its
barrier is 15–25% slower under the JIT. This is the same shape as Spike A's
"compiled code is not automatically better", now with a mechanism: **host
round-trips per fence**, not translation quality.

## 5. What was _not_ measured

- **Browser SMP.** Everything here is Node `worker_threads`; the browser
  runner (`host/src/smp.ts`) is wired and unit-tested but not benchmarked in
  Chromium/Firefox/WebKit (needs the browser harness + COOP/COEP page).
- **Scaling beyond 8 harts, or on >2 vCPUs.** The oversubscribed 8-hart numbers
  are correctness evidence, not a scaling curve. Pre-warmed workers (spawn once,
  run many) would separate startup from throughput.
- **Real kernel workloads** (futex ping-pong, `tbench`, kernel compile): the
  AMO/LR/SC shapes here are synthetic; guest.ts stand-ins remain the pattern
  until Phase 1.
- **A weak-memory host (ARM64).** FENCE lowering and atomics were reasoned
  about for ARM (release+acquire RMW) but only measured on x86. The unfenced
  control's atomic-only barrier additionally relies on engines not hoisting
  plain body accesses past SC atomics — true for V8 today, documented rather
  than proven.
- **Inline fence atomics** (the 0.4 µs/host-exit of §4.3 is the naive
  lowering), and **unified LR/SC reservations** so pairs can return to
  compiled code.
- **IRIW volume**: 100 rounds is enough to see violations (it would show), not
  enough to characterise rare-outcome rates.

## 6. Decisions it feeds

- **ADR-0004 (SMP execution: worker_threads + one shared Wasm memory)** —
  **confirmed GO.** Correct at 8 harts, zero RVWMO violations, parking and
  shared CLINT work. The startup floor is a property of `worker_threads`, not
  of the design; Phase 1 should keep workers warm.
- **ADR-0002 (region JIT)** — **confirmed with an amendment**: LR/SC stays
  interpreter-side until reservation mechanisms are unified (§4.4), and FENCE
  is a host round-trip until inlined (§4.3). Neither affects the CPU KPI's
  instruction-mix assumptions materially (LR/SC and FENCE are rare outside
  locks).
- **ADR-0004's lock strategy** — the interpreter's global write lock remains
  the correctness oracle for shared-memory ops; the JIT path is now
  differentially tested against it at 4 harts × 256–512 iterations in CI
  (`core/test/smp-jit.test.ts`).

## 7. Follow-ups and reproduction

- [ ] Unify LR/SC reservations (channel ⇄ control slots) so pairs can be
      compiled again; re-run the stress at ≥1000 runs/tier.
- [ ] Inline FENCE as `i32.atomic.rmw.add` on a control-page slot when a
      control page exists; keep the host round-trip only for trap-bounds
      configs.
- [ ] Pre-warmed worker pool to measure a real scaling curve (>2 vCPUs, 8+
      harts) and long-running kernel-shaped workloads.
- [ ] Browser-side SMP run of the `smp` suite (needs Chromium in CI).
- [ ] ARM64 host validation of `onFence` and the atomic-only control barrier.

```sh
npm test                                  # 513 tests, incl. smp-jit/rvwmo/wfi-park
npm run spike -- b                        # print the suite (no file written)
npm run bench:record -- --suite smp       # regenerate benchmarks/results/*-smp.json
npx tsx benchmarks/stress/lrsc.ts 60 512  # LR/SC lost-update stress, harts=4
npm run bench:gate -- --suite smp         # CI regression gate against baselines/
```
