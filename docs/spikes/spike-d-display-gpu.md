# Spike D: Display + GPU — WebGPU substrate and scanout cost

**Status: substrate GO, the four-path question stays open to Phase 6.**
WebGPU works in the shipping browser: conformance (pixel-exact render,
exact compute) passes on the SwiftShader adapter. Measured against the
16.7 ms/frame budget at 1080p: Canvas2D scanout costs **0.66 ms/frame**,
an offscreen render with per-frame readback costs **14.63 ms/frame** (the
path ADR-0007 forbids — and it is only _just_ inside budget on a software
rasterizer), and the display worker's message boundary costs **81 µs**,
negligible. The **canvas present path cannot be measured in this headless
environment** (the device is destroyed on first present) — it needs CI with
a real GPU. ADR-0007's four-path Mesa comparison (A/B/C/D) needs guest OS
stacks and is, per that ADR's own status line, a Phase 6 activity; this
spike delivers the Phase-0 half: conformance of the substrate, scanout
costs, the worker-boundary latency, and a desk-researched feature-gap
matrix.

- Date: 2026-12-20
- Commit: `f50d3cd` (branch `arena/c873613f-wasmnux-v2`)
- Host: Headless Chrome **158.0.8127.0** (linux/x64, 2 vCPUs, 3.9 GB),
  `--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader`,
  `crossOriginIsolated: true`
- Code: `benchmarks/suites/display.ts` (suite), `benchmarks/src/browser.ts`
  (launch flags), `@webgpu/types` (dev dependency)
- Tests: full suite 513 passed (suite is browser-only; factory returns null
  in Node)
- Benchmarks: `benchmarks/results/20261220T194311Z-f400f6f-display.json`
  (every number below comes from that file)

---

## 1. The question

ROADMAP §5 Phase 0, Spike D: _"WebGPU scanout cost; the four GPU paths from
ADR-0007 compared on conformance and speed"_, against KPI rows:

| KPI (ROADMAP §4)           | Target                            |
| -------------------------- | --------------------------------- |
| GUI desktop compositing    | 60 FPS at 1080p (= 16.7 ms/frame) |
| GUI input → photon latency | ≤ 2 frames (stretch ≤ 1)          |
| Terminal keystroke → pixel | ≤ 1 frame                         |

ADR-0007 states what Spike D must produce: a conformance table per path
(`glxinfo`, `vulkaninfo`, `vkcube`, `glmark2`, dEQP subsets), frame-time and
input→photon per path versus path D, the feature-gap matrix, and a
recommendation. It also fixes that comparison's timing: _"Status:
Proposed (Phase 0) — deliberately undecided, resolved by Spike D in Phase
6."* The four-path table needs guest OS stacks (Mesa, Vulkan loaders) that
Phase 0 does not have; **this spike produces the Phase-0 deliverable**: the
shared substrate every path must run on, measured; the desk-researched gap
matrix; and an explicit list of what Phase 6 must still produce.

## 2. What was built

- **Suite `display`** (`benchmarks/suites/display.ts`, spike `D`,
  browser-only):
  - `webgpu-conformance`: adapter/limits/features plus a pixel-exact
    1080p render check (centre pixel must be 64/128/191) and an exact
    compute check (`data[i] = i*2`, two slots verified) — `verify()` gates
    the whole suite on the same checks;
  - `scanout`: five 1080p frame paths, 30 frames per sample — WebGPU
    canvas present, offscreen render → canvas copy, offscreen render →
    per-frame readback (the cost ADR-0007 says must be avoided),
    Canvas2D `putImageData`, WebGL2 clear;
  - `worker-latency`: 100 postMessage round-trips through a dedicated
    worker — the boundary the display worker adds to input→photon.
- **Browser runner**: WebGPU launch flags
  (`--enable-unsafe-webgpu --use-webgpu-adapter=swiftshader`).
