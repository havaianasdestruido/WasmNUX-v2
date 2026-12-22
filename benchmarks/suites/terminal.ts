/**
 * Spike F (ADR-0009): terminal renderer measurements — keystroke→pixel
 * (one-cell damage → GPU work done), full-frame redraw, `cat` throughput,
 * and glyph-atlas memory.
 *
 * Two renderers behind one interface (the ADR's design): the custom
 * WebGPU glyph-atlas renderer (offscreen — presentation excluded, see
 * spike-d) and the Canvas2D fallback. xterm.js is not measured here: it is
 * not wired until Phase 1's bootstrap terminal, and its DOM path has no
 * headless-present equivalent; the report records it as not-measured.
 */

import { CellGrid } from '../../host/src/terminal/cells.js';
import { CompositionBuffer, stringWidth, visualOrder } from '../../host/src/terminal/unicode.js';
import { GlyphAtlas, measureCell } from '../../host/src/terminal/atlas.js';
import { Canvas2DRenderer } from '../../host/src/terminal/render-canvas2d.js';
import { createWebGpuTerminalRenderer } from '../../host/src/terminal/render-webgpu.js';
import type { BenchCase, MetricSpec, Outcome, Suite } from '../src/types.js';

const FONT = '16px "DejaVu Sans Mono", monospace';
const COLS = 80;
const ROWS = 24;
const ASCII = Array.from({ length: 95 }, (_, i) => String.fromCharCode(0x20 + i)).join('');

type RenderKind = 'webgpu-atlas' | 'canvas2d';

interface Rig {
  grid: CellGrid;
  render: (damage: readonly number[]) => Promise<void>;
  destroy?: () => void;
  extra?: Record<string, unknown>;
}

function randomAscii(len: number): string {
  let out = '';
  for (let i = 0; i < len; i++) {
    out += ASCII.charAt((Math.random() * ASCII.length) | 0);
  }
  return out;
}

async function makeRig(kind: RenderKind): Promise<Rig> {
  const { cellW, cellH } = measureCell(FONT);
  const grid = new CellGrid(COLS, ROWS);
  if (kind === 'canvas2d') {
    const canvas = new OffscreenCanvas(COLS * cellW, ROWS * cellH);
    const r = new Canvas2DRenderer(canvas, grid, { cellW, cellH, font: FONT });
    // prime: fill once so later damage is representative
    grid.damageAll();
    r.render(grid, grid.takeDamage());
    return {
      grid,
      render: async (damage) => {
        r.render(grid, damage);
      },
      extra: { cellW, cellH },
    };
  }
  const atlas = new GlyphAtlas({ cellW, cellH, sizePx: 2048, font: FONT });
  atlas.ensure(ASCII);
  const r = await createWebGpuTerminalRenderer({ grid, atlas, cellW, cellH, font: FONT });
  grid.damageAll();
  await r.render(grid, grid.takeDamage());
  return {
    grid,
    render: (damage) => r.render(grid, damage),
    destroy: () => r.destroy(),
    extra: { cellW, cellH, atlas },
  };
}

const kindVariants = (runBody: (rig: Rig) => Promise<Outcome>) => [
  { name: 'webgpu-atlas', run: async () => runBody(await makeRig('webgpu-atlas')) },
  { name: 'canvas2d', run: async () => runBody(await makeRig('canvas2d')) },
];

const msMetric: MetricSpec = {
  name: 'ms/frame',
  lowerIsBetter: true,
  value: (best) => best.ms,
  digits: 4,
};

