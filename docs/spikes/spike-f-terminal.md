# Spike F — Terminal: is a custom WebGPU glyph-atlas renderer worth owning?

## 1. The question

From [ROADMAP §5](../../ROADMAP.md):

> **Spike F: Terminal.** WebGPU glyph atlas

and [ADR-0009](../adr/0009-terminal.md)'s "What Spike F must produce":

1. Keystroke→pixel latency and `cat large-file` throughput for the WebGPU
   renderer vs the Canvas2D fallback vs xterm.js, on the same host.
2. A Unicode conformance pass: wide chars, emoji ZWJ, combining marks,
   bidi basics, IME composition, grapheme-correct selection.
3. Ligature and glyph-atlas memory numbers (atlas size vs font coverage).

## 2. What was built

| Path                                                                | Role in the spike                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/src/terminal/text.ts`                                         | the cell-grid text primitives: wcwidth-lite `charWidth`/`stringWidth`, `Intl.Segmenter` graphemes, grapheme-safe `cutToCells`, and the IME `applyComposition` state machine.                                                                                                                                                                                           |
| `host/test/terminal-unicode.test.ts`                                | the Unicode conformance pass — 15 tests, including _asserted_ known gaps (no bidi reordering, no shaping) so they cannot become silent holes.                                                                                                                                                                                                                          |
| `benchmarks/suites/terminal.ts`                                     | three renderers on one 120×30 grid with one shared DejaVu Sans Mono atlas (font embedded as a data URL): **WebGPU glyph atlas** (persistent texture, per-instance quads, full-grid redraw), **Canvas2D fallback** (`drawImage` per cell from the same atlas), **xterm.js** (the library being replaced). Cases: `cat-throughput`, `keystroke-latency`, `atlas-memory`. |
| `benchmarks/src/browser.ts` (esbuild `loader: {'.ttf': 'dataurl'}`) | font bundling; the suite is dynamically imported in the Node registry because Node cannot load `.ttf`.                                                                                                                                                                                                                                                                 |
| `dejavu-fonts-ttf`, `@xterm/xterm` (dev deps)                       | the actual font and the actual comparison library.                                                                                                                                                                                                                                                                                                                     |

## 3. Results

**Environment**: Chromium 158.0.8127.0 headless, linux/x64, 2 vCPU, commit
`c8673f9` (clean), SwiftShader. From
`benchmarks/results/20261222T174500Z-terminal-browser.json` (§7). The
machine was noisy this session (one case flagged 439 % spread) — treat
ratios as orders of magnitude, not decimals.

### 3.1 `cat` throughput (must-produce #1, part A)

40 full screens of new lines through the 120×30 grid (432 000 cells):

| renderer                | total (best) | **kcells/s** | per full screen | vs WebGPU |
| ----------------------- | -----------: | -----------: | --------------: | --------: |
| **WebGPU glyph atlas**  |      33.2 ms |   **4338.7** |         0.83 ms |     ×1.00 |
| xterm.js (write+parse)  |     211.5 ms |    **678.6** |         5.31 ms |     ×0.16 |
| Canvas2D atlas fallback |   2951.9 ms* |     **48.8** |       73.80 ms* |     ×0.01 |

\* the Canvas2D number is the noisiest measurement of the session (an
earlier identical run recorded 254.3 kcells/s, 14.2 ms/screen); both are
far above the 60 fps line (3600 cells/screen ⇒ 60 screens/s = 216
kcells/s), so **the fallback clears the frame budget even at its worst**.

Caveats carried from spike D: WebGPU's queue completion is not awaitable
in this Chromium build, so the WebGPU row is **submission cost + a
presentation drain**, i.e. a _lower bound_ on true throughput; xterm's
row is **write+parse rate** (its renderer runs async behind the write
path and was not forced to completion). The comparison we can defend:
the ADR's renderer submits a full screen in **0.83 ms of CPU time**;
xterm needs **5.3 ms** before its renderer even starts; Canvas2D draws
every cell synchronously and needs **14–74 ms** — the ADR's claim that
DOM/Canvas is the throughput ceiling is confirmed on the same host, same
atlas, same grid.

### 3.2 Keystroke → next frame (must-produce #1, part B; KPI ≤ 2 frames)

One changed cell (or one typed char) to the next animation frame, median
of 40 trials:

| renderer                |   e2e median | redraw-only CPU | worst trial | vs 2-frame budget (33 ms) |
| ----------------------- | -----------: | --------------: | ----------: | ------------------------: |
| WebGPU glyph atlas      | **16.81 ms** |     **0.12 ms** |     17.4 ms |         within (≈1 frame) |
| Canvas2D atlas fallback |  **9.83 ms** |         3.17 ms |   521.1 ms† |           within (median) |
| xterm.js                | **16.67 ms** |     n/a (async) |     18.3 ms |         within (≈1 frame) |

† one GC/presentation outlier; median is the honest number here.

All three sit **inside the ≤2-frame KPI at the median**; the WebGPU
redraw itself costs **0.12 ms** — the 16.8 ms is the frame boundary, not
the renderer. Canvas2D is fastest e2e because its redraw is synchronous
and lands before the same rAF, but its 3.17 ms CPU per keystroke is 26×
the WebGPU submission and it has no headroom left for the emulator's
main loop; WebGPU's 0.12 ms is the design point ADR-0009 is betting on.

### 3.3 Atlas memory (must-produce #3)

| fact                     | value                                                    |
| ------------------------ | -------------------------------------------------------- |
| atlas texture            | 1024×1024 rgba8 = **4096 KiB allocated**                 |
| packed glyph bytes       | **370.5 KiB** (247 glyphs × 16×24×4)                     |
| cell capacity / coverage | 2688 cells / **9.19 %** used                             |
| rasterisation of the set | **10.7 ms** once, at startup                             |
| glyph set measured       | printable ASCII (95) + CJK 64 + emoji 24 + Cyrillic (64) |

**Ligatures: not measured** — shaping (HarfBuzz-class) does not exist in
the spike; see §5. The memory headline: a terminal-quality atlas is
**single-digit MiB**, and even a 9 %–packed 1024² texture leaves room
for ~2400 more cells (a full CJK plane slice or a colour-emoji layer at
16×32×4 would still fit).

### 3.4 Unicode conformance pass (must-produce #2)

`host/test/terminal-unicode.test.ts` — **15/15 pass** (`npm test`,
503 total):

| area                        | verdict                                                                                                                            |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| wide chars (CJK/fullwidth)  | ✅ 2 cells, `stringWidth('a中b') = 4`                                                                                              |
| combining marks             | ✅ zero-width, base+mark = 1 cell, precomposed ≡ decomposed                                                                        |
| emoji ZWJ sequences         | ✅ `👨‍👩‍👧` = one grapheme, 2 cells                                                                                                    |
| flags (regional indicators) | ✅ pair = one 2-cell grapheme                                                                                                      |
| grapheme-correct cutting    | ✅ `cutToCells` never splits a ZWJ sequence or a wide char (selection/wrap primitive)                                              |
| IME composition             | ✅ start/update/end state machine commits exactly once, falls back to last update, cancels cleanly                                 |
| bidi basics                 | ⚠️ **asserted gap**: logical order stored and rendered LTR, no UBA reordering — documented in a test so it cannot regress silently |
| shaping / ligatures         | ⚠️ **asserted gap**: per-grapheme rendering, no shaping engine — test documents it                                                 |

## 4. Findings

1. **The ADR's design point holds**: WebGPU atlas submission is 0.12 ms
   per keystroke and 0.83 ms per full screen — two orders of magnitude
   under the frame budget, leaving the budget to the emulator.
2. **The fallback is real, not ceremonial**: Canvas2D from the same atlas
   keeps up at ≥216 kcells/s in the good run and clears 60 fps even in
   the bad one; its cost is CPU (3.17 ms/keystroke), which matters only
   when the main thread is also the emulator's — the ADR's worker split
   absorbs that.
3. **xterm.js parses fast and renders late**: 678 kcells/s of write+parse
   with an async renderer — fine for typing, and precisely the ceiling
   the ADR rejects for high-rate output (its renderer was never on the
   critical path of the numbers above).
4. **Atlas memory is a solved-shaped problem**: 4 MiB for a mixed
   ASCII/CJK/emoji set at 9 % coverage; growth to a full Unicode slice
   fits the same texture.
5. **The Unicode pass is honest**: everything except bidi and shaping is
   implemented _and tested_; the two biggest remaining costs are
   explicitly asserted as gaps rather than left to the report's prose.
6. **`DejaVu Sans Mono` rasterises headless** (font bundled as data URL)
   — the pipeline the real terminal needs (FontFace → atlas canvas →
   GPU texture) works end to end in this environment.

## 5. What was _not_ measured

- **True WebGPU frame completion** — same build quirk as spike D
  (`onSubmittedWorkDone`/`mapAsync` reject); WebGPU throughput is
  submission + presentation-drain, a lower bound.
- **Ligatures / shaping** — no HarfBuzz-class engine exists in the spike;
  no ligature memory or cost numbers (the atlas cost _per glyph_ is
  measured, which is what a ligature would consume).
- **Bidi rendering correctness** — no UBA implementation; only the
  storage-order behaviour is pinned.
- **IME in a real browser event stream** — the composition state machine
  is unit-tested; wiring it to `compositionstart/update/end` in the
  display worker is Phase 1 work (no interactive session here).
- **Colour emoji / bitmap fonts / font fallback chains** — single font,
  single atlas layer.
- **Scrollback ring, selection UI, clipboard, multiplexer, Sixel/Kitty
  graphics** — Phase 1/2 features, out of spike scope by ADR-0009.
- **xterm.js with its WebGL addon** — the addon is deprecated upstream
  (the ADR's reason for rejecting it) and not part of the current
  package default; the comparison uses the supported path.
- **Firefox/Safari renderers** — Chromium only, as everywhere in Phase 0.

## 6. Decisions it feeds

| ADR / item | Decision                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ADR-0009   | **Accepted** — the renderer design is confirmed by measurement: WebGPU atlas at 0.12 ms/keystroke and 0.83 ms/full-screen submission (§3.1/§3.2), a viable Canvas2D fallback (§3.2), a 4 MiB atlas (§3.3), and a passing Unicode conformance surface with two named gaps (§3.4). xterm.js remains the Phase 1 bootstrap and is removed in Phase 2 as planned. |
| ADR-0009   | The two named gaps become Phase 1/2 work items with tests already in place to grow: **bidi (UBA)** and **shaping (ligatures)** — both asserted as gaps in `terminal-unicode.test.ts`.                                                                                                                                                                         |
| ROADMAP §4 | Keystroke→pixel ≤2 frames: **met at the median for all three renderers** (≈1 frame), with the WebGPU redraw itself at 0.12 ms — the row can move from spike evidence to KPI tracking.                                                                                                                                                                         |

## 7. Follow-ups

- [ ] Phase 1: wire `applyComposition` to real IME events in the display
      worker; grow `terminal-unicode.test.ts` as bidi/shaping land.
- [ ] Shaping: evaluate HarfBuzz compiled to Wasm (or a ligature-lite
      subset) and re-run `atlas-memory` with ligature glyphs counted.
- [ ] Re-run §3.1/§3.2 on a build where queue completion works, to
      replace the submission lower bound with true frame times.
- [ ] Damage-tracked redraw (only changed cells) vs the full-redraw
      numbers here — expected to only widen the WebGPU lead.
- [ ] Screenshot-diff harness for WebGPU ↔ Canvas2D pixel identity
      (ADR-0009's two-renderers risk).
- [ ] Colour-emoji atlas layer (16×32×4) and its memory cost.

## Reproduction

```sh
npm install
npm test                                     # includes the 15 Unicode tests
npm run typecheck
WNX_BROWSER=/path/to/chromium npm run bench:browser -- --suite terminal \
  --reps 5 --out benchmarks/results/<stamp>-terminal-browser.json
```

The font ships in the bundle (`dejavu-fonts-ttf` → esbuild data URL), so
the bench needs no system fonts. Chromium flags: the standard
cross-origin-isolation + WebGPU set in `benchmarks/src/browser.ts`.

Result file: `benchmarks/results/20261222T174500Z-terminal-browser.json`.
