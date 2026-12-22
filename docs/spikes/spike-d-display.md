# Spike D — host scanout and damage (partial)

- **Date:** 2026-12-20
- **Decision:** **GO** for the tested transferred-canvas and damage mechanisms; **NO-GO** for claiming 60 FPS, input→photon latency, guest GPU conformance, or an ADR-0007 path selection from these measurements.
- **Raw evidence:** [`20261220-spike-d-chromium-720.json`](../../benchmarks/results/20261220-spike-d-chromium-720.json) and [`20261220-spike-d-chromium-1080.json`](../../benchmarks/results/20261220-spike-d-chromium-1080.json), both recorded at clean commit `7bc1e52caa547b3763f065557376508cd808c8c7` (`dirty: false`).
- **Implementation:** `host/src/display/{damage,spike,backends,browser,worker,entry,run-browser,summarize}.ts`; tests in `host/test/display.test.ts`.

## Question and scope

Spike D asks for WebGPU scanout cost and a conformance/speed comparison of the four GPU paths in ADR-0007. This report completes only the **host scanout/damage mechanism portion**. It does not complete the four-path comparison, so Spike D and ADR-0007 remain open.

The scanout backends are not the ADR-0007 acceleration paths. In particular, the `software-damage` variant below is a host changed-row copy reference, **not** ADR path D (guest llvmpipe/lavapipe with Wasm SIMD and threads).

## What was built

- Deterministic opaque RGBA fixtures, checked row-damage rectangles, and deterministic four-row guest-side updates.
- A display worker owning a transferred `OffscreenCanvas`; unavailable APIs fail explicitly rather than silently falling back.
- WebGPU full-frame and four-row-damage presenters with persistent source/target textures. Damage uses a scissored target update, but **both variants still execute a full canvas present pass**.
- WebGL2 full-frame upload/draw with `finish()` and final `readPixels()` verification.
- Canvas2D full/partial `putImageData` with final `getImageData()` verification.
- A software presenter that compares damaged rows with the previous frame and copies only changed rows into staging, then verifies the complete staged frame.
- A standalone secure-context Chromium runner and an audit command that rejects dirty provenance, missing variants/repetitions, failed verification, and inconsistent byte/row counters.

## Method

Each resolution used one warm-up plus five recorded repetitions for each of six variants. Every repetition constructed a fresh canvas, worker, backend, and frame. Each recorded repetition timed 32 iterations of:

1. a deterministic four-row update; and
2. the variant's present operation.

For full variants, presentation addresses the whole CPU frame. For damage variants, row origins sweep evenly from row 0 through the last valid origin. Adapter/context/shader creation, initial fixture filling, warm-up, and final verification are outside the timed wall time. `ms/frame` below is median whole-run wall time divided by 32, not the median of per-frame latencies. Present/update p95 columns are the median of each repetition's nearest-rank p95; ranges are whole-run wall-time minima–maxima.

WebGPU present timing waits for `GPUQueue.onSubmittedWorkDone()`. WebGL2 calls `finish()`. Canvas2D covers synchronous `putImageData` without a compositor wait. These completion semantics are not identical and the variants are not a controlled GPU race.

Final WebGPU verification replays the last frame outside the timed region and records target and presented-texture copies in the same command encoder before submission. It checks target RGBA and presented RGB and records raw presented alpha. A later-submission swapchain readback was unstable on this host and is not used as evidence. WebGL2, Canvas2D, and software verify their respective final framebuffer/image/staging bytes.

**Environment:** Headless Chromium 158.0.8127.0, Linux x64, 2 logical CPUs, 3940 MiB reported RAM, secure context and `crossOriginIsolated=true`. WebGPU reported vendor `google`, architecture `swiftshader`, `maxTextureDimension2D=8192`, and canvas format `rgba8unorm`. WebGL2 reported ANGLE Vulkan 1.3 SwiftShader. The run used ANGLE/SwiftShader, unsafe WebGPU/SwiftShader flags, and an explicit Vulkan ICD. Canvases were connected but fixed at 1 CSS pixel with opacity 0.

## Results

All 60 recorded repetitions across the two resolutions passed final verification. Every WebGPU recorded repetition reported presented alpha `255`. Source bytes mean CPU-frame bytes uploaded, put, or copied; they exclude internal GPU passes, compositor work, and physical scanout.

### 1280×720

| Variant                        | Median wall ms | Min–max wall ms | ms/frame | Present p95 ms | Update p95 ms | Source KiB/frame |
| ------------------------------ | -------------: | --------------: | -------: | -------------: | ------------: | ---------------: |
| WebGPU full                    |        641.760 | 631.715–652.320 |   20.055 |         24.505 |         0.075 |             3600 |
| WebGPU 4-row damage            |        523.590 | 393.155–564.270 |   16.362 |         22.325 |         0.110 |               20 |
| WebGL2 full                    |         69.455 |   66.595–97.845 |    2.170 |          3.375 |         0.115 |             3600 |
| Canvas2D full                  |         74.340 |   70.505–88.015 |    2.323 |          2.755 |         0.075 |             3600 |
| Canvas2D 4-row damage          |          3.685 |     2.605–4.645 |    0.115 |          0.110 |         0.125 |               20 |
| Software changed-row reference |          1.995 |     1.810–2.225 |    0.062 |          0.025 |         0.085 |               20 |

