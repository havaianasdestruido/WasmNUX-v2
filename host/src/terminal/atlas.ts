/**
 * Glyph atlas (Spike F, ADR-0009): a persistent GPU texture of rasterised
 * glyphs. This is the CPU half — packing + rasterisation into an atlas
 * canvas — plus the memory numbers the spike must report.
 *
 * Rasterisation uses OffscreenCanvas 2D (browser-only); the packing math is
 * pure so it is unit-testable in Node.
 */

export interface AtlasSlot {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
}

export interface AtlasMemory {
  /** Edge length of the atlas texture in pixels. */
  sizePx: number;
  /** RGBA8 bytes. */
  bytes: number;
  /** Grid slots (sizePx/cellW × sizePx/cellH). */
  slots: number;
  /** Glyphs actually rasterised. */
  glyphs: number;
  /** slots − glyphs. */
  free: number;
}

/** Pure slot layout: row-major grid of cellW×cellH slots. */
export function slotFor(index: number, cellW: number, cellH: number, sizePx: number): AtlasSlot {
  const perRow = Math.floor(sizePx / cellW);
  const col = index % perRow;
  const row = Math.floor(index / perRow);
  const x = col * cellW;
  const y = row * cellH;
  return {
    u0: x / sizePx,
    v0: y / sizePx,
    u1: (x + cellW) / sizePx,
    v1: (y + cellH) / sizePx,
  };
}

export interface AtlasOptions {
  cellW: number;
  cellH: number;
  sizePx?: number;
  font?: string;
}

export class GlyphAtlas {
  readonly cellW: number;
  readonly cellH: number;
  readonly sizePx: number;
  readonly font: string;
  /** code point → slot */
  private readonly slots = new Map<number, AtlasSlot>();
  private canvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  constructor(opts: AtlasOptions) {
    this.cellW = opts.cellW;
    this.cellH = opts.cellH;
    this.sizePx = opts.sizePx ?? 2048;
    this.font = opts.font ?? `16px "DejaVu Sans Mono", monospace`;
  }

  private ensureCanvas(): OffscreenCanvasRenderingContext2D {
    if (!this.canvas) {
      this.canvas = new OffscreenCanvas(this.sizePx, this.sizePx);
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: false })!;
      this.ctx.clearRect(0, 0, this.sizePx, this.sizePx);
      this.ctx.font = this.font;
      this.ctx.textBaseline = 'top';
      this.ctx.fillStyle = '#fff';
    }
    return this.ctx!;
  }

  has(cp: number): boolean {
    return this.slots.has(cp);
  }

  slot(cp: number): AtlasSlot | undefined {
    return this.slots.get(cp);
  }

  /** Rasterise any missing glyphs of `text` into the atlas. */
  ensure(text: string): void {
    const ctx = this.ensureCanvas();
    for (const ch of text) {
      const cp = ch.codePointAt(0)!;
      if (this.slots.has(cp)) continue;
      if (cp === 0x20 || cp === 0x09) {
        // space has no ink; give it a slot anyway so UVs exist
        this.slots.set(cp, slotFor(this.slots.size, this.cellW, this.cellH, this.sizePx));
        continue;
      }
      const index = this.slots.size;
      if ((index + 1) * this.cellW * this.cellH > this.sizePx * this.sizePx) {
        throw new Error(`glyph atlas full at ${index} glyphs (${this.sizePx}px)`);
      }
      const slot = slotFor(index, this.cellW, this.cellH, this.sizePx);
      this.slots.set(cp, slot);
      const x = slot.u0 * this.sizePx;
      const y = slot.v0 * this.sizePx;
      ctx.fillText(ch, x, y);
    }
  }

  /** The atlas bitmap for GPU upload (createImageBitmap / copyExternal…). */
  bitmap(): ImageBitmap | OffscreenCanvas {
    this.ensureCanvas();
    return this.canvas!;
  }

  memory(): AtlasMemory {
    const perRow = Math.floor(this.sizePx / this.cellW);
    const slots = perRow * Math.floor(this.sizePx / this.cellH);
    return {
      sizePx: this.sizePx,
      bytes: this.sizePx * this.sizePx * 4,
      slots,
      glyphs: this.slots.size,
      free: Math.max(0, slots - this.slots.size),
    };
  }
}

/** Measure the monospace cell for a font (browser-only). */
export function measureCell(font: string): { cellW: number; cellH: number } {
  const c = new OffscreenCanvas(8, 8);
  const ctx = c.getContext('2d')!;
  ctx.font = font;
  const m = ctx.measureText('M');
  return {
    cellW: Math.max(1, Math.ceil(m.width)),
    cellH: Math.max(1, Math.ceil((m.fontBoundingBoxAscent ?? 16) + (m.fontBoundingBoxDescent ?? 4))),
  };
}
