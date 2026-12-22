/**
 * Spike F — Unicode conformance pass (ADR-0009 deliverable 2), unit level:
 * widths, grapheme clusters (ZWJ/combining), bidi basics, IME composition.
 * Vectors are the standard reference values for these properties.
 */
import { describe, expect, it } from 'vitest';
import {
  baseDirection,
  charWidth,
  CompositionBuffer,
  graphemes,
  stringWidth,
  visualOrder,
} from '../src/terminal/unicode.js';
import { ATTR_COMPOSING, CellGrid } from '../src/terminal/cells.js';

describe('charWidth / stringWidth', () => {
  it('ASCII and Latin-1 are width 1', () => {
    expect(charWidth('a'.codePointAt(0)!)).toBe(1);
    expect(charWidth('é'.codePointAt(0)!)).toBe(1);
    expect(stringWidth('hello')).toBe(5);
  });

  it('CJK is width 2', () => {
    expect(charWidth('中'.codePointAt(0)!)).toBe(2);
    expect(charWidth('한'.codePointAt(0)!)).toBe(2);
    expect(stringWidth('日本語')).toBe(6);
  });

  it('common emoji are width 2', () => {
    expect(charWidth('😀'.codePointAt(0)!)).toBe(2);
    expect(charWidth('🚀'.codePointAt(0)!)).toBe(2);
  });

  it('combining marks and variation selectors are width 0', () => {
    expect(charWidth(0x0301)).toBe(0);
    expect(stringWidth('é')).toBe(1); // e + combining acute
    expect(stringWidth('a\u0301b')).toBe(2);
  });

  it('ZWJ family sequence counts as one wide grapheme', () => {
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'; // 👨‍👩‍👧
    expect(graphemes(family)).toHaveLength(1);
    expect(stringWidth(family)).toBe(2);
  });
});

describe('grapheme clusters (selection correctness)', () => {
  it('segments flags and clusters, not code points', () => {
    expect(graphemes('\u{1F1EF}\u{1F1F5}')).toHaveLength(1); // 🇯🇵 flag
    expect(graphemes('abc')).toHaveLength(3);
    expect(graphemes('é')).toHaveLength(1);
  });
});

describe('bidi basics', () => {
  it('detects base direction from first strong character', () => {
    expect(baseDirection('hello שלום')).toBe('ltr');
    expect(baseDirection('שלום hello')).toBe('rtl');
    expect(baseDirection('123 !')).toBe('neutral');
  });

  it('reorders pure RTL lines for visual display', () => {
    expect(visualOrder('שלום', 'rtl')).toBe('םולש'); // glyphs in visual LTR order
    expect(visualOrder('abc', 'ltr')).toBe('abc');
  });
});

describe('IME composition buffer', () => {
  it('start → update → commit flow', () => {
    const c = new CompositionBuffer();
    c.start();
    c.update('にほ');
    expect(c.active).toBe(true);
    expect(c.text).toBe('にほ');
    c.update('にほん');
    expect(c.commit()).toBe('にほん');
    expect(c.active).toBe(false);
  });

  it('cancel discards the composition', () => {
    const c = new CompositionBuffer();
    c.start();
    c.update('ñ');
    c.cancel();
    expect(c.text).toBe('');
    expect(c.active).toBe(false);
  });
});

describe('CellGrid damage tracking (ADR-0009: renderers are pure functions of damage)', () => {
  it('reports only changed cells', () => {
    const g = new CellGrid(80, 24);
    g.damageAll();
    expect(g.takeDamage()).toHaveLength(80 * 24);
    expect(g.takeDamage()).toHaveLength(0);
    g.set(3, 5, 'x');
    g.set(4, 5, 'y');
    expect(g.takeDamage().sort((a, b) => a - b)).toEqual([g.index(3, 5), g.index(4, 5)]);
  });

  it('wide glyphs damage their continuation cell too', () => {
    const g = new CellGrid(80, 24);
    g.set(10, 2, '中');
    const d = g.takeDamage().sort((a, b) => a - b);
    expect(d).toEqual([g.index(10, 2), g.index(11, 2)]);
  });

  it('write() advances by display width', () => {
    const g = new CellGrid(80, 24);
    const consumed = g.write(0, 0, 'a中b');
    expect(consumed).toBe(4); // 1 + 2 + 1
  });

  it('marks composing attribute for IME display', () => {
    const g = new CellGrid(80, 24);
    g.set(0, 0, 'に', { attrs: ATTR_COMPOSING });
    expect(g.cells[0]!.attrs & ATTR_COMPOSING).toBeTruthy();
  });
});
