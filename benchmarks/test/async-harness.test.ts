import { describe, expect, it, vi } from 'vitest';
import { measureAsyncVariant, runAsyncSuites } from '../src/async-harness.ts';
import type { AsyncSuite } from '../src/types.ts';

describe('async benchmark harness', () => {
  it('measures promise-based variants and keeps every raw sample', async () => {
    let runs = 0;
    const result = await measureAsyncVariant(
      'smp',
      'workers',
      {
        name: 'async worker',
        run: async () => {
          runs++;
          await Promise.resolve();
          return { ms: 2 + runs, instructions: 100, meta: { runs } };
        },
      },
      { reps: 3, warmup: 1, minSampleMs: 0 },
    );
    expect(runs).toBe(4);
    expect(result.samples).toHaveLength(3);
    expect(result.samples.map((sample) => sample.meta?.['runs'])).toEqual([2, 3, 4]);
    expect(result.best.instructions).toBe(100);
    expect(result.meta?.['runs']).toBe(4);
  });

  it('verifies once and supports a mixture of sync and async suites', async () => {
    const verify = vi.fn();
    const suite: AsyncSuite = {
      id: 'fake',
      title: 'fake',
      verify,
      cases: [
        {
          name: 'mixed',
          variants: [
            { name: 'sync', run: () => ({ ms: 1, instructions: 10 }) },
            { name: 'async', run: async () => ({ ms: 2, instructions: 20 }) },
          ],
        },
      ],
    };
    const report = await runAsyncSuites([suite], { reps: 1, warmup: 0 });
    expect(verify).toHaveBeenCalledOnce();
    expect(report.results.map((result) => result.variant)).toEqual(['sync', 'async']);
  });

  it('rejects invalid measurements instead of recording them', async () => {
    await expect(
      measureAsyncVariant(
        'bad',
        'sample',
        { name: 'NaN', run: async () => ({ ms: Number.NaN, instructions: 1 }) },
        { reps: 1, warmup: 0 },
      ),
    ).rejects.toThrow(/invalid sample/);
  });
});
