import { describe, expect, it, vi } from 'vitest';
import {
  SoftwareDamagePresenter,
  checkedDamage,
  fillFrame,
  updateRows,
  type RowDamage,
} from '../src/display/damage.ts';
import {
  DISPLAY_VARIANTS,
  measureDisplayCase,
  validateDisplayConfig,
  type DisplayBackend,
  type DisplaySpikeConfig,
} from '../src/display/spike.ts';
import { summarizeDisplayReport, type DisplayReport } from '../src/display/summarize.ts';

const config: DisplaySpikeConfig = {
  variant: 'software-damage',
  width: 64,
  height: 8,
  frames: 3,
  damageRows: 2,
};

function frame(width = 64, height = 8): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(width * height * 4);
  fillFrame(result, width, height);
  return result;
}

function validReport(): DisplayReport {
  const width = 64;
  const height = 8;
  const frames = 3;
  const repetitions = 5;
  const results = Object.fromEntries(
    DISPLAY_VARIANTS.map((variant, variantIndex) => [
      variant,
      Array.from({ length: repetitions }, (_, repetition) => {
        const rows = variant.endsWith('-damage') ? 2 : height;
        return {
          ms: 10 + variantIndex + repetition,
          stats: {
            frames,
            sourceBytes: rows * width * 4 * frames,
            sourceRows: rows * frames,
            presentP95Ms: 1 + repetition,
            updateP95Ms: 0.5,
          },
          meta: { verified: true, variant, width, height, damageRows: 2 },
        };
      }),
    ]),
  ) as DisplayReport['results'];
  return {
    request: { width, height, frames, repetitions },
    provenance: { commit: 'a'.repeat(40), dirty: false, branch: 'unit-test' },
    browserVersion: 'unit-test',
    results,
  };
}

describe('display damage', () => {
  it('creates a deterministic opaque RGBA fixture', () => {
    const a = frame();
    const b = frame();
    expect(a).toEqual(b);
    expect(a).not.toEqual(new Uint8Array(a.length));
    for (let i = 3; i < a.length; i += 4) expect(a[i]).toBe(255);
    expect(() => fillFrame(new Uint8Array(3), 1, 1)).toThrow(RangeError);
  });

  it('validates the complete damage rectangle', () => {
    expect(() => checkedDamage(64, 8, { y: 0, rows: 2 })).not.toThrow();
    expect(() => checkedDamage(64, 8, { y: 6, rows: 2 })).not.toThrow();
    for (const damage of [
      { y: -1, rows: 2 },
      { y: 7, rows: 2 },
      { y: 0, rows: 0 },
      { y: 0.5, rows: 2 },
      { y: 0, rows: 9 },
    ]) {
      expect(() => checkedDamage(64, 8, damage)).toThrow(RangeError);
    }
  });

  it('updates only selected rows with deterministic RGBA values', () => {
    const actual = frame();
    const expected = actual.slice();
    const damage = { y: 2, rows: 3 };
    updateRows(actual, 64, damage, 7);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 64; x++) {
        const offset = (y * 64 + x) * 4;
        if (y >= 2 && y < 5) {
          expect([...actual.subarray(offset, offset + 4)]).toEqual([
            (x + 7 * 17) & 0xff,
            (y + 7 * 29) & 0xff,
            (x ^ y ^ 7) & 0xff,
            0xff,
          ]);
        } else {
          expect([...actual.subarray(offset, offset + 4)]).toEqual([
            ...expected.subarray(offset, offset + 4),
          ]);
        }
      }
    }
  });

  it('copies only changed rows and verifies the staged frame', () => {
    const initial = frame();
    const presenter = new SoftwareDamagePresenter(initial, 64, 8);
    const next = initial.slice();
    updateRows(next, 64, { y: 3, rows: 1 }, 1);
    // Row 4 is damaged but unchanged; row 3 must be the only copied row.
    expect(presenter.present(next, { y: 3, rows: 2 })).toEqual({ bytes: 256, rows: 1 });
    presenter.verify(next);
    expect(presenter.present(next, { y: 3, rows: 2 })).toEqual({ bytes: 0, rows: 0 });
    const corrupt = next.slice();
    corrupt[0] = (corrupt[0] ?? 0) ^ 0xff;
    expect(() => presenter.verify(corrupt)).toThrow('software scanout mismatch');
  });
});

