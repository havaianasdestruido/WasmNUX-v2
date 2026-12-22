# Spike F — Terminal: WebGPU glyph-atlas renderer vs Canvas2D fallback

- **Status: done — GO** (architecture confirmed; Canvas2D fallback meets the
  frame budget today; WebGPU-primary is gated on a hardware-GPU measurement in
  Phase 1)
- **Date:** 2026-12-22 · **Suite:** `terminal` · **Results:**
  `benchmarks/results/20261222T164621Z-935b43d-terminal.json`

- **ADR:** ADR-0009 (flip to Accepted with the Phase-1 hardware gate in §4.1)

## 1. The question

ROADMAP §5, Spike F: _"WebGPU glyph-atlas renderer, ligatures/IME/wide
chars"_, against the KPI **Terminal keystroke→pixel ≤ 1 frame (16.7 ms, 8 ms
stretch)** and "a `cat` of a large file saturates the display without blocking
a vCPU". ADR-0009's deliverables for this spike: keystroke→pixel and `cat`
throughput for the WebGPU renderer vs the Canvas2D fallback (vs xterm.js), a
Unicode conformance pass, and glyph-atlas memory numbers.

## 2. What was built

Production-shaped code (the ADR's architecture, not a mock-up):

| Path                                   | Role                                                                                                                                                       |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/src/terminal/cells.ts`           | Cell grid + damage tracking — "text state and presentation are separate" (ADR-0009), renderers are pure functions of a damage region                       |
| `host/src/terminal/unicode.ts`         | Width table (CJK/emoji/combining), grapheme clusters via `Intl.Segmenter`, base-direction + pure-run visual reorder, `CompositionBuffer` IME state machine |
| `host/src/terminal/atlas.ts`           | Glyph atlas: slot packing (unit-testable), OffscreenCanvas rasterisation, memory accounting                                                                |
| `host/src/terminal/render-webgpu.ts`   | WebGPU renderer: persistent atlas texture, per-cell instance buffers, **damage-only uploads**, offscreen target, `onSubmittedWorkDone` sync                |
| `host/src/terminal/render-canvas2d.ts` | Canvas2D fallback behind the same `render(grid, damage)` interface                                                                                         |
| `host/test/terminal-unicode.test.ts`   | Unicode conformance pass — 14 tests                                                                                                                        |
| `benchmarks/suites/terminal.ts`        | `keystroke`, `frame`, `cat`, `atlas` cases × {webgpu-atlas, canvas2d}                                                                                      |

## 3. Results

Environment: headless Chrome (SwiftShader — **software** rasterisation), the
same 2-vCPU shared Linux box as spikes B–E, `16px "DejaVu Sans Mono"` at
14×22 px cells, 80×24 grid, best-of ≥ 5 (harness), `cat` budget 2 s.

### Keystroke→pixel (1 damaged cell → GPU work done) and full frame

| Renderer         | keystroke ms | frame ms (80×24 full redraw) | ≤ 16.7 ms budget           |
| ---------------- | ------------ | ---------------------------- | -------------------------- |
| **webgpu-atlas** | **82.010**   | **81.597**                   | ✗ (SwiftShader — see §4.1) |
| **canvas2d**     | **0.009**    | **3.148**                    | ✓ both, ≥ 5× margin        |

### `cat` throughput (append an 80-col line, render it, sustain 2 s)

| Renderer         | lines/s  | lines in budget | vs ref |
| ---------------- | -------- | --------------- | ------ |
| **webgpu-atlas** | **11**   | 22              | ×1.00  |
| **canvas2d**     | **3574** | 7149            | ×328   |

### Glyph-atlas memory (ASCII + CJK + emoji + flags + ZWJ sample, 123 graphemes)

| Metric                | Value                                                                        |
| --------------------- | ---------------------------------------------------------------------------- |
| Atlas                 | 2048 × 2048 RGBA = **16 MiB**                                                |
| Slots (14 × 22 cells) | 13 578 (123 used, 13 455 free)                                               |
| Pack time             | 8.9 ms (first-time rasterisation)                                            |
| Headroom              | one atlas covers ASCII + common CJK + emoji with room for full font coverage |

### Unicode conformance (unit, `host/test/terminal-unicode.test.ts`)

**14/14 pass**: ASCII/Latin-1 = 1, CJK (中/한/日本語) = 2, emoji (😀🚀) = 2,
combining marks = 0 (`é`, `á`), ZWJ family 👨‍👩‍👧 = one grapheme of width 2,
flag 🇯🇵 = one cluster, bidi base direction (LTR/RTL/neutral), pure-RTL visual
order, IME start→update→commit and cancel, damage-set exactness (including
wide-glyph continuation cells).

## 4. Findings

### 4.1 The WebGPU numbers are a SwiftShader floor, not a verdict — hardware gate required

Headless Chrome's WebGPU adapter here is SwiftShader (software). Every
WebGPU measurement is queue-sync bound: keystroke (1 cell) ≈ full frame (1920
cells) ≈ 82 ms because `onSubmittedWorkDone` on a software queue costs ~80 ms
regardless of upload size. **This spike therefore neither confirms nor
refutes ADR-0009's throughput premise** — that requires a real GPU (Phase 1,
explicit KPI gate). What it does confirm: the renderer _works_ end-to-end
(atlas, damage uploads, WGSL pipelines, wide-cell quads) and both paths sit
behind one interface.

### 4.2 The Canvas2D fallback is production-viable today — better than the ADR assumed

Keystroke 9 µs, full 80×24 redraw 3.1 ms (≥ 5× inside the 16.7 ms frame), and
3 574 lines/s sustained `cat` — **the fallback alone satisfies both terminal
KPIs on this host**. ADR-0009 called the fallback the Tier-2/3 path; the spike
shows it is also the near-term default until hardware WebGPU numbers exist.
Risk "two renderers to keep pixel-identical" now has a measured reference
implementation on both sides.

### 4.3 Atlas memory is a non-issue at terminal scale

One 2048² texture (16 MiB) holds 13 578 cells' worth of glyphs — ASCII +
common CJK + emoji packs into 123 slots; even a generous coverage set fits
with headroom. Font coverage does not drive atlas sizing; re-rasterisation on
font fallback chains does (follow-up §7).

### 4.4 Unicode: `Intl.Segmenter` gives clusters, we own width and bidi basics

Grapheme segmentation (ZWJ, flags, combining) comes from the platform's UAX
#29 tables — correct and free. Width and bidi base direction are ours and are
table-driven and tested. Full UAX #9 (neutrals, isolates, mirroring) and
shaping remain open (§5).

### 4.5 Ligatures were not delivered — they need shaping, not a renderer

Neither Canvas2D nor our WebGPU path exposes OpenType feature control
(`liga`) without a HarfBuzz-class shaper in the middle. The ADR already names
this cost; the spike confirms it is a shaping-library dependency, not a
renderer knob. Recorded as a Phase-1 follow-up, not a gap in the design.

## 5. What was not measured

- **xterm.js baseline** — not wired until Phase 1's bootstrap terminal; its
  DOM path also has no headless-present equivalent. The three-way comparison
  (ADR-0009 deliverable 1) completes in Phase 1 against this file's numbers.
- **Hardware-GPU WebGPU numbers** — SwiftShader only (§4.1). Phase 1 gate.
- **Presentation-path timing** — offscreen render + queue sync; `present()`
  destroys the device headless (Spike D). Same caveat.
- **Full bidi (UAX #9), ligature shaping, Local Font Access API, grapheme
  selection UX in a live renderer, IME in a real browser session** — unit
  level only where tested (§3).
- **1080p GUI scanout sharing the renderer** (ADR-0007 integration).

## 6. Decisions it feeds

- **ADR-0009 → Accepted** (with §4.1's hardware gate as an explicit Phase-1
  condition): the architecture — cell grid as single source of truth, damage
  regions, dual renderers behind one interface, input on the main thread — is
  built and measured. The Unicode ownership cost is real but bounded
  (platform segmentation + our width/bidi tables).
- **KPI Terminal keystroke→pixel:** measured **0.009 ms** (Canvas2D) and
  82 ms (WebGPU/SwiftShader) — budget met by the fallback; WebGPU must prove
  ≤ 8 ms stretch on hardware before it becomes the primary path.
- **KPI `cat` saturation:** **3 574 lines/s** (Canvas2D) — far above any
  virtio-console feed rate; the "without blocking a vCPU" half is the worker
  design (ADR-0009 input/render split), not the renderer.
- **Spike F verdict: GO** — build the terminal on this architecture in Phase 1
  with Canvas2D as the initial renderer and WebGPU behind the same interface,
  ready to flip when hardware numbers land.

## 7. Follow-ups and reproduction

- [ ] Phase 1: re-run `keystroke`/`frame`/`cat` on hardware GPU; flip primary
      renderer if WebGPU ≤ 8 ms keystroke→pixel.
- [ ] Phase 1: xterm.js baseline row in this report's tables.
- [ ] Phase 1: ligature/shaping evaluation (HarfBuzz-class, WASM).
- [ ] Phase 2: full UAX #9 bidi; selection via grapheme clusters end-to-end.
- [ ] Phase 1: font-fallback chains → atlas re-upload strategy (currently
      whole-atlas re-upload on `ensureGlyphs`).

```sh
npm test                                                  # 532+ tests incl. 14 Unicode/terminal
npm run bench:browser -- --suite terminal --out /tmp/t.json
WNX_BROWSER=... npm run bench:browser -- --suite terminal  # with a Chromium binary
```

Environments for all spikes: see the caveats in `docs/spikes/README.md`.
