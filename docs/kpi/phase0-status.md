# Phase 0 KPI status — measured numbers for every ROADMAP §4 row

Companion to [`latest.md`](latest.md) (generated benchmark tables). Every KPI
row gets either a **measured number with its committed result file** or an
explicit **not measurable in Phase 0** with the phase that owns it. Sources:
`docs/spikes/spike-{a..f}*.md` and `benchmarks/results/*.json`.

Environment for all numbers: 2-vCPU shared Linux box; browser rows in headless
Chrome 158 (SwiftShader for WebGPU); Node 22 otherwise. Best-of ≥ 5.

| Area        | Metric                                   | Target / stretch  | Phase 0 number                                                                                                                       | Status                                                                                        |
| ----------- | ---------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Startup     | Resume from snapshot (warm)              | ≤ 500 / 250 ms    | —                                                                                                                                    | **Phase 1**: needs a bootable guest to resume to a prompt                                     |
| Startup     | Cold boot to login                       | ≤ 5 / 3 s         | engine boot probe **0.0095 ms** (construct → UART banner → exit, `…T172335Z-f47d14d-standard.json`)                                  | Engine-side overhead measured; **guest boot = Phase 1**                                       |
| Startup     | First-visit bytes before first prompt    | ≤ 30 / 15 MB      | —                                                                                                                                    | **Phase 1** (image pipeline, Phase 2 lazy fetch)                                              |
| CPU         | Throughput vs QEMU-TCG                   | ≥ 50 / 75 %       | —                                                                                                                                    | **Not measurable here** (no QEMU in sandbox; CI-only)                                         |
| CPU         | Throughput vs best in-browser emulator   | ≥ 3 / 5 ×         | **6.8–14.8×** vs `8086emu` 1.5.1 with the JIT (spike A §4, `…T165929Z-fdb7d92-…json`)                                                | **Met** (interpreter alone 0.4× — JIT is the product, ADR-0002)                               |
| SMP         | Scaling on parallel workloads            | ≥ 0.8× per core   | scaling curve not measured (spike B §follow-ups: needs pre-warmed workers); atomics ≈ JIT ×2.4, WFI park 2.5 ms CPU vs 201 ms busy   | **Partial** — curve is a Phase-1/3 follow-up; correctness + idle evidence delivered           |
| Disk        | Sequential read / write (with flush)     | ≥ 300 / 100 MB/s  | **865.1 / 322.6 MB/s** at 1 MiB chunks (`…T192450Z-69d34d1-storage.json`)                                                            | **Met** (amendment: ≥1 MiB chunks, ADR-0005)                                                  |
| Disk        | 4 KiB random read IOPS                   | ≥ 50k             | **3 123 IOPS** (same file)                                                                                                           | **Missed 16×** — accepted amendment: hot-chunk LRU cache required (ADR-0005)                  |
| Terminal    | Keystroke → pixel                        | ≤ 1 frame / 8 ms  | **0.009 ms** Canvas2D; 82.010 ms WebGPU (SwiftShader floor) (`…T164621Z-935b43d-terminal.json`)                                      | **Met** by fallback; WebGPU-primary gated on hardware GPU (Phase 1)                           |
| Terminal    | `cat` throughput                         | saturates display | **3 574 lines/s** Canvas2D (11 lines/s SwiftShader-WebGPU)                                                                           | **Met**                                                                                       |
| GUI         | Desktop compositing 60 FPS at 1080p      | 60 / 120 FPS      | scanout **14.63 ms/frame** render-to-texture+readback = 68 FPS (`…T194311Z-f400f6f-display.json`); present path device-lost headless | **Met on the measurable path**; present-path needs hardware (Phase 1)                         |
| GUI         | Input → photon latency                   | ≤ 2 / 1 frames    | —                                                                                                                                    | **Not measurable in Phase 0** (no input pipeline yet; worker RTT 63 µs is the building block) |
| Memory      | Idle guest host-side footprint           | ≤ 200 / 128 MB    | —                                                                                                                                    | **Phase 1** (no guest resident yet)                                                           |
| Snapshots   | Idle snapshot size (compressed)          | ≤ 50 / 25 MB      | —                                                                                                                                    | **Phase 1–2** (image pipeline; store mechanics in ADR-0005/C)                                 |
| Reliability | Fault-injection: 0 corrupted filesystems | 0                 | OPFS snapshot/sector fault-injection + worker-kill tests green (`host/test/`)                                                        | **Partial** — guest fsck / kill-tab fuzzing = Phase 2                                         |

## JIT go/no-go (Phase 0 exit criterion)

**GO.** Spike A (`docs/spikes/spike-a-jit.md`): 23–65× over the interpreter,
6.8–14.8× over the best in-browser emulator baseline, validated against the
interpreter oracle; ADR-0002/0003 Accepted on that evidence. Spike B extends
the GO to SMP (atomics under the JIT, WFI parking); `standard` suite repeats
the verdict on real benchmarks (Dhrystone ×1.45 JIT vs interpreted, CoreMark
×1.16).

## ADR statuses after Phase 0

| ADR                  | Status                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 0001–0006, 0008–0013 | **Accepted** (0005/0008/0009 carry their spike's evidence; 0006 needs no spike)                                     |
| 0007 (GPU path)      | **Proposed** — deliberately undecided until the Phase-6 four-path table (Spike D delivered substrate + conformance) |
