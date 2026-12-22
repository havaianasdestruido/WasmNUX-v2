/**
 * Text primitives for the terminal cell grid (ADR-0009).
 *
 * The cell grid is the single source of truth: codepoints + attributes per
 * cell. These helpers answer the three questions the grid always has to
 * answer — how many cells does this take, where do graphemes start, and
 * where can a selection cut without splitting one.
 *
 * Scope: this is the Spike F conformance surface, not a finished Unicode
 * stack. Widths follow a wcwidth-lite table (combining marks 0, East-Asian
 * wide and emoji 2, else 1), graphemes come from `Intl.Segmenter`
 * (browser-grade UAX #29), and **bidi is deliberately not implemented** —
 * logical order is stored and rendered LTR, which is recorded as a known
 * gap in the spike report. Shaping (HarfBuzz-class ligatures) is likewise
 * out of scope here.
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Combining marks: zero-width in a terminal cell (subset of Mn/Mc/Me). */
const ZERO_WIDTH = new RegExp(
  '^(?:[\u0300-\u036f\u0483-\u0489\u0591-\u05bd\u05bf\u05c1-\u05c2\u05c4-\u05c5\u05c7\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06dc\u06df-\u06e4\u06e7-\u06e8\u06ea-\u06ed\u0711\u0730-\u074a\u07a6-\u07b0\u07eb-\u07f3\u0816-\u0819\u081b-\u0823\u0825-\u0827\u0829-\u082d\u0859-\u085b\u08d3-\u08e1\u08e3-\u0903\u093a-\u093c\u093e-\u094f\u0951-\u0957\u0962-\u0963\u0981-\u0983\u09bc\u09be-\u09c4\u09c7-\u09c8\u09cb-\u09cd\u09d7\u0a01-\u0a03\u0a3c\u0a3e-\u0a42\u0a47-\u0a48\u0a4b-\u0a4d\u0a51\u0a70-\u0a71\u0a75\u0a81-\u0a83\u0abc\u0abe-\u0ac5\u0ac7-\u0ac8\u0acd\u0ae2-\u0ae3\u0b01-\u0b03\u0b3c\u0b3e-\u0b44\u0b47-\u0b48\u0b4b-\u0b4d\u0b55-\u0b57\u0b62-\u0b63\u0b82\u0bbe-\u0bc2\u0bc6-\u0bc8\u0bca-\u0bcd\u0bd7\u0c00-\u0c03\u0c3e-\u0c44\u0c46-\u0c48\u0c4a-\u0c4d\u0c55-\u0c56\u0c62-\u0c63\u0c81-\u0c83\u0cbc\u0cbe-\u0cc4\u0cc6-\u0cc8\u0cca-\u0ccd\u0cd5-\u0cd6\u0ce2-\u0ce3\u0d01-\u0d03\u0d3e-\u0d44\u0d46-\u0d48\u0d4a-\u0d4d\u0d57\u0d62-\u0d63\u0d81-\u0d83\u0dca\u0dcf-\u0dd4\u0dd6\u0dd8-\u0ddf\u0df2-\u0df3\u0e31\u0e34-\u0e3a\u0e47-\u0e4e\u0eb1\u0eb4-\u0eb9\u0ebb-\u0ebc\u0ec8-\u0ecd\u0f18-\u0f19\u0f35\u0f37\u0f39\u0f3e-\u0f3f\u0f71-\u0f84\u0f86-\u0f87\u0f8d-\u0f97\u0f99-\u0fbc\u0fc6\u102b-\u103e\u1056-\u1059\u105e-\u1060\u1062-\u1064\u1067-\u106d\u1071-\u1074\u1082-\u108d\u108f\u109a-\u109d\u135d-\u135f\u1712-\u1714\u1732-\u1734\u1752-\u1753\u1772-\u1773\u17b4-\u17d3\u17dd\u180b-\u180d\u1885-\u1886\u18a9\u1920-\u192b\u1930-\u193b\u1a17-\u1a1b\u1a55-\u1a5e\u1a60-\u1a7c\u1a7f\u1ab0-\u1abd\u1b00-\u1b04\u1b34-\u1b44\u1b6b-\u1b73\u1b80-\u1b82\u1ba1-\u1bad\u1be6-\u1bf3\u1c24-\u1c37\u1cd0-\u1cd2\u1cd4-\u1ce8\u1ced\u1cf4\u1cf7-\u1cf9\u1dc0-\u1dff\u200c-\u200d\u200f-\u202f\u205f\u2060-\u2064\u206a-\u206f\u20d0-\u20f0\u2cef-\u2cf1\u2d7f\u2de0-\u2dff\u302a-\u302f\u3099-\u309a\ua66f-\ua672\ua674-\ua67d\ua69e-\ua69f\ua6f0-\ua6f1\ua802\ua806\ua80b\ua823-\ua827\ua880-\ua881\ua8b4-\ua8c3\ua8e0-\ua8f1\ua926-\ua92d\ua947-\ua951\ua980-\ua982\ua9b3\ua9b6-\ua9b9\ua9bc-\ua9bd\ua9e5\uaa29-\uaa2e\uaa31-\uaa32\uaa35-\uaa36\uaa43\uaa4c\uaa7c\uaaeb-\uaaef\uaaf5-\uaaf6\uabe3-\uabea\uabec\ufb1e\ufe00-\ufe0f\ufe20-\ufe2f\uff9e-\uff9f])$',
  'u',
);

