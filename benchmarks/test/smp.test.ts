import { describe, expect, it } from 'vitest';
import { runSuite } from '../src/harness.ts';
import { resolveSuites, suiteIds } from '../suites/index.ts';
import { arithChecksum, smpSuite } from '../suites/smp.ts';

describe('smp suite', () => {
  it('is registered for spike B', async () => {
    expect(suiteIds()).toContain('smp');
    const suites = await resolveSuites(['smp']);
    expect(suites).toHaveLength(1);
    expect(suites[0]!.id).toBe('smp');
    expect(suites[0]!.spike).toBe('B');
  });

  // Tiny instruction counts (scale 0.01); the idle deadline is wall time and
  // still waits its full second, which dominates this test's runtime.
  it('measures scaling, idle and contention with consistent results', async () => {
    const scale = 0.01;
    const iterations = Math.round(2_000_000 * scale);
    const amoPerHart = Math.round(300_000 * scale);
    const results = await runSuite(smpSuite(scale), { reps: 1, warmup: 0, minSampleMs: 0 });
    expect(results).toHaveLength(12); // 7 scaling + 2 idle + 3 contention

    const scaling = results.filter((r) => r.case === 'scaling');
    expect(scaling).toHaveLength(7);
    const checksums = new Set(scaling.map((r) => r.meta?.checksum));
    expect(checksums).toEqual(new Set([arithChecksum(iterations)]));
    for (const r of scaling) {
      expect(r.best.ms).toBeGreaterThan(0);
      expect(r.best.instructions).toBeGreaterThan(0);
      // The tier has to engage exactly as the variant asks: jit variants
      // compile regions, interp variants never do.
      const jit = r.meta?.jit === true;
      const regions = Number(r.meta?.regionsCompiled ?? -1);
      expect(regions > 0, `${r.variant}: regionsCompiled=${regions}`).toBe(jit);
    }

    const idle = results.filter((r) => r.case === 'idle');
    expect(idle).toHaveLength(2);
    for (const r of idle) {
      expect(r.best.ms).toBeGreaterThanOrEqual(900);
      expect(r.metric?.name).toBe('cpu ms');
    }
    const park = idle.find((r) => r.variant.includes('park'))!;
    const spin = idle.find((r) => r.variant.includes('spin'))!;
    // Parking spends only spawn/setup CPU; spinning burns at least one core
    // for the whole deadline.
    expect(park.stats!.cpuMs!).toBeLessThan(spin.stats!.cpuMs!);

    const contention = results.filter((r) => r.case === 'amo-contention');
    expect(contention).toHaveLength(3);
    for (const r of contention) {
      expect(r.meta?.counter).toBe(Number(r.meta!.harts) * amoPerHart);
    }
  }, 60_000);
});
