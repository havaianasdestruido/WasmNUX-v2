/**
 * Canvas2D fallback renderer (ADR-0009): the same cell grid, no atlas —
 * fillRect + fillText per damaged cell. Tier 2/3 path behind the same
 * interface as the WebGPU renderer.
 */

import type { CellGrid } from './cells.js';

export class Canvas2DRenderer {
  readonly kind = 'canvas2d' as const;
  private readonly ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  readonly cellW: number;
  readonly cellH: number;
  readonly font: string;

  constructor(
    canvas: HTMLCanvasElement | OffscreenCanvas,
    grid: CellGrid,
    opts: { cellW: number; cellH: number; font: string },
  ) {
    this.cellW = opts.cellW;
    this.cellH = opts.cellH;
    this.font = opts.font;
    canvas.width = grid.cols * this.cellW;
    canvas.height = grid.rows * this.cellH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('2d context unavailable');
    this.ctx = ctx as CanvasRenderingContext2D;
  }

  /** Pure function of the damage region (ADR-0009). */
  render(grid: CellGrid, damage: readonly number[]): void {
    const ctx = this.ctx;
    ctx.font = this.font;
    ctx.textBaseline = 'top';
    for (const i of damage) {
      const cell = grid.cells[i]!;
      const x = (i % grid.cols) * this.cellW;
      const y = Math.floor(i / grid.cols) * this.cellH;
      const inverse = (cell.attrs & 4) !== 0;
      const bg = inverse ? cell.fg : cell.bg;
      const fg = inverse ? cell.bg : cell.fg;
      ctx.fillStyle = rgba(bg);
      ctx.fillRect(x, y, this.cellW * (cell.cp.length > 1 ? 2 : 1), this.cellH);
      if (cell.cp && cell.cp !== ' ') {
        ctx.fillStyle = rgba(fg);
        ctx.fillText(cell.cp, x, y);
      }
      if (cell.attrs & 2) {
        // underline
        ctx.fillStyle = rgba(fg);
        ctx.fillRect(x, y + this.cellH - 2, this.cellW, 1);
      }
      if (cell.attrs & 8) {
        // IME composing: dotted-style bar under the cluster
        ctx.fillStyle = rgba(fg);
        ctx.fillRect(x, y + this.cellH - 1, this.cellW, 1);
      }
    }
  }
}

function rgba(packed: number): string {
  const r = (packed >>> 24) & 0xff;
  const g = (packed >>> 16) & 0xff;
  const b = (packed >>> 8) & 0xff;
  const a = (packed & 0xff) / 255;
  return `rgba(${r},${g},${b},${a})`;
}