/** East-Asian Wide + emoji ranges that occupy two cells. */
function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) || // regional indicators (flags pair up)
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Cell width of a single code point: 0 (combining/control), 1, or 2. */
export function charWidth(cp: number): 0 | 1 | 2 {
  if (cp === 0) return 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0; // C0/C1 controls
  if (ZERO_WIDTH.test(String.fromCodePoint(cp))) return 0;
  return isWide(cp) ? 2 : 1;
}

/** Cell width of a whole string (no reordering — logical order, LTR). */
export function stringWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0)!);
  return w;
}

/** Grapheme clusters of `s` (UAX #29 via Intl.Segmenter). */
export function graphemes(s: string): string[] {
  const out: string[] = [];
  for (const seg of segmenter.segment(s)) out.push(seg.segment);
  return out;
}

/**
 * Cell width of one grapheme cluster: the max of its code points, except
 * flag pairs (two regional indicators) which render as one 2-cell glyph.
 */
export function graphemeWidth(g: string): number {
  const cps = [...g].map((ch) => ch.codePointAt(0)!);
  if (cps.length >= 2 && cps.every((cp) => cp >= 0x1f1e6 && cp <= 0x1f1ff)) return 2;
  let w = 0;
  for (const cp of cps) w = Math.max(w, charWidth(cp));
  return w as 1 | 2;
}

export interface Cut {
  /** The prefix that fits, never split mid-grapheme. */
  text: string;
  /** Width actually consumed (may be < maxCells when the next grapheme is wide). */
  width: number;
}

/**
 * Largest prefix of `s` that fits in `maxCells` without splitting a
 * grapheme — the primitive behind grapheme-correct selection and wrapping.
 */
export function cutToCells(s: string, maxCells: number): Cut {
  let width = 0;
  let end = 0;
  for (const seg of segmenter.segment(s)) {
    const w = graphemeWidth(seg.segment);
    if (width + w > maxCells) break;
    width += w;
    end = seg.index + seg.segment.length;
  }
  return { text: s.slice(0, end), width };
}

/**
 * IME composition state machine (ADR-0009: input lives on the main thread;
 * the renderer never sees it). Events arrive from the DOM as
 * compositionstart/update/end; this pure function turns them into buffer
 * edits so the same code can be unit-tested without a browser.
 */
export interface CompositionState {
  /** True while a composition is open. */
  active: boolean;
  /** The text currently being composed (pre-insert). */
  data: string;
}

export type CompositionEvent = 'start' | 'update' | 'end' | 'commit';

export interface CompositionResult {
  state: CompositionState;
  /** Text to append to the cell buffer (only on commit/end). */
  commit: string;
}

export function applyComposition(
  state: CompositionState,
  event: CompositionEvent,
  data = '',
): CompositionResult {
  switch (event) {
    case 'start':
      return { state: { active: true, data: '' }, commit: '' };
    case 'update':
      return { state: { active: true, data }, commit: '' };
    case 'end':
    case 'commit':
      // A completed composition commits its final text; an empty end means
      // the user cancelled (compositionend with no data after update '').
      return { state: { active: false, data: '' }, commit: data || state.data };
    default:
      return { state, commit: '' };
  }
}
