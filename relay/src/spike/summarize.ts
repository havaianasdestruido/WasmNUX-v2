import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { NetworkCapabilities, NetworkSample, TransportVariant } from './browser.ts';
import { median, percentile95, validateEchoWorkload, type EchoWorkloadConfig } from './workload.ts';

export interface NetworkReport {
  request: EchoWorkloadConfig & { repetitions: number };
  provenance: { commit: string; dirty: boolean; branch: string };
  browserVersion: string;
  capabilities: NetworkCapabilities;
  results: Record<TransportVariant, NetworkSample[]>;
}

function close(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= Math.max(1e-9, Math.abs(expected) * 1e-9);
}

export function summarizeNetworkReport(report: NetworkReport): string {
  if (report.provenance.dirty) throw new Error(`dirty provenance at ${report.provenance.commit}`);
  if (!/^[0-9a-f]{40}$/.test(report.provenance.commit)) throw new Error('invalid Git commit');
  validateEchoWorkload(report.request);
  const repetitions = report.request.repetitions;
  if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 20) {
    throw new Error('invalid repetition count');
  }
  if (report.capabilities.directSocketsAvailable) {
    throw new Error('Direct Sockets is available but has no measurement in this partial report');
  }
  const lines = [
    '| Transport | Pooled RTT median ms | Pooled RTT p95 ms | Median throughput wall ms | Median MiB/s | MiB/s min–max | Median drain waits | Median drain ms | Median setup ms |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const variant of ['websocket', 'webrtc'] as const) {
    const runs = report.results[variant];
    if (!runs || runs.length !== repetitions) throw new Error(`${variant}: wrong repetition count`);
    for (const run of runs) {
      const { stats } = run;
      const rttSent = report.request.rttMessages * report.request.rttBytes;
      const throughputSent = report.request.messages * report.request.messageBytes;
      if (
        run.verified !== true ||
        run.meta['verified'] !== true ||
        run.meta['variant'] !== variant ||
        run.rttMs.length !== report.request.rttMessages ||
        run.rttMs.some((value) => !Number.isFinite(value) || value < 0) ||
        !Number.isFinite(run.ms) ||
        run.ms <= 0 ||
        run.instructions !== rttSent + throughputSent ||
        stats.rttBytesSent !== rttSent ||
        stats.rttBytesReceived !== rttSent ||
        stats.throughputBytesSent !== throughputSent ||
        stats.throughputBytesReceived !== throughputSent ||
        !Number.isInteger(stats.drainEvents) ||
        stats.drainEvents < 0 ||
        !Number.isFinite(stats.drainMs) ||
        stats.drainMs < 0 ||
        stats.messages !== report.request.messages ||
        stats.messageBytes !== report.request.messageBytes ||
        stats.window !== report.request.window ||
        !close(stats.rttMedianMs, median(run.rttMs)) ||
        !close(stats.rttP95Ms, percentile95(run.rttMs)) ||
        !Number.isFinite(stats.throughputMs) ||
        stats.throughputMs <= 0 ||
        !close(stats.throughputMiBps, throughputSent / 1_048_576 / (stats.throughputMs / 1000)) ||
        !Number.isFinite(Number(run.meta['setupMs'])) ||
        Number(run.meta['setupMs']) < 0
      ) {
        throw new Error(`${variant}: invalid or inconsistent sample`);
      }
    }
    const rtts = runs.flatMap((run) => run.rttMs);
    const rates = runs.map((run) => run.stats.throughputMiBps);
    const setup = runs.map((run) => Number(run.meta['setupMs']));
    lines.push(
      `| ${variant} | ${median(rtts).toFixed(3)} | ${percentile95(rtts).toFixed(3)} | ${median(runs.map((run) => run.stats.throughputMs)).toFixed(3)} | ${median(rates).toFixed(3)} | ${Math.min(...rates).toFixed(3)}–${Math.max(...rates).toFixed(3)} | ${median(runs.map((run) => run.stats.drainEvents)).toFixed(1)} | ${median(runs.map((run) => run.stats.drainMs)).toFixed(3)} | ${median(setup).toFixed(3)} |`,
    );
  }
  return [
    `branch ${report.provenance.branch}`,
    `commit ${report.provenance.commit} (clean)`,
    `Chromium ${report.browserVersion}; ${repetitions} repetitions per measured transport`,
    `Direct Sockets available: ${report.capabilities.directSocketsAvailable} (${report.capabilities.directSocketsType}); not measured`,
    '',
    ...lines,
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const path of process.argv.slice(2)) {
    const report = JSON.parse(await readFile(path, 'utf8')) as NetworkReport;
    process.stdout.write(`${path}\n${summarizeNetworkReport(report)}\n\n`);
  }
}
