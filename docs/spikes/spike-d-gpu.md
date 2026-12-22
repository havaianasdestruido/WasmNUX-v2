# Spike D — Display + GPU: can WebGPU carry scanout, and what does the four-path decision rest on?

## 1. The question

From [ROADMAP §5](../../ROADMAP.md):

> **Spike D: Display + GPU.** WebGPU scanout cost; the four GPU paths from
> ADR-0007 compared on conformance and speed.

[ADR-0007](../adr/0007-gpu-path.md)'s "What Spike D must produce" asks for
(1) a conformance table per path (`glxinfo`, `vulkaninfo`, `vkcube`,
`glmark2`, dEQP), (2) frame-time and input→photon per path at 1080p versus
path D, (3) the feature-gap matrix (WebGPU ⊂ Vulkan) with emulation cost,
(4) a recommendation or an explicit "ship D and revisit".

The ADR is _deliberately undecided until Phase 6_; this Phase-0 spike does
the first honest round of that comparison: everything measurable without a
guest toolchain, and an explicit list of what is not.

## 2. What was built

| Path                                                             | Role in the spike                                                                                                                                        |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `benchmarks/suites/gpu.ts`                                       | the whole suite: `scanout-1080p`, `input-to-photon`, `webgpu-capabilities` — three variants of scanout cost, two of input latency, one capability probe. |
| `benchmarks/suites/index.ts` + `benchmarks/src/browser-entry.ts` | registration (browser-only; Node factory returns null — no `navigator.gpu`).                                                                             |
| (re-used) `benchmarks/src/browser.ts` launch flags               | `--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU --use-webgpu-adapter=swiftshader --use-vulkan=swiftshader …`                                     |

Nothing was faked: a 1920×1080 incompressible framebuffer is drawn to a real
canvas every frame through three real presentation paths.

## 3. Results

