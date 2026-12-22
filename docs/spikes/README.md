# Spikes

Phase 0 exists to kill the biggest risks before building the real thing
(ROADMAP §5). Each spike is a _question with a budget_, not a feature: it ends
in a go/no-go, a set of numbers, and amendments to one or more ADRs. Code written
for a spike is production code where it survives — the JIT that Spike A produced
is `core/src/jit`, not a throwaway — and is deleted where it does not.

| Spike                                       | Question                                                                                  | Settles                      | Status                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------ |
| [**A — JIT feasibility**](spike-a-jit.md)   | Can hot guest code be translated to Wasm fast enough, and correctly?                      | ADR-0001/0002/0003/0004/0013 | **done — GO**                                                                  |
| [**B — SMP**](spike-b-smp.md)               | Do N vCPU workers on one shared memory scale, and do guest atomics map onto Wasm atomics? | ADR-0004, ADR-0002           | **done — NO-GO for current scaling; mechanisms pass**                          |
| [**C — Storage**](spike-c-storage.md)       | Is OPFS fast and durable enough to be a block device?                                     | ADR-0005                     | **done — mechanisms pass; performance/durability NO-GO**                       |
| [**D — Display + GPU**](spike-d-display.md) | Which GPU path, and what does scanout cost?                                               | ADR-0007, ADR-0009           | **partial — host mechanisms pass; 60 FPS/latency/guest GPU paths unqualified** |
| [**E — Network**](spike-e-network.md)       | Which transport, and which user-space stack?                                              | ADR-0008                     | **partial — local transports pass; Direct Sockets/Wasm stacks/guest apt open** |
| F — Terminal                                | Can a WebGPU renderer hit the frame budget and Unicode?                                   | ADR-0009                     | not started                                                                    |

[Real-workload provisioning blocker](workload-provisioning.md): no genuine
CoreMark/Dhrystone/sysbench/fio/GCC/boot binary was available on the routes
checked. Those workload rows remain unqualified; synthetic suites are not substitutes.

## What a spike report must contain

Spike A is the template:

1. **The question**, quoted from the ROADMAP, with the KPI it is supposed to
   satisfy.
2. **What was built**, with file paths, so the code can be reviewed as part of
   the answer.
3. **Results** as tables of measured numbers, with the environment (runtime,
   engine, CPU count, OS) stated, because every number here is host-dependent.
4. **Findings**, including the ones that contradict the plan. Spike A's §4.5
   ("compiled code is not automatically better") and §4.2 ("the register file
   belongs in guest memory") both overturned assumptions the ROADMAP had already
   written down.
5. **What was _not_ measured**, explicitly. A spike that does not list its gaps
   gets read as a proof.
6. **Decisions it feeds**, per ADR.
7. **Follow-ups** as checkboxes, and **reproduction commands**.

Numbers in a spike report come from a committed result file under
`benchmarks/results/`, and the report names the file. A number that cannot be
reproduced by a committed command does not go in the report.

## Running the spikes

```sh
npm install
npm test                                  # all core, host, relay, harness and web tests
npm run spike -- a                        # the benchmark suites tagged for Spike A
npm run spike -- b                        # real Node workers; use bench:browser for Chromium
npm run spike -- c                        # memory-mock reference only, not OPFS evidence
npm run bench:browser -- --suite storage --reps 5 --scale 1
npm run bench:display -- --browser /path/to/chromium  # runtime flags: see Spike D
npm run bench:network -- --browser /path/to/chromium  # local echo only: see Spike E
npm run bench -- --all                    # every suite
npm run bench:record -- --all --baseline  # write results/ and refresh baselines/
npm run bench:gate -- --suite jit         # CI regression gate
npm run bench:browser -- --suite jit,wasm # same suites in a real browser (needs Chromium)
```

`npm run bench -- --help` lists every flag. Suites are registered in
`benchmarks/suites/index.ts`; a new spike adds a suite there and tags itself.

### Environment caveats that apply to every number in this directory

- Spike A's historical numbers are **Node/V8 on a 2-vCPU shared Linux box**.
  Spikes B–E record clean Chromium 158 runs on a 2-CPU host; B also has a
  separate Node 22 run. Each report names its exact result files. Do not combine
  samples across hosts. Firefox and WebKit remain unmeasured.
- **Checkpoint history:** this branch reconstructs the cumulative spike worktree in a
  fresh clone after the earlier Git objects became unavailable. Original recording IDs
  such as `452f20b`, `d7203c2`, `7bc1e52`, and `82cf94d` remain historical provenance in
  the reports and JSON; they are not ancestors of the reconstructed commit. A recorded
  `dirty: false` describes the original recording worktree, not this PR's HEAD, and no
  historical timing has been relabelled as a new measurement.
- Chromium exercises the browser SMP, OPFS, display, and local transport mechanisms.
  These are not end-to-end guest proofs. Browser availability, WebGPU, persistence,
  Direct Sockets and quota capability still vary by engine, context and user consent,
  so every later spike records its own capability probe rather than inferring
  support from Chromium.
- **No RISC-V toolchain, no QEMU**, so `riscv-tests`, `riscv-arch-test` and the
  QEMU-TCG differential oracle are CI-only. Local correctness is differential
  against our own interpreter plus an independent model of each workload.
- **Memory64 validates but does not run** in Node 22, which is why ADR-0004 does
  not use it.
- Timing on a shared 2-vCPU box is noisy: the synchronous harness normally keeps
  sampling until the fastest sample is at least 20 ms (up to 25 repetitions).
  Async worker/OPFS recordings use explicit repetitions and retain per-sample
  metadata and spread. Quick smoke runs and a single short measurement are not
  KPI evidence.
