/**
 * Terminal cell grid — ADR-0009: "text state and presentation are separate."
 * The grid is the single source of truth; renderers are pure functions of a
 * damage region. Node-safe (no DOM) so the state machine is unit-testable.
 *
 * Spike F (Phase 0) provides the model the WebGPU/Canvas2D renderers consume.
 */

export interface Cell {
  /** Grapheme cluster displayed in the cell (wide chars occupy two cells:
   *  the second is a continuation with cp=''). */
  cp: string;
  /** Packed RGBA (0xRRGGBBAA). */
  fg: number;
  bg: number;
  /** Bit0 bold, bit1 underline, bit2 inverse, bit3 composing (IME). */
  attrs: number;
}

export const ATTR_BOLD = 1;
export const ATTR_UNDERLINE = 2;
export const ATTR_INVERSE = 4;
export const ATTR_COMPOSING = 8;

import { charWidth } from './unicode.js';

export function makeCell(cp = ' ', fg = 0xffffffff, bg = 0x000000ff): Cell {
  return { cp, fg, bg, attrs: 0 };
}

export class CellGrid {
  readonly cols: number;
  readonly rows: number;
  readonly cells: Cell[];
  /** Indices of cells changed since the last takeDamage(). */
  private readonly dirty = new Set<number>();

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.cells = new Array(cols * rows).fill(null).map(() => makeCell());
  }

  index(x: number, y: number): number {
    return y * this.cols + x;
  }

  set(x: number, y: number, cp: string, opts?: Partial<Omit<Cell, 'cp'>>): void {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const i = this.index(x, y);
    const c = this.cells[i]!;
    c.cp = cp;
    if (opts) {
      if (opts.fg !== undefined) c.fg = opts.fg;
      if (opts.bg !== undefined) c.bg = opts.bg;
      if (opts.attrs !== undefined) c.attrs = opts.attrs;
    }
    this.dirty.add(i);
    const w = cp ? charWidth(cp.codePointAt(0)!) : 1;
    if (w === 2 && cp !== '') {
      // continuation cell to the right of a wide glyph
      if (x + 1 < this.cols) {
        const j = this.index(x + 1, y);
        const cont = this.cells[j]!;
        cont.cp = '';
        this.dirty.add(j);
      }
    }
  }

  /** Write a string starting at (x,y); returns cells consumed. */
  write(x: number, y: number, text: string, opts?: Partial<Omit<Cell, 'cp'>>): number {
    let cx = x;
    for (const ch of text) {
      if (cx >= this.cols) break;
      this.set(cx, y, ch, opts);
      cx += Math.max(1, charWidth(ch.codePointAt(0)!));
    }
    return cx - x;
  }

  damageAll(): void {
    for (let i = 0; i < this.cells.length; i++) this.dirty.add(i);
  }

  clearDirty(): void {
    this.dirty.clear();
  }

  /** Snapshot + clear the damage set. */
  takeDamage(): number[] {
    const out = [...this.dirty];
    this.dirty.clear();
    return out;
  }

  get dirtyCount(): number {
    return this.dirty.size;
  }
}
