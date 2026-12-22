/**
 * Spike F suite: the terminal renderer ADR-0009 proposes, measured against
 * the fallback it mandates and the library it replaces.
 *
 * Three renderers, same host, same 120x30 grid, same DejaVu Sans Mono atlas:
 *
 *  - **WebGPU glyph atlas** — the ADR's design: one persistent atlas
 *    texture, per-instance quads, full-grid redraw per frame (damage
 *    tracking would only shrink this; full redraw is the conservative
 *    number).
 *  - **Canvas2D atlas fallback** — drawImage per cell from the same atlas.
 *  - **xterm.js** — the bootstrap dependency being replaced: write+parse
 *    rate for `cat`, and write→next-rAF for a keystroke.
 *
 * Cases:
 *  - `cat-throughput`: how fast a full screen of new lines can be pushed
 *    (kcells/s; higher wins).
 *  - `keystroke-latency`: one changed cell (or one typed char) to the next
 *    animation frame (ms; lower wins), with the redraw-only CPU cost in
 *    stats for the WebGPU/Canvas pair.
 *  - `atlas-memory`: atlas bytes vs glyph coverage (ADR-0009 must-produce
 *    #3).
 *
 * Caveats carried into the report: WebGPU queue completion is not awaitable
 * in this Chromium build (spike D), so WebGPU timings are submission +
 * presentation-boundary; xterm's renderer is async behind its write path,
 * so its cat number is write+parse rate.
 *
 * Browser-only; runs via `npm run bench:browser -- --suite terminal`.
 */

/// <reference types="@webgpu/types" />

import { Terminal } from '@xterm/xterm';
import type { BenchCase, Outcome, Suite } from '../src/types.ts';
import monoFont from 'dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf';

const COLS = 120;
const ROWS = 30;
const CELL_W = 16;
const CELL_H = 24;
const ATLAS = 1024;
const GRID_W = COLS * CELL_W; // 1920
const GRID_H = ROWS * CELL_H; // 720
const CAT_ITERS = 40;
const KEY_TRIALS = 40;

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function nextFrame(): Promise<void> {
  return new Promise((r) => requestAnimationFrame(() => r()));
}

// -- font + atlas -------------------------------------------------------------

interface Atlas {
  canvas: HTMLCanvasElement;
  /** code point -> atlas rect */
  rects: Map<number, { x: number; y: number }>;
  glyphCount: number;
  rasterMs: number;
}

let atlasPromise: Promise<Atlas> | undefined;

async function loadFont(): Promise<void> {
  const face = new FontFace('DejaVuSansMono', `url(${monoFont})`);
  await face.load();
  document.fonts.add(face);
}

/** Glyph set: printable ASCII + CJK + emoji samples (the ADR's "we own Unicode" surfaces). */
function glyphCodePoints(): number[] {
  const cps: number[] = [];
  for (let cp = 0x20; cp <= 0x7e; cp++) cps.push(cp);
  for (let cp = 0x4e00; cp < 0x4e00 + 64; cp++) cps.push(cp); // CJK sample
  for (let cp = 0x1f300; cp < 0x1f300 + 24; cp++) cps.push(cp); // emoji sample
  for (let cp = 0x0410; cp <= 0x044f; cp++) cps.push(cp); // Cyrillic
  return cps;
}

function buildAtlas(): Promise<Atlas> {
  return (atlasPromise ??= (async () => {
    await loadFont();
    const t0 = performance.now();
    const canvas = document.createElement('canvas');
    canvas.width = ATLAS;
    canvas.height = ATLAS;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, ATLAS, ATLAS);
    ctx.font = `16px DejaVuSansMono`;
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#fff';
    const rects = new Map<number, { x: number; y: number }>();
    const perRow = Math.floor(ATLAS / CELL_W);
    let i = 0;
    for (const cp of glyphCodePoints()) {
      const x = (i % perRow) * CELL_W;
      const y = Math.floor(i / perRow) * CELL_H;
      if (y + CELL_H > ATLAS) break; // capacity guard
      // Wide glyphs (CJK/emoji) get two cells of room in the atlas.
      const wide = (cp >= 0x4e00 && cp < 0xa000) || cp >= 0x1f000;
      ctx.fillText(String.fromCodePoint(cp), x, y);
      rects.set(cp, { x, y });
      i += wide ? 2 : 1;
    }
    const glyphCount = rects.size;
    return { canvas, rects, glyphCount, rasterMs: performance.now() - t0 };
  })());
}

// -- grid ---------------------------------------------------------------------

interface Cell {
  cp: number;
  fg: number; // 0xRRGGBB
}

function makeGrid(): Cell[] {
  const pool = glyphCodePoints();
  const grid: Cell[] = new Array(COLS * ROWS);
  for (let i = 0; i < grid.length; i++) {
    grid[i] = { cp: pool[i % pool.length]!, fg: 0x22cc66 };
  }
  return grid;
}