- **Device-loss containment** (measured behaviour, coded around): in this
  headless build, any queue work chained to a canvas texture after a
  present throws (`OperationError: A valid external Instance reference no
longer exists`) and the device is then destroyed. The two
  canvas-presenting variants catch this, rebuild the device, and record
  `unavailable=1` rather than failing the run.

## 3. Results

Reproduction:

```sh
LD_LIBRARY_PATH=/tmp/al2023/lib WNX_BROWSER=/tmp/chromium \
  npm run bench:browser -- --suite display --out benchmarks/results/<ts>-<commit>-display.json
```

### 3.1 Conformance (Phase-0 half of ADR-0007's table)

| check                                            | result                                                    |
| ------------------------------------------------ | --------------------------------------------------------- |
| render pipeline, pixel-exact (centre 64/128/191) | **pass**                                                  |
| compute pipeline, exact values                   | **pass**                                                  |
| adapter                                          | vendor `google`, architecture `swiftshader`, `fallback=0` |
| features exposed                                 | 21 (of which `timestamp-query`: **absent**)               |
| `maxTextureDimension2D`                          | 8192 (1080p fits with headroom)                           |

### 3.2 Scanout frame paths at 1080p (30 frames/sample, best of ≥5)

| path                               |                 ms/frame | vs budget (16.7 ms)                     |
| ---------------------------------- | -----------------------: | --------------------------------------- |
| WebGPU canvas present              | **unavailable headless** | device destroyed on first present       |
| render-to-texture + copy to canvas | **unavailable headless** | same                                    |
| render-to-texture + **readback**   |                **14.63** | 88% of budget (forbidden path)          |
| Canvas2D `putImageData`            |                 **0.66** | 4% of budget                            |
| WebGL2 clear + `finish`            |       0.00 (0.055 ms/30) | no presentation sync available headless |

### 3.3 Worker boundary

| measurement                               | value             |
| ----------------------------------------- | ----------------- |
| postMessage RTT (100 rounds, best sample) | **81 µs** average |
| as fraction of one 16.7 ms frame          | **0.5%**          |

## 4. Findings

### 4.1 The substrate is sound — conformance passes on a software adapter