**Environment**: Chromium 158.0.8127.0 headless, linux/x64, 2 vCPU, commit
at recording (`081edf8`'s parent), **no hardware GPU** — SwiftShader
(`vendor=google, arch=swiftshader`). All numbers from
`benchmarks/results/20261222T154200Z-gpu-browser.json` (§7).

### 3.1 2D scanout (ADR-0007 decision §4 — "ships first")

Median CPU cost of producing one 1080p frame (upload + encode + submit; this
Chromium build rejects every queue-completion signal, see §5), plus achieved
frame rate when one frame is drawn per animation frame:

| path                       | ms submit/frame (median) | rAF-paced fps | vs Canvas2D |
| -------------------------- | -----------------------: | ------------: | ----------: |
| Canvas2D `putImageData`    |                 **0.94** |          62.0 |       ×1.00 |
| WebGPU `writeTexture`+blit |                 **0.05** |          62.0 |     **×18** |

**Both paths hold 60 Hz** at 1080p (rAF-paced ≈ 62 fps). WebGPU's
_submission_ cost is ~18× lower than Canvas2D's synchronous pixel push, so
WebGPU scanout leaves ~0.9 ms/frame more CPU headroom for the emulator —
and Canvas2D is already inside budget. Scanout via WebGPU (the ADR's plan)
is validated as cheap; Canvas2D remains a correct Tier-2 fallback.

### 3.2 Input → photon (KPI: ≤ 2 frames)

Synthetic key event → frame carrying the update drawn (bounded by the next
animation frame; headless has no glass to photograph):

| path     | median ms | best trial | worst trial |  vs budget (2 frames @60 Hz = 33 ms) |
| -------- | --------: | ---------: | ----------: | -----------------------------------: |
| Canvas2D |      16.7 |       15.9 |        16.8 |        within (≈1 frame of queueing) |
| WebGPU   |      15.7 |        5.2 |        21.1 | within (≈1 frame, sometimes sub-rAF) |

At the frame level, 2D scanout input latency is **within the ≤2-frame KPI**
— but this is a _lower bound_ (event → submit + one rAF, no glass, software
compositor). Accelerated-3D latency across a serialised command stream (the
ADR's real worry) is **not** measured here — no path A/B/C exists to run.

### 3.3 Capability probe (raw material for the gap matrix)

`requestAdapter()` on SwiftShader (feature list recorded verbatim in the
result file): `texture-compression-bc`, `-astc` (+sliced-3d), `-etc2`
(+unaligned, +sliced-3d), `float32-filterable`, `float32-blendable`,
`depth32float-stencil8`, `depth-clip-control`, `rg11b10ufloat-renderable`,
`indirect-first-instance`, `subgroups`, `subgroup-size-control`,
`timestamp-query` (+ experimental in-pass), `clip-distances`, `bgra8unorm-storage`.
Limits: max texture 8192², max storage binding 1 GiB, max workgroups
65535, max color attachments 8. **Device creation succeeds** (the
compute-dispatch path of the earlier probe works too).

### 3.4 Conformance table per path (ADR-0007 must-produce #1)

| tool / path       | A virgl-GL | B Venus-Vulkan | C custom virtio-gpu | D software baseline |
| ----------------- | ---------: | -------------: | ------------------: | ------------------: |
| `glxinfo`         | unmeasured |     unmeasured |          unmeasured |          unmeasured |
| `vulkaninfo`      | unmeasured |     unmeasured |          unmeasured |          unmeasured |
| `vkcube`          | unmeasured |     unmeasured |          unmeasured |          unmeasured |
| `glmark2`         | unmeasured |     unmeasured |          unmeasured |          unmeasured |
| dEQP subset       | unmeasured |     unmeasured |          unmeasured |          unmeasured |
| frame time @1080p | unmeasured |     unmeasured |          unmeasured |          unmeasured |
| input→photon      | unmeasured |     unmeasured |          unmeasured |          unmeasured |

This table is empty on purpose (§5): none of the four paths can be
_executed_ here. What this spike delivers instead is §3.1/§3.2 (the
scanout layer all paths sit on), §3.3 (the capability facts), and §3.5
(the gap matrix from the spec + probe).

### 3.5 Feature-gap matrix, WebGPU ⊂ Vulkan (must-produce #3)

"Cost" = emulation effort on the host side if a guest feature lands in
this row. Source: WebGPU spec + the §3.3 probe (marked **P**) — not
executed tests.

| feature                               | Vulkan | WebGPU                               | emulation cost if guest needs it                                 |
| ------------------------------------- | :----: | ------------------------------------ | ---------------------------------------------------------------- |
| SPIR-V input                          |   ✓    | ✗ (WGSL only)                        | **medium** — one-shot Naga/Tint translation at pipeline creation |
| geometry / tessellation stages        |   ✓    | ✗                                    | **high** — fold into compute/VS emulation; per-draw CPU cost     |
| transform feedback                    |   ✓    | ✗                                    | **medium** — buffer ping-pong between stages                     |
| push constants                        |   ✓    | ✗                                    | **low** — uniform buffer per dispatch                            |
| sparse binding / residency            |   ✓    | ✗                                    | **high** — host-side page table over bind groups                 |
| sampler Y′CbCr / external images      |   ✓    | ✗                                    | **high** — belongs to WebCodecs path anyway, don't conflate      |
| present modes (mailbox, FIFO control) |   ✓    | ✗ (browser compositor owns it)       | **none possible** — browser owns scanout timing                  |
| direct device/driver handles          |   ✓    | ✗ by design                          | impossible — capability negotiation instead                      |
| BC/ASTC/ETC2 textures                 |   ✓    | ✓ (**P** on SwiftShader)             | none where the adapter exposes them; else fallback to RGBA       |
| compute + storage buffers             |   ✓    | ✓                                    | none                                                             |
| render passes, indirect draw          |   ✓    | ✓ (**P**: `indirect-first-instance`) | none                                                             |
| timestamp queries                     |   ✓    | ✓ (**P**)                            | none (in-pass timestamps experimental)                           |

Structural conclusion the matrix supports: **path B (Vulkan
serialisation) still has the shortest distance to travel** — every row that
costs _medium or less_ is mechanical translation, and the rows that cost
_high_ are exactly the ones paths A and C also pay for (or the browser
denies outright). Nothing measured here falsifies ADR-0007's provisional B;
nothing here confirms it either — that needs §3.4's table on a machine
with Mesa.

## 4. Findings

1. **WebGPU scanout is cheap and60 Hz-capable in the worst case**
   (software rasteriser, 1080p): 0.05 ms CPU per submitted frame, ~18×
   cheaper than Canvas2D's synchronous path; both paths hold the vsync
   line. The Phase-5 display worker can be designed against these numbers.
2. **Canvas2D is a valid Tier-2 scanout fallback** — 0.94 ms/frame is
   inside a 16.7 ms budget even on a 2-vCPU software machine.
3. **Input→frame for 2D scanout sits at ~1 frame**, inside the ≤2-frame
   KPI, as a lower bound; the ADR's fear (serialised-3D latency) stays
   untested until a serialised path exists.
4. **The completion-signal quirk is a hard constraint of this build**:
   `onSubmittedWorkDone` _and_ `mapAsync` both reject with "A valid
   external Instance reference no longer exists". Any future bench that
   needs GPU-side sync must either use `timestamp-query` inside passes
   (the feature is present!) or run on a build where queue completion
   works. This is recorded in the suite so nobody rediscovers it.
5. **The conformance table cannot be produced in this sandbox** — no
   guest, no Mesa, no dEQP, no RISC-V toolchain (§5). The honest Phase-0
   output is the scanout evidence, the capability facts, the gap matrix,
   and an explicit deferred table rather than invented pass rates.

## 5. What was _not_ measured

- **All of ADR-0007's conformance table** (§3.4): `glxinfo`, `vulkaninfo`,
  `vkcube`, `glmark2`, dEQP pass rates for paths A/B/C/D — building Mesa
  or a guest userspace requires a toolchain this sandbox does not have
  (and network egress is restricted to a few package registries).
- **Frame time and input→photon for paths A/B/C versus D** — nothing to
  run them on; §3.1/§3.2 measure the _scanout layer beneath_ all four.
- **Real display latency** — headless SwiftShader has no glass; every
  latency number is event→submit+rAF.
- **Hardware GPUs of any vendor** — only SwiftShader; the capability list
  in §3.3 is a software adapter's, not a user's GPU's.
- **Shader compilation/transition costs** (WGSL compile, pipeline
  creation) — pipelines are created once per variant, outside the timed
  loop.
- **WebCodecs / video pipelines** — explicitly out of scope per ADR-0007.
- **Multi-monitor, HiDPI, colour management, HDR** — display-worker
  concerns for Phase 5, not touched.

## 6. Decisions it feeds

| ADR / item  | Decision                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0007    | **Stays Proposed — deliberately undecided until Phase 6** (its own status). Spike D adds evidence: the scanout layer all paths share is validated (§3.1), the gap matrix with emulation costs is published (§3.5), and the provisional **B** hypothesis is neither falsified nor confirmed. The §3.4 table is the Phase-6 homework, not a Phase-0 deliverable this environment can produce. |
| ADR-0007 §4 | **Confirmed**: scanout ships first and independent — measured cheap (0.05 ms/frame WebGPU, 0.94 ms Canvas2D), with Canvas2D recorded as the Tier-2 fallback.                                                                                                                                                                                                                                |
| ADR-0007 §5 | Zero-copy render targets remain a requirement; this spike measured `writeTexture` per frame (0.05 ms submission), which is the _upper bound_ of what a real imported framebuffer would cost to update.                                                                                                                                                                                      |
| ROADMAP §4  | Input→photon ≤2 frames: **met at the frame level for 2D scanout** (≈1 frame, lower bound, software compositor) — the row stays open for accelerated-3D numbers in Phase 6.                                                                                                                                                                                                                  |

## 7. Follow-ups

- [ ] Phase 6, on a machine with a toolchain: build the §3.4 conformance
      table (glxinfo/vulkaninfo/vkcube/glmark2/dEQP × paths A/B/C/D) and
      the per-path 1080p frame-time/input→photon comparison.
- [ ] Re-run §3.1/§3.2 on a hardware GPU (adapter features will differ
      from the SwiftShader list in §3.3).
- [ ] Test queue completion (`timestamp-query` in-pass, or a build where
      `mapAsync` works) to replace the submit-cost proxy with true frame
      times.
- [ ] Capabilities probe across Tier-2/3 browsers (Firefox/Safari WebGPU
      status) for the runtime capability-negotiation design.
- [ ] Zero-copy experiment: `importExternalTexture` /
      `copyExternalImageToTexture` from an `OffscreenCanvas` or
      `VideoFrame` standing in for the guest framebuffer (ADR-0007 §5).

## Reproduction

```sh
npm install
npm run typecheck
WNX_BROWSER=/path/to/chromium npm run bench:browser -- --suite gpu \
  --reps 5 --out benchmarks/results/<stamp>-gpu-browser.json
```

Chromium flags (already in `benchmarks/src/browser.ts`):
`--enable-unsafe-webgpu --enable-features=Vulkan,WebGPU
--use-webgpu-adapter=swiftshader --use-vulkan=swiftshader
--in-process-gpu --ignore-gpu-blocklist …` — see the file for the full
set, plus the `@sparticuz/chromium` extraction notes in
[spike-c-storage.md](spike-c-storage.md).

Result file: `benchmarks/results/20261222T154200Z-gpu-browser.json`.