/** Simulate `cat`: scroll 30 fresh lines in. */
function scrollLines(grid: Cell[], iter: number): void {
  // `cat` of a fresh block: the whole screen is new content.
  const pool = glyphCodePoints();
  grid.length = 0;
  for (let i = 0; i < COLS * ROWS; i++) {
    grid.push({
      cp: pool[(iter * 31 + i * 7) % pool.length]!,
      fg: (iter * 9973 + i) & 0xffffff,
    });
  }
}

// -- WebGPU renderer ----------------------------------------------------------

interface Renderer {
  /** Redraw the whole grid (submit or draw). */
  redraw(grid: Cell[]): void;
  /** CPU cost of one redraw, ms. */
  redrawMs(grid: Cell[]): number;
  dispose(): void;
}

async function makeWebGpuRenderer(atlas: Atlas): Promise<Renderer> {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const canvas = document.createElement('canvas');
  canvas.width = GRID_W;
  canvas.height = GRID_H;
  canvas.style.position = 'fixed';
  canvas.style.left = '-9999px';
  document.body.appendChild(canvas);
  const context = canvas.getContext('webgpu')!;
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  const atlasTex = device.createTexture({
    size: [ATLAS, ATLAS],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.copyExternalImageToTexture({ source: atlas.canvas }, { texture: atlasTex }, [ATLAS, ATLAS]);

  const module = device.createShaderModule({
    code: `
      struct VsOut {
        @builtin(position) pos: vec4f,
        @location(0) uv: vec2f,
        @location(1) color: vec4f,
      };
      @vertex fn vs(
        @builtin(vertex_index) vi: u32,
        @builtin(instance_index) ii: u32,
        @location(0) uvRect: vec4f,
        @location(1) fg: vec4f,
      ) -> VsOut {
        var corners = array<vec2f, 6>(
          vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(0.0, 1.0),
          vec2f(1.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0),
        );
        let c = corners[vi];
        let col = f32(ii % ${COLS}u);
        let row = f32(ii / ${COLS}u);
        let px = vec2f((col + c.x) * ${CELL_W}.0, (row + c.y) * ${CELL_H}.0);
        let ndc = vec2f(px.x / ${GRID_W}.0 * 2.0 - 1.0, 1.0 - px.y / ${GRID_H}.0 * 2.0);
        var out: VsOut;
        out.pos = vec4f(ndc, 0.0, 1.0);
        out.uv = mix(uvRect.xy, uvRect.zw, c);
        out.color = fg;
        return out;
      }
      @group(0) @binding(0) var atlas: texture_2d<f32>;
      @group(0) @binding(1) var samp: sampler;
      @fragment fn fs(in: VsOut) -> @location(0) vec4f {
        let a = textureSample(atlas, samp, in.uv);
        if (a.a < 0.5) { discard; }
        return vec4f(in.color.rgb, 1.0);
      }`,
  });
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module,
      entryPoint: 'vs',
      buffers: [
        {
          arrayStride: 8 * 4,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x4' },
            { shaderLocation: 1, offset: 16, format: 'float32x4' },
          ],
          stepMode: 'instance',
        },
      ],
    },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const sampler = device.createSampler({ minFilter: 'nearest', magFilter: 'nearest' });
  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: atlasTex.createView() },
      { binding: 1, resource: sampler },
    ],
  });

  const cells = COLS * ROWS;
  const data = new Float32Array(cells * 8);
  const buffer = device.createBuffer({
    size: data.byteLength,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const encode = (grid: Cell[]): void => {
    for (let i = 0; i < cells; i++) {
      const cell = grid[i]!;
      const rect = atlas.rects.get(cell.cp) ?? atlas.rects.get(0x3f)!; // '?'
      const o = i * 8;
      data[o] = rect.x / ATLAS;
      data[o + 1] = rect.y / ATLAS;
      data[o + 2] = (rect.x + CELL_W) / ATLAS;
      data[o + 3] = (rect.y + CELL_H) / ATLAS;
      data[o + 4] = ((cell.fg >> 16) & 0xff) / 255;
      data[o + 5] = ((cell.fg >> 8) & 0xff) / 255;
      data[o + 6] = (cell.fg & 0xff) / 255;
      data[o + 7] = 1;
    }
    device.queue.writeBuffer(buffer, 0, data);
    const enc = device.createCommandEncoder();
    const pass = enc.beginRenderPass({
      colorAttachments: [
        {
          view: context.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.setVertexBuffer(0, buffer);
    pass.draw(6, cells);
    pass.end();
    device.queue.submit([enc.finish()]);
  };

  return {
    redraw: encode,
    redrawMs: (grid) => {
      const t0 = performance.now();
      encode(grid);
      return performance.now() - t0;
    },
    dispose: () => {
      atlasTex.destroy();
      buffer.destroy();
      device.destroy();
      canvas.remove();
    },
  };
}

// -- Canvas2D fallback renderer -----------------------------------------------

function makeCanvasRenderer(atlas: Atlas): Renderer {
  const canvas = document.createElement('canvas');
  canvas.width = GRID_W;
  canvas.height = GRID_H;
  canvas.style.position = 'fixed';
  canvas.style.left = '-9999px';
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d')!;

  const encode = (grid: Cell[]): void => {
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const cell = grid[row * COLS + col]!;
        const rect = atlas.rects.get(cell.cp) ?? atlas.rects.get(0x3f)!;
        ctx.drawImage(
          atlas.canvas,
          rect.x,
          rect.y,
          CELL_W,
          CELL_H,
          col * CELL_W,
          row * CELL_H,
          CELL_W,
          CELL_H,
        );
      }
    }
  };

  return {
    redraw: encode,
    redrawMs: (grid) => {
      const t0 = performance.now();
      encode(grid);
      return performance.now() - t0;
    },
    dispose: () => canvas.remove(),
  };
}

// -- xterm.js -----------------------------------------------------------------

function makeXterm(): { term: Terminal; dispose(): void } {
  const host = document.createElement('div');
  host.style.position = 'fixed';
  host.style.left = '-9999px';
  host.style.width = `${GRID_W}px`;
  host.style.height = `${GRID_H}px`;
  document.body.appendChild(host);
  const term = new Terminal({
    cols: COLS,
    rows: ROWS,
    fontSize: 16,
    fontFamily: 'DejaVuSansMono, monospace',
    scrollback: 10_000,
    disableStdin: true,
    // Keep xterm's own layout deterministic in a headless page.
    convertEol: true,
  });
  term.open(host);
  return {
    term,
    dispose: () => {
      term.dispose();
      host.remove();
    },
  };
}

// -- cases -------------------------------------------------------------------

function catThroughputCase(): BenchCase {
  const metric = {
    name: 'kcells/s',
    value: (_best: { ms: number }, stats?: Record<string, number>) => stats?.kcells ?? Number.NaN,
    digits: 1,
    lowerIsBetter: false,
  };

  const ours = (kind: 'webgpu' | 'canvas2d') => async (): Promise<Outcome> => {
    const atlas = await buildAtlas();
    const renderer = kind === 'webgpu' ? await makeWebGpuRenderer(atlas) : makeCanvasRenderer(atlas);
    try {
      const grid = makeGrid();
      renderer.redraw(grid); // warm-up
      await nextFrame();
      const t0 = performance.now();
      for (let i = 0; i < CAT_ITERS; i++) {
        scrollLines(grid, i);
        renderer.redraw(grid);
      }
      // Drain: let presentation catch up (WebGPU completion itself is not
      // awaitable in this build — spike D).
      await nextFrame();
      await nextFrame();
      const wall = performance.now() - t0;
      const cells = COLS * ROWS * CAT_ITERS;
      return {
        ms: wall,
        instructions: CAT_ITERS,
        stats: {
          totalMs: round(wall),
          kcells: round(cells / wall), // cells per ms = kcells/s
          perFrameMs: round(wall / CAT_ITERS),
        },
        meta: { iters: CAT_ITERS, grid: `${COLS}x${ROWS}` },
      };
    } finally {
      renderer.dispose();
    }
  };

  const xterm = async (): Promise<Outcome> => {
    const atlas = await buildAtlas();
    void atlas;
    const { term, dispose } = makeXterm();
    try {
      const line = 'x'.repeat(COLS - 2);
      await new Promise<void>((r) => term.write('warm\r\n', r));
      const t0 = performance.now();
      for (let i = 0; i < CAT_ITERS; i++) {
        const block: string[] = [];
        for (let r = 0; r < ROWS; r++) block.push(`${line}\r\n`);
        await new Promise<void>((r) => term.write(block.join(''), r));
      }
      await nextFrame();
      await nextFrame();
      const wall = performance.now() - t0;
      const cells = COLS * ROWS * CAT_ITERS;
      return {
        ms: wall,
        instructions: CAT_ITERS,
        stats: {
          totalMs: round(wall),
          kcells: round(cells / wall),
          perFrameMs: round(wall / CAT_ITERS),
        },
        meta: { iters: CAT_ITERS, grid: `${COLS}x${ROWS}`, note: 'write+parse rate, renderer async' },
      };
    } finally {
      dispose();
    }
  };

  return {
    name: 'cat-throughput',
    description: `Push ${CAT_ITERS} full screens of new lines through a ${COLS}x${ROWS} grid — kcells/s (higher wins; WebGPU numbers are submission + presentation-drain, xterm is write+parse rate)`,
    showMeta: true,
    metric,
    variants: [
      { name: 'WebGPU glyph atlas', run: ours('webgpu') },
      { name: 'Canvas2D atlas fallback', run: ours('canvas2d') },
      { name: 'xterm.js (write+parse)', run: xterm },
    ],
  };
}

function keystrokeLatencyCase(): BenchCase {
  const ours = (kind: 'webgpu' | 'canvas2d') => async (): Promise<Outcome> => {
    const atlas = await buildAtlas();
    const renderer = kind === 'webgpu' ? await makeWebGpuRenderer(atlas) : makeCanvasRenderer(atlas);
    try {
      const grid = makeGrid();
      renderer.redraw(grid);
      await nextFrame();
      const e2e: number[] = [];
      const raw: number[] = [];
      for (let t = 0; t < KEY_TRIALS; t++) {
        const idx = (t * 7919) % grid.length;
        grid[idx] = { cp: 0x41 + (t % 26), fg: 0xffcc00 };
        const t0 = performance.now();
        raw.push(renderer.redrawMs(grid));
        await nextFrame(); // presentation boundary
        e2e.push(performance.now() - t0);
      }
      return {
        ms: median(e2e),
        instructions: KEY_TRIALS,
        stats: {
          e2eMedianMs: round(median(e2e)),
          redrawMedianMs: round(median(raw)),
          e2eMaxMs: round(Math.max(...e2e)),
        },
        meta: { trials: KEY_TRIALS },
      };
    } finally {
      renderer.dispose();
    }
  };

  const xterm = async (): Promise<Outcome> => {
    await buildAtlas();
    const { term, dispose } = makeXterm();
    try {
      await new Promise<void>((r) => term.write('warm\r\n', r));
      const e2e: number[] = [];
      for (let t = 0; t < KEY_TRIALS; t++) {
        const t0 = performance.now();
        await new Promise<void>((r) => term.write(String.fromCharCode(0x41 + (t % 26)), r));
        await nextFrame();
        e2e.push(performance.now() - t0);
      }
      return {
        ms: median(e2e),
        instructions: KEY_TRIALS,
        stats: { e2eMedianMs: round(median(e2e)), e2eMaxMs: round(Math.max(...e2e)) },
        meta: { trials: KEY_TRIALS },
      };
    } finally {
      dispose();
    }
  };

  return {
    name: 'keystroke-latency',
    description: `One changed cell (or typed char) to the next animation frame, median of ${KEY_TRIALS} trials — ms, lower wins; stats carry the redraw-only CPU cost`,
    showMeta: true,
    metric: { name: 'ms e2e', value: (best) => best.ms, digits: 2, lowerIsBetter: true },
    variants: [
      { name: 'WebGPU glyph atlas', run: ours('webgpu') },
      { name: 'Canvas2D atlas fallback', run: ours('canvas2d') },
      { name: 'xterm.js', run: xterm },
    ],
  };
}

function atlasMemoryCase(): BenchCase {
  return {
    name: 'atlas-memory',
    description:
      'Glyph atlas size vs font coverage (ADR-0009 must-produce #3): allocated texture bytes, packed glyph bytes, coverage; rasterisation time recorded too',
    showMeta: true,
    metric: { name: 'MiB allocated', value: (best) => best.ms, digits: 2, lowerIsBetter: true },
    variants: [
      {
        name: 'probe',
        run: async (): Promise<Outcome> => {
          const atlas = await buildAtlas();
          const allocated = ATLAS * ATLAS * 4;
          const packed = atlas.glyphCount * CELL_W * CELL_H * 4;
          const capacity = Math.floor(ATLAS / CELL_W) * Math.floor(ATLAS / CELL_H);
          return {
            ms: allocated / (1024 * 1024),
            instructions: 1,
            stats: {
              allocatedKiB: round(allocated / 1024),
              packedKiB: round(packed / 1024),
              glyphCount: atlas.glyphCount,
              cellCapacity: capacity,
              coveragePct: round((atlas.glyphCount / capacity) * 100),
              rasterMs: round(atlas.rasterMs),
            },
            meta: {
              atlas: `${ATLAS}x${ATLAS} rgba8`,
              font: 'DejaVu Sans Mono 16px',
              set: 'ASCII+CJK64+emoji24+Cyrillic',
            },
          };
        },
      },
    ],
  };
}

// -- suite -------------------------------------------------------------------

export function terminalAvailable(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator;
}

export function terminalSuite(): Suite {
  return {
    id: 'terminal',
    title: 'Spike F: WebGPU glyph-atlas terminal vs Canvas2D fallback vs xterm.js',
    spike: 'F',
    cases: [catThroughputCase(), keystrokeLatencyCase(), atlasMemoryCase()],
  };
}