describe('display measurement harness', () => {
  it('rejects invalid and ambiguous configurations', () => {
    expect(() => validateDisplayConfig(config)).not.toThrow();
    for (const candidate of [
      { ...config, width: 63 },
      { ...config, width: 65 },
      { ...config, frames: 0 },
      { ...config, damageRows: 9 },
      { ...config, variant: 'unknown' },
    ]) {
      expect(() => validateDisplayConfig(candidate as DisplaySpikeConfig)).toThrow(RangeError);
    }
  });

  it('separates full and damage presentation and verifies before closing', async () => {
    const events: string[] = [];
    const damages: Array<RowDamage | null> = [];
    const backend: DisplayBackend = {
      async present(_frame, damage) {
        damages.push(damage);
        return { bytes: damage ? 512 : 2048, rows: damage ? 2 : 8 };
      },
      async verify() {
        events.push('verify');
      },
      close() {
        events.push('close');
      },
    };
    const full = await measureDisplayCase({ ...config, variant: 'canvas2d-full' }, async () => backend);
    expect(damages).toEqual([null, null, null]);
    expect(full.stats).toMatchObject({ sourceBytes: 6144, sourceRows: 24, frames: 3 });
    expect(full.meta).toMatchObject({ verified: true, sourceBytesPerFrame: 2048 });
    expect(events).toEqual(['verify', 'close']);

    damages.length = 0;
    await measureDisplayCase(config, async () => backend);
    expect(damages).toHaveLength(3);
    expect(damages.every((damage) => damage?.rows === 2)).toBe(true);
  });

  it('sweeps damage from the first row through the last valid origin', async () => {
    const origins: number[] = [];
    const backend: DisplayBackend = {
      async present(_frame, damage) {
        origins.push(damage?.y ?? -1);
        return { bytes: 0, rows: 0 };
      },
      async verify() {},
    };
    await measureDisplayCase({ ...config, height: 1080, frames: 32, damageRows: 4 }, async () => backend);
    expect(origins).toHaveLength(32);
    expect(origins[0]).toBe(0);
    expect(origins.at(-1)).toBe(1076);
    expect(new Set(origins).size).toBe(32);
    expect(origins.every((y, index) => index === 0 || y >= origins[index - 1]!)).toBe(true);
  });

  it('summarizes only clean, complete, internally consistent reports', () => {
    const report = validReport();
    const summary = summarizeDisplayReport(report);
    expect(summary).toContain(`commit ${'a'.repeat(40)} (clean)`);
    expect(summary).toContain('| webgpu-full | 12.000 | 10.000–14.000 | 4.000 |');

    const dirty = structuredClone(report);
    dirty.provenance.dirty = true;
    expect(() => summarizeDisplayReport(dirty)).toThrow('dirty provenance');

    const unverified = structuredClone(report);
    unverified.results['webgpu-full']![0]!.meta['verified'] = false;
    expect(() => summarizeDisplayReport(unverified)).toThrow('unverified sample');

    const badCounters = structuredClone(report);
    badCounters.results['webgpu-full']![0]!.stats.sourceBytes++;
    expect(() => summarizeDisplayReport(badCounters)).toThrow('counter mismatch');

    const incomplete = structuredClone(report);
    delete incomplete.results['canvas2d-full'];
    expect(() => summarizeDisplayReport(incomplete)).toThrow('expected 5 repetitions');
  });

  it('closes the backend when presentation fails', async () => {
    const close = vi.fn();
    const backend: DisplayBackend = {
      async present() {
        throw new Error('present failed');
      },
      async verify() {
        throw new Error('must not verify a failed frame');
      },
      close,
    };
    await expect(measureDisplayCase(config, async () => backend)).rejects.toThrow('present failed');
    expect(close).toHaveBeenCalledOnce();
  });
});