Pixel-exact and compute-exact checks pass on SwiftShader, so any path built
on WebGPU (A, B, C) has a working target in the shipping browser, and path
D's software fallback story is validated by the same run. `timestamp-query`
is absent on this adapter — profiling tooling must tolerate its absence
(capability negotiation, ADR-0007 consequence #7).

### 4.2 Readback every frame is a budget-killer in waiting

14.63 ms/frame for the forbidden path is _inside_ 16.7 ms — but only
because SwiftShader is already CPU-side (a real GPU would add an actual
PCIe/host transfer). On a real GPU the same path crosses the bus every
frame; the number here establishes the **shape** (readback ≈ 88% of a
software-rendered budget), not a passing grade. Zero-copy render targets
remain a requirement (ADR-0007 consequence #5), now with a measured
reminder of why.

### 4.3 2D scanout is cheap; the display worker's boundary is negligible

`putImageData` of a full 1080p frame costs 0.66 ms — the Phase-5 2D
scanout path (ROADMAP: scanout via WebGPU in the display worker) has ample
headroom, and the worker boundary (81 µs) adds 0.5% of a frame. The
input→photon KPI (≤2 frames) is dominated by frame scheduling, not by
message passing; the unmeasured part is the present itself (§5).

### 4.4 Canvas presentation cannot be validated headless — a Phase-6/CI requirement

Both canvas-presenting variants destroy the device on the first chained
queue operation in this build (`reason: destroyed`). This is an
environment limitation, not a design flaw — but it means **no present-path
number exists yet**, and every accelerated path (A/B/C) presents. The
follow-up makes a real-GPU CI job mandatory before any present-path claim.

### 4.5 Feature-gap matrix (desk research, not measured)

WebGPU ⊂ Vulkan, so whichever of A/B/C wins, the host emulates or drops
these (emulation cost is an estimate from the two specifications, flagged
as such):

| Vulkan feature                     | WebGPU                          | Emulation cost                                                |
| ---------------------------------- | ------------------------------- | ------------------------------------------------------------- |
| SPIR-V shaders                     | WGSL only                       | **High** — translation (Tint/Naga-class), shared across A/B/C |
| Tessellation / geometry stages     | absent                          | **High** for tessellation apps — vertex-stage emulation       |
| Full color/depth format set        | subset                          | **Medium** — format table + fallbacks                         |
| Dynamic rendering vs render passes | render passes only              | **Low** — host-side state                                     |
| Descriptor indexing / bindless     | bind groups (bounded)           | **Medium** — rebind batching                                  |
| Timeline semaphores, callbacks     | queue-level sync only           | **Low** — host bookkeeping                                    |
| Sparse residency, protected memory | absent                          | **Low** (unsupported → software fallback, log line)           |
| Swapchain/present modes            | canvas `getCurrentTexture` only | **Low** for a compositor; display in worker                   |

Path B (Venus/Vulkan serialisation) remains the shortest distance to this
matrix; the matrix does not change ADR-0007's provisional preference.

## 5. What was _not_ measured

- **The four-path conformance table** (`glxinfo`, `vulkaninfo`, `vkcube`,
  `glmark2`, dEQP per path A–D) — requires guest Mesa/Vulkan stacks;
  Phase 6 per ADR-0007's own status line. This spike does not substitute
  for it.
- **Present-path frame times on a real GPU** — headless SwiftShader
  destroys the device on canvas present (§4.4). CI job required.
- **End-to-end input→photon** — needs the Phase 5 display worker wired
  (virtio-input → render → present); only the boundary RTT and frame
  budgets exist here.
- **Path D's actual rasteriser** (llvmpipe/lavapipe in the guest) — no
  guest OS yet; the Canvas2D/WebGL rows are host-side 2D baselines, not
  path D.
- **`glmark2`-style workloads, 1080p with real geometry** — no guest
  applications; all frames here are clears/quads.
- **Adapter variety** — one SwiftShader adapter; real-GPU adapters
  (and their limits/features) unmeasured.

## 6. Decisions it feeds

- **ADR-0007 (GPU acceleration path)** — **remains Proposed/until Phase 6,
  as written**, but three of its premises are now measured: (a) the WebGPU
  substrate is conformant even on a software adapter; (b) zero-copy render
  targets are confirmed necessary by the readback number (§4.2); (c) the
  feature-gap matrix (§4.5) is published with per-gap cost, ready for the
  four-path comparison to score against. Provisional preference for path B
  is unchanged.
- **ADR-0009 (terminal/WebGPU)** — Spike F inherits the same substrate;
  Canvas2D-at-0.66 ms and an 81 µs worker boundary are the fallback and
  scheduling baselines it must beat or match.
- **ROADMAP KPI (GUI 60 FPS@1080p)** — partial evidence only: 2D and
  offscreen paths fit the budget; the present path is unmeasured (§5).

## 7. Follow-ups and reproduction

- [ ] CI job with a real GPU (or `--enable-features=Vulkan` + host driver)
      measuring `webgpu canvas present` and the copy path; retire the
      `unavailable=1` markers.
- [ ] Phase 6: the four-path conformance table per ADR-0007's "What Spike D
      must produce" (glxinfo/vulkaninfo/vkcube/glmark2/dEQP per path).
- [ ] Phase 5: end-to-end input→photon with the display worker; compare
      against the 81 µs boundary + frame budgets measured here.
- [ ] Re-run conformance on at least one real adapter (feature/limit
      divergence from SwiftShader is unmeasured).

```sh
npm test                                          # 513 tests (suite skips in Node)
LD_LIBRARY_PATH=/tmp/al2023/lib WNX_BROWSER=/tmp/chromium \
  npm run bench:browser -- --suite display        # the numbers above
```