export function terminalSuite(): Suite | null {
  if (typeof document === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;

  const cases: BenchCase[] = [];

  cases.push({
    name: 'keystroke',
    description:
      'Keystroke→pixel proxy (ADR-0009): one damaged cell → renderer upload/draw → GPU work done (presentation excluded headless)',
    variants: kindVariants(async (rig) => {
      const frames = 30;
      const t0 = performance.now();
      for (let i = 0; i < frames; i++) {
        rig.grid.set((Math.random() * COLS) | 0, (Math.random() * ROWS) | 0, randomAscii(1));
        const damage = rig.grid.takeDamage();
        await rig.render(damage);
      }
      const total = performance.now() - t0;
      rig.destroy?.();
      return { ms: total / frames, instructions: 0, stats: {}, meta: { frames } };
    }),
    metric: msMetric,
    showMeta: true,
  });

  cases.push({
    name: 'frame',
    description: 'Full 80×24 redraw (damage-all) — the frame-cost ceiling for both renderers',
    variants: kindVariants(async (rig) => {
      const frames = 20;
      const t0 = performance.now();
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < COLS; c++) {
          rig.grid.set(c, (i + c) % ROWS, ASCII.charAt((c + i) % ASCII.length));
        }
        rig.grid.damageAll();
        const damage = rig.grid.takeDamage();
        await rig.render(damage);
      }
      const total = performance.now() - t0;
      rig.destroy?.();
      return { ms: total / frames, instructions: 0, stats: {}, meta: { frames } };
    }),
    metric: msMetric,
    showMeta: true,
  });

  cases.push({
    name: 'cat',
    description:
      '`cat` large-file throughput (ADR-0009 deliverable 1): append an 80-col line and render it, sustained for 2 s',
    variants: kindVariants(async (rig) => {
      const budgetMs = 2000;
      const t0 = performance.now();
      let lines = 0;
      while (performance.now() - t0 < budgetMs) {
        const row = lines % ROWS;
        rig.grid.write(0, row, randomAscii(COLS));
        const damage = rig.grid.takeDamage();
        await rig.render(damage);
        lines++;
      }
      const total = performance.now() - t0;
      rig.destroy?.();
      return { ms: total, instructions: 0, stats: { lines }, meta: {} };
    }),
    metric: {
      name: 'lines/s',
      lowerIsBetter: false,
      value: (best, stats) => (stats?.lines ?? 0) / (best.ms / 1000),
      digits: 0,
    },
    showMeta: true,
  });

  cases.push({
    name: 'atlas',
    description:
      'Glyph-atlas memory (ADR-0009 deliverable 3): pack ASCII + CJK + emoji samples into a 2048² atlas',
    variants: [
      {
        name: 'pack',
        run: async (): Promise<Outcome> => {
          const { cellW, cellH } = measureCell(FONT);
          const atlas = new GlyphAtlas({ cellW, cellH, sizePx: 2048, font: FONT });
          const sample = ASCII + '日本語テスト中文漢字한국어' + '😀🚀🇯🇵👨‍👩‍👧 café ácombining' + 'Ωλдом';
          const t0 = performance.now();
          atlas.ensure(sample);
          const ms = performance.now() - t0;
          const mem = atlas.memory();
          return {
            ms,
            instructions: 0,
            stats: {},
            meta: {
              ...mem,
              cellW,
              cellH,
              font: FONT,
              // sample graphemes: unique clusters in the sample string
              sampleGraphemes: new Set(sample).size,
            },
          };
        },
      },
    ],
    metric: {
      name: 'pack ms',
      lowerIsBetter: true,
      value: (best) => best.ms,
      digits: 3,
    },
    showMeta: true,
  });

  return {
    id: 'terminal',
    title: 'Spike F: WebGPU glyph-atlas terminal renderer',
    spike: 'F',
    cases,
    verify: async () => {
      // Unicode conformance is unit-tested (host/test/terminal-unicode.test.ts);
      // here we prove the renderers exist and the grid maths hold end-to-end.
      const { cellW, cellH } = measureCell(FONT);
      if (cellW < 4 || cellH < 8) throw new Error(`bad cell metrics ${cellW}x${cellH}`);
      const grid = new CellGrid(COLS, ROWS);
      grid.write(0, 0, 'ascii OK');
      grid.write(0, 1, '日本語 OK'); // wide
      grid.write(0, 2, 'éá combining OK');
      const wide = stringWidth('日本語');
      if (wide !== 6) throw new Error(`stringWidth(日本語)=${wide} want 6`);
      const rtl = visualOrder('שלום');
      if (!rtl) throw new Error('visualOrder empty');
      const comp = new CompositionBuffer();
      comp.start();
      comp.update('に');
      if (comp.commit() !== 'に') throw new Error('composition broken');
      if (!(grid.cells[0]!.cp === 'a')) throw new Error('grid write broken');
      // at least one renderer must construct
      const rig = await makeRig('canvas2d');
      await rig.render(rig.grid.takeDamage());
      rig.destroy?.();
    },
  };
}
