/** Async measurement path for real workers, OPFS, sockets and WebGPU. */
import { captureEnv, ipsOf, metricOf, statsOf } from './harness.ts';
import type { AnySuite, AsyncVariant, BenchReport, CaseResult, Outcome, Sample, Variant } from './types.ts';
import type { MeasureOptions } from './harness.ts';

async function runVariant(variant: Variant | AsyncVariant): Promise<Outcome> {
  return await variant.run();
}

export async function measureAsyncVariant(
  suiteId: string,
  caseName: string,
  variant: Variant | AsyncVariant,
  opts: MeasureOptions = {},
): Promise<CaseResult> {
  const reps = opts.reps ?? 5;
  const warmup = opts.warmup ?? 1;
  const minSampleMs = opts.minSampleMs ?? 0;
  const maxReps = opts.maxReps ?? Math.max(reps, reps * 5);
  for (let i = 0; i < warmup; i++) await runVariant(variant);

  const samples: Sample[] = [];
  let last: Outcome = { ms: 0, instructions: 0 };
  let fastest = Infinity;
  for (let i = 0; i < maxReps && (i < reps || fastest < minSampleMs); i++) {
    last = await runVariant(variant);
    if (!Number.isFinite(last.ms) || last.ms < 0 || !Number.isFinite(last.instructions)) {
      throw new Error(`${suiteId}/${caseName}/${variant.name} returned an invalid sample`);
    }
    samples.push({
      ms: last.ms,
      instructions: last.instructions,
      ...(last.stats ? { stats: { ...last.stats } } : {}),
      ...(last.meta ? { meta: { ...last.meta } } : {}),
    });
    fastest = Math.min(fastest, last.ms);
  }
  if (samples.length === 0) throw new Error(`${suiteId}/${caseName}/${variant.name} collected no samples`);
  const { best, median } = statsOf(samples);
  return {
    suite: suiteId,
    case: caseName,
    variant: variant.name,
    samples,
    comparable: variant.comparable,
    best,
    median,
    ips: ipsOf(best),
    stats: last.stats,
    meta: last.meta,
  };
}

export async function runAsyncSuites(suites: AnySuite[], opts: MeasureOptions = {}): Promise<BenchReport> {
  const started = performance.now();
  const results: CaseResult[] = [];
  for (const suite of suites) {
    await suite.verify?.();
    for (const benchCase of suite.cases) {
      for (const variant of benchCase.variants) {
        const result = await measureAsyncVariant(suite.id, benchCase.name, variant, opts);
        result.metric = metricOf(benchCase, result);
        result.showMeta = benchCase.showMeta;
        results.push(result);
      }
    }
  }
  return { version: 1, env: captureEnv(), results, durationMs: performance.now() - started };
}
