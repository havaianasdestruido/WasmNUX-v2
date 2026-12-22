# Spike B: SMP

**Status: complete — NO-GO for the current scaling design; GO for the correctness and idle-wakeup mechanisms.**

## 1. Question and KPI

ROADMAP §5 asks for “N vCPU workers on shared memory; guest atomics (LR/SC, AMO)
↔ Wasm atomics; memory-model validation; `Atomics.wait` for idle (no spin)”.
The KPI is **≥0.8× per core** (stretch ≥0.9×) on parallel workloads up to eight
vCPUs. This spike tested the implementation, not a simulated worker pool.

For the fixed per-hart work in the private-AMO case, the tables define:

```text
per-core efficiency = one-hart median wall time / N-hart median wall time
total speedup       = N × per-core efficiency
```

## 2. What was built

- `core/src/smp/runtime.ts`, `host/src/smp.ts`: real Node and browser workers,
  one shared `WebAssembly.Memory`, shared reservation channel and shared CLINT.
- `core/src/devices/shared-clint.ts`: atomic `mtime`, `mtimecmp` and per-hart
  `msip`; MSIP and timer transitions ping the target hart's wait gate.
- `core/src/machine/machine.ts`: WFI parks in `Atomics.wait`, with a bounded
  timer timeout and a generation re-check that avoids lost wakeups.
- `core/src/jit/{cfg,codegen,engine}.ts`: arithmetic/control-flow JIT for SMP.
  Every load, store, LR/SC and AMO stays on the coordinated interpreter path;
  generated stores cannot be allowed to bypass remote reservation invalidation.
- `core/src/smp/programs.ts`: contended/private AMO, LR/SC lock, release/acquire
  message passing, hart-ID and WFI/IPI guest programs. Private counters have a
  64-byte stride, so the scaling case does not intentionally false-share.
- `benchmarks/suites/smp.ts` and `benchmarks/src/async-harness.ts`: repeatable
  worker measurements in the existing JSON result format.

## 3. Environment and evidence

Both runs used Linux x64, 2 logical CPUs and 3940 MiB reported RAM. Each variant
had one untimed warm-up and five recorded samples. Timing is the maximum
per-worker `Machine.run()` wall time, excluding controller worker startup;
controller time is retained in the JSON. Node was 22.22.3. Chromium was
158.0.8127.0, headless, cross-origin isolated.

- Node: [`benchmarks/results/20261220T161906Z-452f20b-smp.json`](../../benchmarks/results/20261220T161906Z-452f20b-smp.json),
  clean commit `452f20bbf307c2c426234ae315c3a3082fefd44a`.
- Chromium: [`benchmarks/results/20261220-spike-b-chromium.json`](../../benchmarks/results/20261220-spike-b-chromium.json),
  clean commit `b1be0480bf1da2cbfa365c6b9f69696acb965c76` (the following
  commit contains only the Node JSON above; executable code is identical).

### Private AMO scaling (4096 iterations per hart)

| Harts | Node median ms | Node efficiency | Chromium median ms | Chromium efficiency | KPI ≥0.8  |
| ----: | -------------: | --------------: | -----------------: | ------------------: | :-------: |
|     1 |         17.099 |           1.000 |              7.215 |               1.000 | reference |
|     2 |         31.207 |           0.548 |             12.725 |               0.567 | **fail**  |
|     4 |         63.050 |           0.271 |             23.520 |               0.307 | **fail**  |
|     8 |        140.209 |           0.122 |             63.160 |               0.114 | **fail**  |

The corresponding total speedups at two harts are only 1.10× (Node) and 1.13×
(Chromium), despite two logical CPUs. Eight-hart total throughput is below the
one-hart baseline in both runtimes.

### Other measurements

| Case                                     |        Node median |    Chromium median | Interpretation                                  |
| ---------------------------------------- | -----------------: | -----------------: | ----------------------------------------------- |
| Contended AMO, 1 → 4 harts               | 17.035 → 68.726 ms |  6.515 → 26.035 ms | Total speedup 0.99× / 1.00×; no scaling         |
| Safe JIT SMP, 2 harts, interpreter → JIT | 31.500 → 41.469 ms | 12.390 → 21.460 ms | JIT throughput ratio 0.76× / 0.58×              |
| WFI → shared MSIP                        |          12.145 ms |           3.755 ms | Handler ran and returned `0x42` in every sample |

The last Node/Chromium samples recorded 9.487/2.580 ms inside WFI respectively;
these are last-sample diagnostics, not medians. The final JIT samples executed
128 compiled guest instructions per run and produced the same counters and
retirement totals as the interpreter. Node's shared-runner dispersion was high;
all raw samples are retained rather than hidden by a best-only table.

## 4. Findings

1. **The single global write lock is the scaling blocker.** It serializes AMOs
   even when addresses are 64 bytes apart. Private-cache-line placement cannot
   fix a global host lock. The current design therefore misses the KPI by a
   wide margin; this is a NO-GO, not a tuning opportunity to hide with noise.
2. **Direct generated SMP stores are unsafe.** Wasm atomic RMW alone does not
   invalidate another hart's LR reservation. The correctness-first JIT keeps
   all memory operations on the host path and is slower than interpretation on
   this memory-heavy microbenchmark.
3. **Shared idle wakeup works.** Timer and MSIP state have one shared owner,
   wait gates have generations, and WFI sleeps instead of spinning. Spurious
   wakeup is treated as permitted WFI behavior.
4. **Targeted litmus tests pass.** AMO/LRSC counters, ABA invalidation and the
   release/acquire message-passing test pass in Node and Chromium. This is
   evidence for those tests, not a proof of the whole RVWMO specification.

## 5. What was not measured

- No `make -j`, Linux scheduler, cache-coherent DMA, shared PLIC/UART or full
  system workload; no bootable guest exists at this checkpoint.
- No exhaustive RVWMO/riscv-arch-test conformance proof and no formal memory
  model verification.
- No direct-Wasm-guest-atomic SMP implementation or performance claim.
- No Firefox/WebKit results and no hardware other than the stated 2-CPU host.

## 6. Decisions fed

- **ADR-0004:** retain one shared Wasm memory and real atomics, but reject the
  global-write-lock implementation as the scalable SMP design.
- **ADR-0002:** uniprocessor JIT evidence is unchanged. SMP JIT is
  correctness-first and host-mediated for memory; direct memory generation is
  not accepted by this spike.

## 7. Follow-ups (later performance/conformance phases)

- [ ] Replace the global write lock with per-address reservation generations
      and independent AMO paths; repeat this exact scaling suite.
- [ ] Design direct Wasm atomic code with explicit remote LR invalidation and
      differential LR/SC/ABA tests before enabling it.
- [ ] Run formal/targeted RVWMO conformance and real parallel guest workloads.
- [ ] Re-measure on multi-core CI runners, Firefox and WebKit.

## 8. Reproduce

```sh
npm ci
npm test
npm run spike -- b
npm run bench:record -- --suite smp --reps 5 --min-sample-ms 0
npm run bench:browser -- --suite smp --reps 5 --scale 1 --out browser-smp.json
# In this sandbox the browser was selected with WNX_BROWSER=/tmp/chromium.
```