### 1920×1080

| Variant                        | Median wall ms |   Min–max wall ms | ms/frame | Present p95 ms | Update p95 ms | Source KiB/frame |
| ------------------------------ | -------------: | ----------------: | -------: | -------------: | ------------: | ---------------: |
| WebGPU full                    |       1519.845 | 1481.975–1588.685 |   47.495 |         56.905 |         0.100 |             8100 |
| WebGPU 4-row damage            |       1067.400 | 1002.345–1116.600 |   33.356 |         38.045 |         0.125 |               30 |
| WebGL2 full                    |        197.295 |   146.035–209.295 |    6.165 |          7.495 |         0.075 |             8100 |
| Canvas2D full                  |        165.320 |   150.760–198.870 |    5.166 |          7.600 |         0.070 |             8100 |
| Canvas2D 4-row damage          |          3.355 |       2.990–7.090 |    0.105 |          0.100 |         0.120 |               30 |
| Software changed-row reference |          4.115 |       3.530–5.195 |    0.129 |          0.035 |         0.175 |               30 |

At 720p/1080p, four damage rows address 20/30 KiB instead of 3600/8100 KiB: 0.556%/0.370% of the full CPU-frame bytes. WebGPU damage reduced median whole-run wall time by 18.4%/29.8%, but still performed the full canvas present pass. The 720p WebGPU-damage range is wide; these five repetitions do not establish a stable frame-rate distribution.

## KPI interpretation

- A 60 FPS frame budget is 16.667 ms. At 1080p, both WebGPU medians exceed it. At 720p, WebGPU full exceeds it; WebGPU damage's 16.362 ms median is near it, but its 22.325 ms present p95 and wide wall range do not qualify a stable pass.
- Lower WebGL2/Canvas2D host API medians do **not** prove visible 60 FPS desktop compositing: completion semantics differ and visible compositing was not measured.
- **Desktop compositing, terminal keystroke→pixel, GUI input→photon, and physical scanout latency: NOT QUALIFIED.** No input event, glyph workload, visible frame scheduler, display, or photon timestamp was measured.
- **Guest GPU conformance and acceleration speed: NOT QUALIFIED.** SwiftShader is a host software adapter, not a guest GPU.

## ADR-0007 path coverage

| ADR path                                             | Evidence in this spike                          | Status                                         |
| ---------------------------------------------------- | ----------------------------------------------- | ---------------------------------------------- |
| A — virgl-style GL                                   | None                                            | Not implemented; conformance/speed unqualified |
| B — Venus/Vulkan serialisation                       | None                                            | Not implemented; conformance/speed unqualified |
| C — custom WebGPU-shaped virtio-gpu context          | None                                            | Not implemented; conformance/speed unqualified |
| D — guest llvmpipe/lavapipe with Wasm SIMD + threads | None; host row copying is a different mechanism | Not implemented; conformance/speed unqualified |

## Decisions and follow-ups

**Retain the transferred-canvas worker and explicit damage interfaces for the next prototype.** The tested mechanisms work and verify pixels in real Chromium. Do not use these host timings to accept ADR-0007 or ADR-0009; both remain Proposed.

- [ ] Measure visible compositor scheduling and input→photon latency with an appropriate headed/external measurement method; hidden headless canvases cannot supply photon evidence.
- [ ] Connect genuine guest framebuffers/virtio-gpu and shared-memory damage rings, including resize, HiDPI, device loss, and zero-copy behavior.
- [ ] Implement and compare ADR-0007 A/B/C/D with genuine guest drivers and conformance workloads (`glxinfo`, `vulkaninfo`, `vkcube`, `glmark2`, and Mesa/dEQP subsets).
- [ ] Provision real guest workload binaries as tracked in [the provisioning note](workload-provisioning.md); do not substitute synthetic lookalikes.
- [ ] Repeat on hardware adapters and Firefox/WebKit where supported, with identical visible-workload methodology.
- [ ] Add WebGL2 damage and cross-backend pixel-equivalence tests; build the glyph atlas, Unicode shaping, and IME requirements separately in Spike F.

## Reproduction

```sh
npm ci
npm run lint
npm test

# Paths below are the generated Chromium 158.0.8127.0 runtime, not project requirements.
LD_LIBRARY_PATH=/tmp/al2023/lib:/tmp VK_ICD_FILENAMES=/tmp/vk_swiftshader_icd.json \
  npm run bench:display -- --browser /tmp/chromium \
  --width 1280 --height 720 --frames 32 --out /tmp/wnx-display-720-clean.json
LD_LIBRARY_PATH=/tmp/al2023/lib:/tmp VK_ICD_FILENAMES=/tmp/vk_swiftshader_icd.json \
  npm run bench:display -- --browser /tmp/chromium \
  --width 1920 --height 1080 --frames 32 --out /tmp/wnx-display-1080-clean.json
npm run bench:display:summary -- \
  /tmp/wnx-display-720-clean.json /tmp/wnx-display-1080-clean.json
```

The runtime was provisioned from `@sparticuz/chromium@158.0.1`; its Chromium, AL2023, and SwiftShader archives were extracted manually. Write recordings to `/tmp` as above before copying them into `benchmarks/results/`; creating the first result inside the repository would make the second run's Git provenance dirty. Tiny smoke runs and the earlier dirty diagnostics are not KPI evidence.
