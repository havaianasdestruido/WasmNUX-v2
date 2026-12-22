import { describe, expect, it } from 'vitest';
import type { NetworkReport } from '../src/spike/summarize.ts';
import { summarizeNetworkReport } from '../src/spike/summarize.ts';
import type { NetworkSample, TransportVariant } from '../src/spike/browser.ts';
import {
  DEFAULT_ECHO_WORKLOAD,
  echoPayload,
  median,
  measureEchoTransport,
  percentile95,
  validateEchoWorkload,
  type EchoTransport,
  type EchoWorkloadConfig,
} from '../src/spike/workload.ts';

class LoopbackTransport implements EchoTransport {
  bufferedAmount = 0;
  readonly drainTargets: number[] = [];
  private handler: ((bytes: Uint8Array) => void) | undefined;

  setMessageHandler(handler: (bytes: Uint8Array) => void): void {
    this.handler = handler;
  }

  send(bytes: Uint8Array): void {
    const copy = bytes.slice();
    queueMicrotask(() => this.handler?.(copy));
  }

  async waitForDrain(targetBytes: number): Promise<void> {
    this.drainTargets.push(targetBytes);
    this.bufferedAmount = 0;
  }
}

class NoEchoTransport extends LoopbackTransport {
  override send(): void {}
}

const small: EchoWorkloadConfig = {
  ...DEFAULT_ECHO_WORKLOAD,
  rttMessages: 4,
  rttBytes: 8,
  messages: 8,
  messageBytes: 64,
  window: 3,
  timeoutMs: 100,
};

describe('Spike E echo workload', () => {
  it('creates bounded deterministic payloads with a sequence header', () => {
    const a = echoPayload(7, 32);
    expect(a).toEqual(echoPayload(7, 32));
    expect(a).not.toEqual(echoPayload(8, 32));
    expect(new DataView(a.buffer).getUint32(0, true)).toBe(7);
    expect(() => echoPayload(1, 3)).toThrow(RangeError);
    expect(() => validateEchoWorkload({ ...small, window: 0 })).toThrow(RangeError);
    expect(() => validateEchoWorkload({ ...small, messages: 1024, messageBytes: 1_048_576 })).toThrow(
      RangeError,
    );
  });

  it('uses median and nearest-rank p95 definitions', () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(percentile95([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(10);
    expect(percentile95(Array.from({ length: 32 }, (_, index) => index + 1))).toBe(31);
  });

  it('verifies every echo and derives byte counts and throughput', async () => {
    const transport = new LoopbackTransport();
    transport.bufferedAmount = small.maxBufferedBytes + 1;
    const result = await measureEchoTransport(transport, small);
    expect(result.verified).toBe(true);
    expect(result.rttMs).toHaveLength(small.rttMessages);
    expect(result.stats.rttBytesSent).toBe(32);
    expect(result.stats.rttBytesReceived).toBe(32);
    expect(result.stats.throughputBytesSent).toBe(512);
    expect(result.stats.throughputBytesReceived).toBe(512);
    expect(result.instructions).toBe(544);
    expect(result.stats.throughputMiBps).toBeGreaterThan(0);
    expect(transport.drainTargets.length).toBeGreaterThan(0);
    expect(result.stats.drainEvents).toBeGreaterThan(0);
    expect(result.stats.drainMs).toBeGreaterThanOrEqual(0);
  });

  it('rejects a corrupted echo', async () => {
    const transport = new LoopbackTransport();
    const original = transport.send.bind(transport);
    transport.send = (bytes) => {
      const copy = bytes.slice();
      copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 0xff;
      original(copy);
    };
    await expect(measureEchoTransport(transport, small)).rejects.toThrow('echo payload mismatch');
  });

  it('rejects a missing echo at the configured deadline', async () => {
    await expect(measureEchoTransport(new NoEchoTransport(), { ...small, timeoutMs: 5 })).rejects.toThrow(
      'timed out after 5 ms',
    );
  });
});

describe('Spike E report audit', () => {
  it('accepts consistent clean samples and rejects false capability or provenance', async () => {
    const measured = await measureEchoTransport(new LoopbackTransport(), small);
    const sample = (variant: TransportVariant): NetworkSample => ({
      ...structuredClone(measured),
      meta: { verified: true, variant, setupMs: 1 },
    });
    const report: NetworkReport = {
      request: { ...small, repetitions: 5 },
      provenance: { commit: 'b'.repeat(40), dirty: false, branch: 'unit-test' },
      browserVersion: 'unit-test',
      capabilities: {
        secureContext: true,
        crossOriginIsolated: true,
        webSocketAvailable: true,
        webRtcAvailable: true,
        directSocketsType: 'undefined',
        directSocketsAvailable: false,
        directSocketsMeasurement: 'not attempted; ordinary page is not an installed IWA',
      },
      results: {
        websocket: Array.from({ length: 5 }, () => sample('websocket')),
        webrtc: Array.from({ length: 5 }, () => sample('webrtc')),
      },
    };
    expect(summarizeNetworkReport(report)).toContain('Direct Sockets available: false');
    expect(summarizeNetworkReport(report)).toContain('| websocket |');

    const dirty = structuredClone(report);
    dirty.provenance.dirty = true;
    expect(() => summarizeNetworkReport(dirty)).toThrow('dirty provenance');

    const direct = structuredClone(report);
    direct.capabilities.directSocketsAvailable = true;
    expect(() => summarizeNetworkReport(direct)).toThrow('no measurement');

    const corrupt = structuredClone(report);
    corrupt.results.websocket[0]!.stats.throughputBytesReceived--;
    expect(() => summarizeNetworkReport(corrupt)).toThrow('inconsistent sample');
  });
});
