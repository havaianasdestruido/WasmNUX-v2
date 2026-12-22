/**
 * Spike E suite: transport reality for ADR-0008.
 *
 * The ADR wants throughput and RTT for WebSocket vs WebRTC vs Direct
 * Sockets "from the same host to the same endpoint". This environment's
 * egress allowlist (npm registry, PyPI, GitHub) carries no WebSocket or
 * WebRTC endpoint, and Direct Sockets exists only in an installed
 * Isolated Web App — so the suite measures what is real here:
 *
 *  - **fetch/HTTPS** against registry.npmjs.org (a genuine internet
 *    endpoint the sandbox can reach, ACAO `*`): HEAD RTT + GET
 *    throughput of an 8.7 MB tarball.
 *  - **WebSocket** against the bench server's own `/bench-ws` echo
 *    (loopback): RTT + stream throughput — the transport `wnx-relay`
 *    would use, minus the relay hop (documented gap).
 *  - **WebRTC data channel** loopback (two RTCPeerConnections in this
 *    page, local signalling): RTT + stream throughput — the ADR's
 *    "where it helps" transport.
 *  - **Direct Sockets tier probe**: record whether the IWA-only APIs
 *    (`navigator.openTCPSocket`/`openUDPSocket`) exist here and what the
 *    permissions policy says — the measured *absence* that makes ADR-0008
 *    keep Direct Sockets as a conditional tier.
 *
 * Browser-only (Node has no RTCPeerConnection / page origin); runs via
 * `npm run bench:browser -- --suite net`.
 */

import type { BenchCase, Outcome, Suite } from '../src/types.ts';

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

// -- endpoints ----------------------------------------------------------------

/** Small internet RTT reference: HEAD of a tarball (ACAO `*`, no body). */
const HTTPS_RTT_URL = 'https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz';
/** ~8.7 MB internet throughput reference (ACAO `*`). */
const HTTPS_TPUT_URL = 'https://registry.npmjs.org/typescript/-/typescript-5.6.3.tgz';

function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/bench-ws`;
}

// -- helpers ------------------------------------------------------------------

async function httpsRtt(samples: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < samples + 1; i++) {
    const t0 = performance.now();
    const res = await withTimeout(
      fetch(HTTPS_RTT_URL, { method: 'HEAD', cache: 'no-store' }),
      20_000,
      'HTTPS HEAD',
    );
    if (!res.ok) throw new Error(`HEAD ${res.status}`);
    await res.arrayBuffer();
    if (i > 0) out.push(performance.now() - t0); // first = warm-up
  }
  return out;
}

async function httpsThroughput(): Promise<{ ms: number; bytes: number }> {
  const t0 = performance.now();
  const res = await withTimeout(fetch(HTTPS_TPUT_URL, { cache: 'no-store' }), 30_000, 'HTTPS GET');
  if (!res.ok) throw new Error(`GET ${res.status}`);
  const buf = await res.arrayBuffer();
  return { ms: performance.now() - t0, bytes: buf.byteLength };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout: ${what}`)), ms)),
  ]);
}

/**
 * Data-channel send with backpressure. Chrome throws (as a page error, not a
 * rejected send) when a channel's send queue fills — the *echo* direction can
 * overflow even when the sender is throttled, so both sides use this.
 */
async function dcSend(ch: RTCDataChannel, data: string | ArrayBuffer | ArrayBufferView): Promise<void> {
  for (;;) {
    while (ch.bufferedAmount > 1024 * 1024) {
      await new Promise((r) => setTimeout(r, 2));
    }
    try {
      if (typeof data === 'string') ch.send(data);
      else ch.send(data as ArrayBufferView<ArrayBuffer>);
      return;
    } catch (error) {
      if (String(error).includes('queue is full')) {
        await new Promise((r) => setTimeout(r, 5));
        continue;
      }
      throw error;
    }
  }
}

function wsConnect(): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl());
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('WebSocket connect failed'));
    setTimeout(() => reject(new Error('timeout: WebSocket connect')), 10_000);
  });
}

async function wsRtt(samples: number): Promise<number[]> {
  const ws = await wsConnect();
  try {
    const out: number[] = [];
    const ping = new Uint8Array(64);
    for (let i = 0; i < samples + 1; i++) {
      const t0 = performance.now();
      const echoed = new Promise<void>((resolve) => {
        ws.onmessage = () => resolve();
      });
      ws.send(ping);
      await withTimeout(echoed, 15_000, 'WebSocket echo');
      if (i > 0) out.push(performance.now() - t0);
    }
    return out;
  } finally {
    ws.close();
  }
}

async function wsThroughput(totalBytes: number, chunk = 64 * 1024): Promise<number> {
  const ws = await wsConnect();
  try {
    const payload = new Uint8Array(chunk);
    let received = 0;
    const gotAll = new Promise<void>((resolve, reject) => {
      ws.onmessage = (ev) => {
        received += (ev.data as ArrayBuffer).byteLength;
        if (received >= totalBytes) resolve();
      };
      ws.onerror = () => reject(new Error('WebSocket stream error'));
    });
    const t0 = performance.now();
    let sent = 0;
    while (sent < totalBytes) {
      // Respect backpressure: the spec's bufferedAmount low threshold.
      while (ws.bufferedAmount > 4 * 1024 * 1024) {
        await new Promise((r) => setTimeout(r, 1));
      }
      ws.send(payload);
      sent += chunk;
    }
    await withTimeout(gotAll, 60_000, 'WebSocket stream');
    return performance.now() - t0;
  } finally {
    ws.close();
  }
}

