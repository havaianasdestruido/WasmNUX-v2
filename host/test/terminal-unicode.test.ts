/**
 * Spike F — Unicode conformance pass (ADR-0009 "What Spike F must
 * produce" item 2).
 *
 * These tests pin the *current* conformance surface of the cell-grid text
 * helpers: wide chars, combining marks, emoji ZWJ sequences, flags, grapheme
 * selection, and the IME composition state machine. Bidi reordering and
 * shaping/ligatures are deliberately absent and asserted as such, so the
 * report can list them as measured gaps rather than silent holes.
 */

import { describe, expect, it } from 'vitest';
import {
  applyComposition,
  charWidth,
  cutToCells,
  graphemeWidth,
  graphemes,
  stringWidth,
  type CompositionState,
} from '../src/terminal/text.ts';

describe('cell width (wcwidth-lite)', () => {
  it('ASCII is one cell, controls are zero', () => {
    expect(charWidth('a'.codePointAt(0)!)).toBe(1);
    expect(charWidth(' '.codePointAt(0)!)).toBe(1);
    expect(charWidth(0x09)).toBe(0); // tab: consumed by the parser, not the cell
    expect(charWidth(0x1b)).toBe(0); // ESC
    expect(charWidth(0x7f)).toBe(0); // DEL
  });

  it('East-Asian wide characters take two cells', () => {
    expect(charWidth('中'.codePointAt(0)!)).toBe(2);
    expect(charWidth('한'.codePointAt(0)!)).toBe(2);
    expect(charWidth('あ'.codePointAt(0)!)).toBe(2);
    expect(charWidth('０'.codePointAt(0)!)).toBe(2); // fullwidth digit
    expect(stringWidth('a中b')).toBe(4);
  });

  it('combining marks are zero-width', () => {
    const combining = 'é'; // e + COMBINING ACUTE ACCENT
    expect(combining.length).toBe(2);
    expect(stringWidth(combining)).toBe(1);
    expect(charWidth(combining.codePointAt(1)!)).toBe(0);
    const precomposed = 'é'; // é (single code point)
    expect(stringWidth(precomposed)).toBe(1);
    expect(stringWidth('ań̈b')).toBe(3);
  });

  it('astral symbols (surrogate pairs) count once', () => {
    expect(charWidth('🦀'.codePointAt(0)!)).toBe(2);
    expect(stringWidth('a🦀b')).toBe(4);
  });
});

describe('grapheme clusters (UAX #29 via Intl.Segmenter)', () => {
  it('emoji ZWJ sequences are one grapheme', () => {
    const family = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}'; // 👨‍👩‍👧
    expect(graphemes(family)).toHaveLength(1);
    expect(graphemeWidth(family)).toBe(2);
  });

  it('flags (regional indicator pairs) are one 2-cell grapheme', () => {
    const br = '\u{1F1E7}\u{1F1F7}'; // 🇧🇷
    expect(graphemes(br)).toHaveLength(1);
    expect(graphemeWidth(br)).toBe(2);
  });

  it('combining sequences stay attached to their base', () => {
    expect(graphemes('ȩ́')).toHaveLength(1);
    expect(graphemes('ȩ́')).toHaveLength(1);
  });

  it('plain runs split per code point', () => {
    expect(graphemes('abc')).toEqual(['a', 'b', 'c']);
  });
});

describe('grapheme-correct cutting (selection / wrap primitive)', () => {
  it('never splits a ZWJ emoji, even when it does not fit', () => {
    const family = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}';
    const cut = cutToCells(`${family}ab`, 1); // family needs 2 cells
    expect(cut.text).toBe('');
    expect(cut.width).toBe(0);
    const cut2 = cutToCells(`${family}ab`, 2);
    expect(cut2.text).toBe(family);
    expect(cut2.width).toBe(2);
    const cut3 = cutToCells(`${family}ab`, 3);
    expect(cut3.text).toBe(`${family}a`); // wide glyph + one ASCII
    expect(cut3.width).toBe(3);
  });

  it('cuts wide characters on cell boundaries', () => {
    expect(cutToCells('中中中', 4)).toEqual({ text: '中中', width: 4 });
    expect(cutToCells('中中中', 5)).toEqual({ text: '中中', width: 4 }); // no mid-glyph split
  });
});

describe('IME composition state machine', () => {
  const idle: CompositionState = { active: false, data: '' };

  it('buffers updates and commits once at the end', () => {
    let s = idle;
    let r = applyComposition(s, 'start');
    expect(r.commit).toBe('');
    s = r.state;
    expect(s.active).toBe(true);
    r = applyComposition(s, 'update', 'ni');
    s = r.state;
    expect(r.commit).toBe('');
    r = applyComposition(s, 'update', 'ni hao');
    s = r.state;
    r = applyComposition(s, 'end', '你好');
    expect(r.commit).toBe('你好'); // final composition commits as text
    expect(r.state.active).toBe(false);
    expect(r.state.data).toBe('');
  });

  it('an end with no final data falls back to the last update', () => {
    let s = applyComposition(idle, 'start').state;
    s = applyComposition(s, 'update', 'ka').state;
    const r = applyComposition(s, 'end');
    expect(r.commit).toBe('ka');
    expect(r.state).toEqual(idle);
  });

  it('cancels cleanly (end after start with nothing typed)', () => {
    const s = applyComposition(idle, 'start').state;
    const r = applyComposition(s, 'end');
    expect(r.commit).toBe('');
    expect(r.state).toEqual(idle);
  });
});

describe('known gaps asserted, not hidden', () => {
  it('bidi: logical order is kept and rendered LTR — no reordering', () => {
    // ADR-0009 lists bidi as part of "we own Unicode". The spike does NOT
    // implement the Unicode Bidirectional Algorithm; the cell grid stores
    // logical order. This test documents that so the report can cite it.
    const mixed = 'abc אבג def';
    expect(stringWidth(mixed)).toBe(11); // all glyphs counted, order untouched
    expect(graphemes(mixed).slice(0, 3)).toEqual(['a', 'b', 'c']);
  });

  it('shaping: no ligature decomposition — each grapheme stands alone', () => {
    // "fi" ligature shaping requires HarfBuzz-class machinery; the spike
    // renders per-grapheme. Documented as unmeasured (report §5).
    expect(graphemes('fi')).toEqual(['f', 'i']);
  });
});
