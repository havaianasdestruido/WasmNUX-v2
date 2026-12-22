# Spike B — SMP: shared memory, atomics, memory model, idle parking

## 1. The question

From [ROADMAP §5](../../ROADMAP.md):

> **Spike B: SMP.** N vCPU workers on shared memory; guest atomics (LR/SC, AMO)
> ↔ Wasm atomics; memory-model validation; `Atomics.wait` for idle (no spin)

and the KPI it must feed (ROADMAP §4):

| Area | Metric                                                   | Target                           |
| ---- | -------------------------------------------------------- | -------------------------------- |
| SMP  | Scaling on parallel workloads (`make -j`, up to 8 vCPUs) | ≥ 0.8× per core (stretch ≥ 0.9×) |

## 2. What was built

Everything below is production code that survives the spike (per the spike
rules in [README.md](README.md)):

| Path                                                  | Role in the spike                                                                                                                                                                      |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/src/smp/hart.ts`                                | run → park → wake loop: a hart that WFIs blocks instead of burning a worker; carries `wallMs` (engine time, spawn excluded).                                                           |
| `core/src/smp/channel.ts` (`park`)                    | per-hart gate in the channel header: `Atomics.wait` until the CLINT deadline, consuming the notification.                                                                              |
| `core/src/devices/clint.ts` (`timeToCompareMs`)       | projects the next `mtimecmp` deadline so the park is bounded by real time.                                                                                                             |
| `core/src/machine/machine.ts` (`idleWaitMs`, `wake`)  | clamped park timeout (≤ 500 ms so other harts' traffic is never starved) and wake: tick + refresh + deliver.                                                                           |
| `core/src/cpu/interp.ts` (MRET)                       | **bug fix**: MRET now restores `mstatus.MIE ← MPIE`. Without it the first trap masks interrupts forever (see §4.7).                                                                    |
| `core/src/smp/programs.ts`                            | `wfiTimerProgram` (repeated WFI/timer IRQ), `spinTimerProgram` (busy-wait control), `litmus{Mp,AtomicMp,Sb}Program` + `readHistogram`, `parallelComputeProgram` (the `make -j` shape). |
| `core/test/idle.test.ts`                              | deadline honoured + host-CPU assertion (parked vs spin, 1.5 s window).                                                                                                                 |
| `core/test/rvwmo.test.ts`                             | MP / atomic-MP / SB litmus, 10 000 rounds each, histogram checked.                                                                                                                     |
| `benchmarks/suites/smp.ts`                            | suite tagged `B`: `parallel-compute`, `shared-counter`, `lrsc-contention`, `idle-park`, `store-hooks`.                                                                                 |
| `benchmarks/src/{types,harness,cli,browser-entry}.ts` | `Variant.run()` may return a Promise; spike filter that matches nothing now fails instead of running `--all`; report ratios honour `lowerIsBetter`.                                    |
| `host/src/index.ts`                                   | re-exports `runSmp` + result types for Node-side consumers.                                                                                                                            |

Pre-existing from the earlier experimental SMP work and exercised by this
spike: `core/src/smp/{runtime,options,worker,types}.ts`, `host/src/smp.ts`
(`runBrowserSmp`), `core/test/smp.test.ts`.

## 3. Results

**Environment** (from the result file's `env` block): Node 22.22.3, V8,
linux/x64, **2 vCPU**, 3940 MB RAM, commit `56a9515` (dirty tree at record
time). All numbers below come from the committed file

```
benchmarks/results/20261220T173611Z-56a9515-smp.json
```

and are reproducible with `npm run bench:record -- --suite smp`. `median MIPS`
is aggregate guest instructions over engine wall time (worker spawn excluded;
spawn costs 118–365 ms per run and is recorded as `stats.spawnMs`).

### 3.1 Parallel scaling — the KPI case (`parallel-compute`)

Each hart runs 1 M rounds of pure register ALU (no shared memory) and touches
the shared word once at the end — the `make -j` shape.

| harts | median MIPS | vs 1 hart | host CPU ms | median wall ms |
| ----- | ----------: | --------: | ----------: | -------------: |
| 1     |        36.4 |     ×1.00 |         381 |          192.4 |
| 2     |        74.6 | **×2.05** |         714 |          187.8 |
| 4     |        72.4 |     ×1.99 |        1484 |          386.8 |

**2 harts = 1.02× per core — the ≥ 0.8× KPI is met** on this 2-vCPU box.
4 harts saturate the two physical cores (×1.99 aggregate, expected).

### 3.2 Contended atomics — the single-lock ceiling (`shared-counter`)

Every iteration of every hart is an `amoadd.w` against one word, each one
funnelling through the channel's single CAS lock.

| harts | median MIPS | vs 1 hart | host CPU ms |
| ----- | ----------: | --------: | ----------: |
| 1     |        16.4 |     ×1.00 |         361 |
| 2     |         9.2 |     ×0.56 |        1472 |
| 4     |         7.3 |     ×0.44 |        3895 |

### 3.3 LR/SC lock handoff (`lrsc-contention`)

Judged by **completed critical sections per ms** (spin re-executes on
contention, so instruction counts inflate): 10 000 sections per hart.

| harts | sections/ms | vs 1 hart | median wall ms |
| ----- | ----------: | --------: | -------------: |
| 1     |      273.34 |     ×1.00 |           30.2 |
| 2     |      218.37 |     ×0.80 |           83.8 |
| 4     |      198.33 |     ×0.73 |          238.5 |

### 3.4 Idle parking vs busy-wait (`idle-park`)

One hart WFIs until a 1.5 s CLINT deadline (repeated timer interrupts);
the control spins on the same deadline. Metric: **host CPU ms**
(`process.cpuUsage` around the run).

| variant                       | host CPU ms | wall ms | guest instructions |
| ----------------------------- | ----------: | ------: | -----------------: |
| parked (WFI → `Atomics.wait`) |     **174** |  1500.3 |                 46 |
| busy-wait control             |    **1694** |  1500.1 |         30 015 493 |

Parking costs **9.7× less host CPU** (~90 % of a core returned to the host)
at identical wall time and a correct deadline.

### 3.5 Store-hook costs for a future JIT (`store-hooks`)

The three designs ADR-0007's paths imply, one million stores on shared
memory, compiled once per variant (instantiation excluded):

| design                     | ns/store | vs plain |
| -------------------------- | -------: | -------: |
| plain `i32.store`          |     0.31 |    ×1.00 |
| `i32.atomic.rmw.add`       |     9.62 |    ×0.03 |
| host import call per store |     4.31 |    ×0.07 |

### 3.6 Memory-model validation (`core/test/rvwmo.test.ts`)

| litmus                        | rounds | forbidden outcome                       | observed                       |
| ----------------------------- | -----: | --------------------------------------- | ------------------------------ |
| MP (plain store flag→payload) | 10 000 | reader sees flag without payload (`01`) | never — bucket `00`/`10` only  |
| MP with `amoswap.w` publish   | 10 000 | same                                    | never                          |
| SB (store buffering)          | 10 000 | `11` (both loads see the other's store) | never — buckets `00`/`01`/`10` |

Each run asserts the histogram sums to the round count, so a dead hart cannot
pass. Suite: `npm test` → **488/488 green** (includes 5 new Spike B tests).

## 4. Findings

1. **The SMP KPI is met for parallel workloads**: ×2.05 at 2 harts on 2
   vCPUs (1.02× per core, target 0.8×). Guest atomics map onto Wasm atomics
   correctly, and independent compute scales until the physical cores run out.
2. **The single-lock channel design does not scale under contention.**
   Contended AMOs _lose_ throughput with more harts (×0.56 at 2), and LR/SC
   handoff declines ~28 % from 1→4 harts. This is the spike's negative result:
   Phase 1 boot workloads (mostly independent compute + occasional sync) are
   fine, but a lock redesign — per-hart ownership, lock-free ring buffers, or
   sharded counters — is required before contended-atomic workloads can meet
   any scaling claim. The ROADMAP KPI row must be read against
   `parallel-compute`, not `shared-counter`.
3. **`Atomics.wait` idle parking is a clear GO**: 174 vs 1694 host CPU ms
   over the same 1.5 s, deadline honoured to the millisecond, no spin. A
   parked hart costs nothing to the host; this is what makes >2 vCPUs
   affordable in a tab.
4. **MRET was broken** (finding §4.7 of the report rules: findings that
   contradict the plan): the interpreter never restored `mstatus.MIE`, so
   every guest took exactly one interrupt. Single-trap tests never noticed;
   the repeated-WFI program exposed it. Fixed with a regression test —
   the spike found a real correctness bug, not just performance numbers.
5. **RVWMO validation is green but bounded**: our channel + Wasm-atomic
   implementation never produced a forbidden outcome in 30 000 litmus rounds.
   This validates _our implementation against the model_, not the model
   against hardware (§5).
6. **JIT-under-SMP was not built.** `runner()` deliberately forces the
   interpreter when `smp` or `mmu` is active. Instead of a partial JIT-SMP
   port, the spike priced the per-store overhead each ADR-0007 design would
   pay (§3.5): an atomic RMW is ~31× a plain store, a host import call ~14×.
   Any store-hook design that instruments every store in the JIT's hot path
   must beat the import-call number or JIT+SMP will regress below the
   interpreter on shared-memory workloads.
7. **Noise caveat**: lrsc samples spread up to 50 % on this shared 2-vCPU
   box; the direction of every trend above is consistent across repeated
   recordings, but single-sample deltas under ~20 % are not evidence.

## 5. What was _not_ measured

- **JIT under SMP** — out of scope by design (§4.6); only the store-hook
  prices exist. A JIT that keeps harts in wasm code with per-hart registers
  while others park remains unproven.
- **8 vCPUs** — the box has 2. The 4-hart rows oversubscribe; nothing above
  extrapolates to 8.
- **Browser (Chromium/Firefox) SMP end to end** — `runBrowserSmp` and the
  cross-origin-isolated worker path exist and are unit-tested, but this
  spike's numbers are Node-only. Browser re-measurement is a follow-up.
- **Memory model against real hardware or other Wasm engines** — litmus runs
  only on our interpreter. V8/SpiderMonkey/JSC and real ARM/RISC-V weak
  memory were not exercised.
- **A real `make -j`** — `parallel-compute` is a synthetic ALU proxy; no
  actual compilation workload ran.
- **MMU + SMP together**, WFI under JIT, RV64, and S-mode — none exist yet.
- **The MRET fix against `riscv-tests`/QEMU** — no QEMU or RISC-V toolchain
  in this environment; the fix is covered by our own tests only.

## 6. Decisions it feeds

| ADR        | Decision                                                                                                                                                                            |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0004   | **GO** as written: shared `WebAssembly.Memory` + threads works; atomics and `Atomics.wait` behave; litmus green. Contention ceiling is a _channel_ issue, not a memory-model issue. |
| ADR-0002   | Interpreter SMP is viable for Phase 1 (parallel KPI met). JIT-under-SMP stays deferred; store-hook prices (§3.5) are the budget any future design must beat.                        |
| ADR-0007   | Evidence for the store-hook dimension of paths B/C/D: per-store instrumentation costs 4–10 ns — path choice must account for it.                                                    |
| ROADMAP §4 | SMP KPI row: **meets ≥ 0.8× per core** on parallel workloads (measured 1.02× at 2 vCPUs); annotate that contended-atomic workloads need a lock redesign first.                      |

## 7. Follow-ups

- [ ] Re-measure `smp` suite in Chromium (`WNX_BROWSER=… npm run bench:browser -- --suite smp` — needs the browser entry to import the suite; currently Node-only) under `crossOriginIsolated`.
- [ ] Lock redesign spike: per-hart ownership / sharded counters vs the single CAS lock, re-run `shared-counter` + `lrsc-contention`.
- [ ] JIT-under-SMP prototype using the §3.5 store-hook budget (post-Phase-0).
- [ ] Run the RVWMO litmus in at least one other Wasm engine (browser) to validate the model, not just our channel.
- [ ] Add `riscv-tests` MRET/interrupt coverage to CI once the QEMU oracle exists (Spike A follow-up).
- [ ] Extend `parallel-compute` to a real `make -j`-derived workload when a RISC-V toolchain is available.

## Reproduction

```sh
npm install
npm test                                   # 488 tests incl. idle + RVWMO litmus
npm run spike -- b                         # the suite tagged for Spike B (~60 s)
npm run bench:record -- --suite smp        # rewrite benchmarks/results/*-smp.json
npm run report -- --md --out docs/kpi/latest.md
```

Result file: `benchmarks/results/20261220T173611Z-56a9515-smp.json`.