// -- WebRTC loopback ----------------------------------------------------------

interface RtcPair {
  channel: RTCDataChannel;
  close(): void;
}

async function rtcConnect(): Promise<RtcPair> {
  const pc1 = new RTCPeerConnection(); // host candidates only, no STUN
  const pc2 = new RTCPeerConnection();
  pc1.onicecandidate = (e) => {
    if (e.candidate) void pc2.addIceCandidate(e.candidate);
  };
  pc2.onicecandidate = (e) => {
    if (e.candidate) void pc1.addIceCandidate(e.candidate);
  };
  const opened = new Promise<RTCDataChannel>((resolve) => {
    pc2.ondatachannel = (ev) => {
      const echo = ev.channel;
      echo.onmessage = (m) => {
        void dcSend(echo, m.data as ArrayBuffer).catch(() => {
          /* stream case surfaces via its own timeout */
        });
      };
      resolve(echo);
    };
  });
  const outbound = pc1.createDataChannel('bench', { ordered: true });
  const clientOpen = new Promise<void>((resolve) => {
    outbound.onopen = () => resolve();
  });
  const offer = await pc1.createOffer();
  await pc1.setLocalDescription(offer);
  await pc2.setRemoteDescription(offer);
  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription(answer);
  await pc1.setRemoteDescription(answer);
  await withTimeout(clientOpen, 10_000, 'WebRTC datachannel open (client)');
  const echoChannel = await withTimeout(opened, 10_000, 'WebRTC datachannel open (echo)');
  return {
    channel: outbound,
    close: () => {
      outbound.close();
      echoChannel.close();
      pc1.close();
      pc2.close();
    },
  };
}

async function rtcRtt(samples: number): Promise<number[]> {
  const { channel, close } = await rtcConnect();
  try {
    const out: number[] = [];
    for (let i = 0; i < samples + 1; i++) {
      const t0 = performance.now();
      const echoed = new Promise<void>((resolve) => {
        channel.onmessage = () => resolve();
      });
      channel.send('p'.repeat(64));
      await withTimeout(echoed, 15_000, 'WebRTC echo');
      if (i > 0) out.push(performance.now() - t0);
    }
    return out;
  } finally {
    close();
  }
}

async function rtcThroughput(totalBytes: number, chunk = 64 * 1024): Promise<number> {
  const { channel, close } = await rtcConnect();
  try {
    let received = 0;
    const gotAll = new Promise<void>((resolve) => {
      channel.onmessage = (ev) => {
        const data = ev.data;
        received += typeof data === 'string' ? data.length : (data as ArrayBuffer).byteLength;
        if (received >= totalBytes) resolve();
      };
    });
    const payload = new Uint8Array(chunk);
    const t0 = performance.now();
    let sent = 0;
    while (sent < totalBytes) {
      await dcSend(channel, payload);
      sent += chunk;
    }
    await withTimeout(gotAll, 60_000, 'WebRTC stream');
    return performance.now() - t0;
  } finally {
    close();
  }
}

// -- cases -------------------------------------------------------------------

const RTT_SAMPLES = 10;
const STREAM_BYTES = 64 * 1024 * 1024;

function rttCase(): BenchCase {
  return {
    name: 'transport-rtt',
    description: `Round-trip latency: HTTPS HEAD to registry.npmjs.org (internet), WebSocket echo to this bench server (loopback), WebRTC datachannel echo (loopback) — median of ${RTT_SAMPLES} after warm-up`,
    showMeta: true,
    metric: { name: 'median RTT ms', value: (best) => best.ms, digits: 3, lowerIsBetter: true },
    variants: [
      {
        name: 'fetch HTTPS (internet)',
        run: async (): Promise<Outcome> => {
          const samples = await httpsRtt(RTT_SAMPLES);
          const m = median(samples);
          return {
            ms: m,
            instructions: samples.length,
            stats: {
              medianMs: round(m),
              minMs: round(Math.min(...samples)),
              maxMs: round(Math.max(...samples)),
            },
            meta: { endpoint: HTTPS_RTT_URL.split('/').slice(0, 3).join('/'), samples: samples.length },
          };
        },
      },
      {
        name: 'WebSocket loopback',
        run: async (): Promise<Outcome> => {
          const samples = await wsRtt(RTT_SAMPLES);
          const m = median(samples);
          return {
            ms: m,
            instructions: samples.length,
            stats: {
              medianMs: round(m),
              minMs: round(Math.min(...samples)),
              maxMs: round(Math.max(...samples)),
            },
            meta: { endpoint: '/bench-ws', samples: samples.length },
          };
        },
      },
      {
        name: 'WebRTC datachannel loopback',
        run: async (): Promise<Outcome> => {
          const samples = await rtcRtt(RTT_SAMPLES);
          const m = median(samples);
          return {
            ms: m,
            instructions: samples.length,
            stats: {
              medianMs: round(m),
              minMs: round(Math.min(...samples)),
              maxMs: round(Math.max(...samples)),
            },
            meta: { endpoint: 'in-page RTCPeerConnection pair', samples: samples.length },
          };
        },
      },
    ],
  };
}

