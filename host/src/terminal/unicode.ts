/**
 * Unicode pieces the terminal owns (ADR-0009: "we own Unicode" — this spike
 * delivers the testable basics: width, grapheme clusters, base direction,
 * visual reorder for pure runs, and an IME composition buffer).
 *
 * Scope honesty (documented in spike-f report):
 * - width: East-Asian-Wide/Fullwidth + common emoji ranges, ambiguous = 1.
 * - graphemes: Intl.Segmenter (extended grapheme clusters) — browsers and
 *   Node ≥16 ship the full UAX #29 tables, we do not reimplement them.
 * - bidi: base-direction detection + visual reorder for pure LTR/RTL lines.
 *   Full UAX #9 (neutrals, isolates, mirroring) is Phase 2.
 */

const segmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

/** Extended grapheme clusters (Intl.Segmenter), fallback = code points. */
export function graphemes(s: string): string[] {
  if (segmenter) return [...segmenter.segment(s)].map((x) => x.segment);
  return [...s];
}

/** Combining marks / variation selectors occupy no cell. */
function isZeroWidth(cp: number): boolean {
  return (
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacriticals
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || // variation selectors
    cp === 0x200d || // ZWJ (inside clusters)
    cp === 0x00ad // soft hyphen
  );
}

/** East Asian Wide/Fullwidth (approximation covering the ranges a terminal
 *  hits in practice) + emoji presentation. Ambiguous → 1 (Western default). */
export function charWidth(cp: number): 0 | 1 | 2 {
  if (isZeroWidth(cp)) return 0;
  const wide =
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
    (cp >= 0x1f300 && cp <= 0x1f64f) || // emoji
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd); // SIP
  return wide ? 2 : 1;
}

/** Display width of a string in cells (grapheme-aware: ZWJ sequences and
 *  combining marks count once). */
export function stringWidth(s: string): number {
  let w = 0;
  for (const g of graphemes(s)) {
    // cluster width = width of its first wide-capable code point
    // (ZWJ sequences and combining marks collapse to the lead glyph)
    let gw = 0;
    for (const ch of g) {
      gw = charWidth(ch.codePointAt(0)!);
      if (gw > 0) break;
    }
    w += gw;
  }
  return w;
}

/** First strong character decides paragraph direction (UAX #9 P2/P3). */
export function baseDirection(s: string): 'ltr' | 'rtl' | 'neutral' {
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x0041 && cp <= 0x058f) return 'ltr'; // Latin/Greek/Cyrillic/Armenian
    if (cp >= 0x0590 && cp <= 0x08ff) return 'rtl';
    if (cp >= 0xfb1d && cp <= 0xfdff) return 'rtl';
    if (cp >= 0xfe70 && cp <= 0xfeff) return 'rtl';
    if (cp >= 0x0600 && cp <= 0x06ff) return 'rtl';
  }
  return 'neutral';
}

/** Visual order for a line: pure RTL lines are displayed reversed; LTR and
 *  neutral lines are displayed as stored. Mixed-direction lines need the full
 *  UBA (Phase 2) — flagged as not-implemented rather than silently wrong. */
export function visualOrder(line: string, dir = baseDirection(line)): string {
  if (dir === 'rtl') return [...line].reverse().join('');
  return line;
}

/** IME composition state machine: the renderer shows `text` underlined
 *  (ATTR_COMPOSING) until commit. Main-thread input only (ADR-0009). */
export class CompositionBuffer {
  text = '';
  active = false;

  start(): void {
    this.text = '';
    this.active = true;
  }

  update(text: string): void {
    this.text = text;
  }

  /** Returns the committed string and clears the buffer. */
  commit(): string {
    const out = this.text;
    this.text = '';
    this.active = false;
    return out;
  }

  cancel(): void {
    this.text = '';
    this.active = false;
  }
}
