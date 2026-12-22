import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { DISPLAY_VARIANTS, type DisplayVariant } from './spike.ts';

export interface DisplaySample {
  ms: number;
  stats: {
    frames: number;
    sourceBytes: number;
    sourceRows: number;
    presentP95Ms: number;
    updateP95Ms: number;
  };
  meta: Record<string, string | number | boolean>;
}

export interface DisplayReport {
  request: { width: number; height: number; frames: number; repetitions: number };
  provenance: { commit: string; dirty: boolean; branch: string };
  browserVersion: string;
  results: Partial<Record<DisplayVariant, DisplaySample[]>>;
}

function median(values: number[]): number {
  if (!values.length) throw new Error('median of an empty sample');
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function fixed(value: number): string {
  return value.toFixed(3);
}

export function summarizeDisplayReport(report: DisplayReport): string {
  if (report.provenance.dirty) throw new Error(`dirty provenance at ${report.provenance.commit}`);
  if (!/^[0-9a-f]{40}$/.test(report.provenance.commit)) throw new Error('invalid Git commit');
  const { width, height, frames, repetitions } = report.request;
  const lines = [
    `| Variant | Median wall ms | Min–max ms | ms/frame | Median present p95 ms | Median update p95 ms | Source MiB/frame |`,
    `| --- | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ];
  for (const variant of DISPLAY_VARIANTS) {
    const runs = report.results[variant];
    if (!runs || runs.length !== repetitions) {
      throw new Error(`${variant}: expected ${repetitions} repetitions`);
    }
    for (const run of runs) {
      if (
        run.meta['verified'] !== true ||
        run.meta['variant'] !== variant ||
        run.stats.frames !== frames ||
        !Number.isFinite(run.ms) ||
        run.ms < 0
      ) {
        throw new Error(`${variant}: unverified sample, wrong variant, or invalid timing`);
      }
      if (run.meta['width'] !== width || run.meta['height'] !== height) {
        throw new Error(`${variant}: wrong dimensions`);
      }
      const damaged = variant.endsWith('-damage');
      const maximumRows = damaged ? Number(run.meta['damageRows']) : height;
      if (
        !Number.isInteger(maximumRows) ||
        maximumRows < 1 ||
        maximumRows > height ||
        !Number.isInteger(run.stats.sourceRows) ||
        run.stats.sourceRows < 0 ||
        run.stats.sourceRows > maximumRows * frames ||
        run.stats.sourceBytes !== run.stats.sourceRows * width * 4 ||
        (variant !== 'software-damage' && run.stats.sourceRows !== maximumRows * frames)
      ) {
        throw new Error(`${variant}: source-byte/row counter mismatch`);
      }
    }
    const walls = runs.map((run) => run.ms);
    const wall = median(walls);
    const presentP95 = median(runs.map((run) => run.stats.presentP95Ms));
    const updateP95 = median(runs.map((run) => run.stats.updateP95Ms));
    const sourceBytes = median(runs.map((run) => run.stats.sourceBytes / frames));
    lines.push(
      `| ${variant} | ${fixed(wall)} | ${fixed(Math.min(...walls))}–${fixed(Math.max(...walls))} | ${fixed(wall / frames)} | ${fixed(presentP95)} | ${fixed(updateP95)} | ${fixed(sourceBytes / 1048576)} |`,
    );
  }
  return [
    `branch ${report.provenance.branch}`,
    `commit ${report.provenance.commit} (clean)`,
    `Chromium ${report.browserVersion}; ${width}x${height}; ${frames} frames; ${repetitions} repetitions`,
    '',
    ...lines,
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const path of process.argv.slice(2)) {
    const report = JSON.parse(await readFile(path, 'utf8')) as DisplayReport;
    process.stdout.write(`${path}\n${summarizeDisplayReport(report)}\n\n`);
  }
}