function throughputCase(): BenchCase {
  const chunkStats = (ms: number, bytes: number): Record<string, number> => ({
    totalMs: round(ms),
    mbs: round(bytes / (1024 * 1024) / (ms / 1000)),
  });
  return {
    name: 'transport-throughput',
    description: `Sustained transfer: ${STREAM_BYTES / (1024 * 1024)} MiB over each transport (64 KiB chunks, backpressure-respecting), plus an ${'~4'} MB HTTPS GET for the internet reference — higher MB/s wins`,
    showMeta: true,
    // `ms` stays wall duration (harness best = fastest); the metric derives
    // MB/s from the stats of that best sample.
    metric: {
      name: 'MB/s',
      value: (_best, stats) => stats?.mbs ?? Number.NaN,
      digits: 1,
      lowerIsBetter: false,
    },
    variants: [
      {
        name: 'fetch HTTPS (internet)',
        run: async (): Promise<Outcome> => {
          // Two fetches, best of both (first warms DNS/TLS).
          let best = { ms: Infinity, bytes: 0 };
          for (let i = 0; i < 2; i++) {
            const r = await httpsThroughput();
            if (r.ms < best.ms) best = r;
          }
          return {
            ms: best.ms,
            instructions: 1,
            stats: chunkStats(best.ms, best.bytes),
            meta: { url: HTTPS_TPUT_URL, bytes: best.bytes },
          };
        },
      },
      {
        name: 'WebSocket loopback',
        run: async (): Promise<Outcome> => {
          const ms = await wsThroughput(STREAM_BYTES);
          return {
            ms,
            instructions: 1,
            stats: chunkStats(ms, STREAM_BYTES),
            meta: { endpoint: '/bench-ws', bytes: STREAM_BYTES },
          };
        },
      },
      {
        name: 'WebRTC datachannel loopback',
        run: async (): Promise<Outcome> => {
          const ms = await rtcThroughput(STREAM_BYTES);
          return {
            ms,
            instructions: 1,
            stats: chunkStats(ms, STREAM_BYTES),
            meta: { endpoint: 'in-page RTCPeerConnection pair', bytes: STREAM_BYTES },
          };
        },
      },
    ],
  };
}

function directSocketsProbeCase(): BenchCase {
  return {
    name: 'direct-sockets-tier',
    description:
      'Runtime tier probe: do the Isolated-Web-App-only Direct Sockets APIs exist in this context, and what does the permissions policy say? (ADR-0008 keeps them conditional; this records the measured absence)',
    showMeta: true,
    metric: { name: 'probe ms', value: (best) => best.ms, digits: 2, lowerIsBetter: true },
    variants: [
      {
        name: 'probe',
        run: async (): Promise<Outcome> => {
          const t0 = performance.now();
          const nav = navigator as Navigator & {
            openTCPSocket?: (...args: unknown[]) => unknown;
            openUDPSocket?: (...args: unknown[]) => unknown;
          };
          const meta: Record<string, string | number | boolean> = {
            secureContext: window.isSecureContext,
            crossOriginIsolated: window.crossOriginIsolated,
            openTCPSocketType: typeof nav.openTCPSocket,
            openUDPSocketType: typeof nav.openUDPSocket,
          };
          try {
            const policy = (
              document as Document & {
                permissionsPolicy?: { allowsFeature(f: string): boolean };
              }
            ).permissionsPolicy;
            meta['policyDirectSockets'] = policy
              ? policy.allowsFeature('direct-sockets')
              : 'permissionsPolicy API unavailable';
          } catch (error) {
            meta['policyDirectSockets'] = `error: ${String(error).slice(0, 60)}`;
          }
          try {
            if (typeof nav.openTCPSocket === 'function') {
              const result = await nav.openTCPSocket('example.com', 443);
              meta['openTCPSocketCall'] = `resolved: ${String(result).slice(0, 40)}`;
            } else {
              meta['openTCPSocketCall'] = 'API absent (expected outside IWA)';
            }
          } catch (error) {
            meta['openTCPSocketCall'] = `threw: ${String(error).slice(0, 80)}`;
          }
          return { ms: performance.now() - t0, instructions: 1, meta };
        },
      },
    ],
  };
}

// -- suite -------------------------------------------------------------------

export function netAvailable(): boolean {
  return typeof WebSocket !== 'undefined' && typeof RTCPeerConnection !== 'undefined';
}

export function netSuite(): Suite {
  return {
    id: 'net',
    title: 'Spike E: transports (HTTPS, WebSocket, WebRTC), Direct Sockets tier',
    spike: 'E',
    cases: [rttCase(), throughputCase(), directSocketsProbeCase()],
  };
}
