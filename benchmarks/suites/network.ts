/**
 * Spike E: transport measurement — WebSocket relay vs WebRTC vs Direct
 * Sockets (ADR-0008).
 *
 * ADR-0008's "What Spike E must produce" asks for throughput and RTT for
 * the three transports from the same host to the same endpoint, a
 * user-space TCP/IP stack shortlist (desk research in the spike report),
 * and an end-to-end `apt` timing (Phase 1 — no guest OS yet). This suite
 * measures the first: the browser page is the client, `wnx-relay`
 * (started by the browser runner, URL passed via `?relay=`) is the
 * endpoint, and WebRTC loops back inside the page through the same host
 * network stack.
 *
 * Direct Sockets only exist in an Isolated Web App build, so its case is
 * a probe: it records availability and the construction error, which is
 * exactly what `wnx doctor` will report (ADR-0008).
 *
 * The factory returns null in Node, so `bench --all` stays green.
 */

import type { BenchCase, MetricSpec, Suite, Variant } from '../src/types.ts';

/** Bytes moved per throughput sample. */
const TRANSFER_BYTES = 8 * 1024 * 1024;
/** Frame/chunk size for the throughput cases. */
const CHUNK_BYTES = 64 * 1024;
const RTT_ROUNDS = 100;

const rttUs: MetricSpec = {
  name: 'µs/RTT',
  lowerIsBetter: true,
  value: (best) => (best.ms / RTT_ROUNDS) * 1000,
  digits: 0,
};

const mbPerSec: MetricSpec = {
  name: 'MB/s',
  value: (best) => (best.ms > 0 ? TRANSFER_BYTES / (1024 * 1024) / (best.ms / 1000) : 0),
  digits: 1,
};

function relayUrl(): string | null {
  if (typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('relay');
}

/** Open the relay WebSocket; throws with an actionable message when missing. */
function openRelay(): Promise<WebSocket> {
  const url = relayUrl();
  if (!url) throw new Error('no relay URL (?relay=) — run this suite via npm run bench:browser');
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const timer = setTimeout(() => reject(new Error(`relay connect timeout: ${url}`)), 10_000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`relay connection failed: ${url}`));
    };
  });
}

function nextMessage(ws: WebSocket, timeoutMs = 30_000): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    // Text frames arrive as strings even with binaryType=arraybuffer.
    const timer = setTimeout(
      () => reject(new Error(`relay message timeout after ${timeoutMs} ms`)),
      timeoutMs,
    );
    ws.onmessage = (event) => {
      clearTimeout(timer);
      resolve(event.data as string | ArrayBuffer);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('relay socket error mid-message'));
    };
  });
}

/** Loopback WebRTC data channel: two peers in this page, local SDP exchange. */
interface ChannelPair {
  /** Offerer side: send here. */
  out: RTCDataChannel;
  /** Answerer side: receives what `out` sends. */
  in: RTCDataChannel;
}

async function openDataChannel(): Promise<ChannelPair> {
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  const scopeTimer = setTimeout(() => {
    a.close();
    b.close();
  }, 15_000);
  // A candidate gathered by X must be added to X's PEER, and only once that
  // peer has the remote description; anything earlier is queued per target.
  const queued = new Map<RTCPeerConnection, RTCIceCandidate[]>();
  const onCandidate =
    (from: RTCPeerConnection, to: RTCPeerConnection) =>
    (e: RTCPeerConnectionIceEvent): void => {
      if (!e.candidate) return;
      if (to.remoteDescription) void to.addIceCandidate(e.candidate).catch(() => {});
      else (queued.get(to) ?? queued.set(to, []).get(to)!).push(e.candidate);
    };
  a.onicecandidate = onCandidate(a, b);
  b.onicecandidate = onCandidate(b, a);
  // The channel must be created by the OFFERER (a): the offer carries the
  // data-channel m-line; the answerer only reacts via ondatachannel.
  const channel = a.createDataChannel('wnx');
  const open = new Promise<RTCDataChannel>((resolve) => {
    channel.onopen = () => resolve(channel);
  });
  // Datachannels do not echo: a message sent on `out` arrives on the
  // answerer's view. The answerer echoes by default so the offerer side
  // sees round trips; throughput replaces the echo with a counter.
  const answererReady = new Promise<RTCDataChannel>((resolve) => {
    b.ondatachannel = (e) => {
      // Echo by default (RTT shape); throughput replaces it with a counter.
      e.channel.onmessage = (ev) => e.channel.send(ev.data);
      resolve(e.channel);
    };
  });
  const offer = await a.createOffer();
  await a.setLocalDescription(offer);
  await b.setRemoteDescription(offer);
  const answer = await b.createAnswer();
  await b.setLocalDescription(answer);
  await a.setRemoteDescription(answer);
  for (const c of queued.get(a) ?? []) await a.addIceCandidate(c).catch(() => {});
  for (const c of queued.get(b) ?? []) await b.addIceCandidate(c).catch(() => {});
  const fail = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('webrtc data channel open timeout (ICE failed?)')), 15_000),
  );
  const [opened, answerer] = await Promise.all([
    Promise.race([open, fail]),
    Promise.race([answererReady, fail]),
  ]);
  clearTimeout(scopeTimer);
  // Keep both peer connections alive for the channel's lifetime; they are
  // reclaimed with the page.
  void a;
  void b;
  return { out: opened, in: answerer };
}

function withTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 15_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs),
    ),
  ]);
}

function collect(channel: RTCDataChannel, bytes: number): Promise<number> {
  return new Promise((resolve, reject) => {
    let received = 0;
    const timer = setTimeout(
      () => reject(new Error(`webrtc receive timeout at ${received}/${bytes}`)),
      60_000,
    );
    channel.onmessage = (event) => {
      received += (event.data as ArrayBuffer).byteLength;
      if (received >= bytes) {
        clearTimeout(timer);
        resolve(received);
      }
    };
  });
}

export function networkSuite(): Suite | null {
  if (typeof WebSocket === 'undefined' || typeof RTCPeerConnection === 'undefined') return null;

  const cases: BenchCase[] = [];

  cases.push({
    name: 'transport-rtt',
    description: `${RTT_ROUNDS} sequential ping/pong round trips: WebSocket through the relay (same host), WebRTC data channel looped back in-page`,
    variants: [
      {
        name: 'ws relay echo',
        run: async () => {
          console.log('rtt: ws relay echo start');
          const ws = await openRelay();
          const ping = new Uint8Array(64).fill(0xab);
          // Warm the connection once before timing.
          ws.send(ping);
          await nextMessage(ws);
          const t0 = performance.now();
          for (let i = 0; i < RTT_ROUNDS; i++) {
            ws.send(ping);
            await nextMessage(ws);
          }
          const ms = performance.now() - t0;
          ws.close();
          return { ms, instructions: 0, stats: {}, meta: { rounds: RTT_ROUNDS } };
        },
      },
      {
        name: 'webrtc datachannel',
        run: async () => {
          console.log('rtt: webrtc start');
          const { out: channel } = await openDataChannel();
          console.log('rtt: webrtc channel open');
          const ping = new Uint8Array(64).fill(0xcd);
          channel.send(ping); // warm-up
          await withTimeout(
            new Promise<void>((resolve) => {
              channel.onmessage = () => resolve();
            }),
            'webrtc warm-up ping',
          );
          const t0 = performance.now();
          for (let i = 0; i < RTT_ROUNDS; i++) {
            await withTimeout(
              new Promise<void>((resolve) => {
                channel.onmessage = () => resolve();
                channel.send(ping);
              }),
              `webrtc rtt round ${i}`,
              5_000,
            );
          }
          const ms = performance.now() - t0;
          channel.close();
          return { ms, instructions: 0, stats: {}, meta: { rounds: RTT_ROUNDS } };
        },
      },
    ],
    metric: rttUs,
    showMeta: true,
  });

  cases.push({
    name: 'transport-throughput',
    description: `${TRANSFER_BYTES / (1024 * 1024)} MiB in ${CHUNK_BYTES / 1024} KiB chunks: WebSocket sink mode through the relay, WebRTC data channel loopback`,
    variants: [
      {
        name: 'ws relay sink',
        run: async () => {
          console.log('throughput: ws sink start');
          const ws = await openRelay();
          ws.send('SINK');
          const chunk = new Uint8Array(CHUNK_BYTES).fill(0x5a);
          const expected = TRANSFER_BYTES;
          const t0 = performance.now();
          for (let sent = 0; sent < expected; sent += CHUNK_BYTES) ws.send(chunk);
          ws.send('FLUSH');
          const reply = await nextMessage(ws);
          if (typeof reply !== 'string') throw new Error('FLUSH reply was not text');
          const ms = performance.now() - t0;
          ws.close();
          const counted = Number(reply);
          if (counted !== expected) throw new Error(`relay counted ${counted} bytes, sent ${expected}`);
          return { ms, instructions: 0, stats: {}, meta: { bytes: expected } };
        },
      },
      {
        name: 'webrtc datachannel',
        run: async () => {
          console.log('throughput: webrtc start');
          const pair = await openDataChannel();
          console.log('throughput: webrtc channel open');
          const chunk = new Uint8Array(CHUNK_BYTES).fill(0xa5);
          const expected = TRANSFER_BYTES;
          // One-way: count on the answerer side, replacing its echo.
          const received = collect(pair.in, expected);
          const t0 = performance.now();
          // Respect SCTP backpressure: the browser warns above ~64 KiB per
          // send and buffers megabytes before throttling.
          pair.out.bufferedAmountLowThreshold = 4 * 1024 * 1024;
          for (let sent = 0; sent < expected; sent += CHUNK_BYTES) {
            if (pair.out.bufferedAmount > 8 * 1024 * 1024)
              await withTimeout(
                new Promise<void>((resolve) => {
                  pair.out.onbufferedamountlow = () => resolve();
                }),
                'webrtc bufferedamountlow',
              );
            pair.out.send(chunk);
          }
          const got = await received;
          const ms = performance.now() - t0;
          pair.out.close();
          pair.in.close();
          if (got !== expected) throw new Error(`received ${got} of ${expected}`);
          return { ms, instructions: 0, stats: {}, meta: { bytes: expected } };
        },
      },
    ],
    metric: mbPerSec,
    showMeta: true,
  });

  const directSockets: Variant = {
    name: 'availability probe',
    run: async () => {
      // Direct Sockets exist only in an Isolated Web App (ADR-0008); this
      // records what a normal context sees, which is what `wnx doctor`
      // reports. Construction is attempted when the API exists.
      const scope = globalThis as typeof globalThis & {
        TCPSocket?: new (host: string, port: number) => unknown;
        UDPSocket?: new (options?: object) => unknown;
      };
      const tcp = typeof scope.TCPSocket === 'function';
      const udp = typeof scope.UDPSocket === 'function';
      let connect = 0;
      let error = '';
      if (tcp) {
        try {
          const socket = new scope.TCPSocket!('127.0.0.1', 9); // discard port, close immediately
          void socket;
          connect = 1;
        } catch (err) {
          error = String(err).slice(0, 160);
        }
      }
      return {
        ms: 0,
        instructions: 0,
        stats: {},
        meta: { tcp: tcp ? 1 : 0, udp: udp ? 1 : 0, connect, error: error || 'none' },
      };
    },
  };

  cases.push({
    name: 'direct-sockets',
    description:
      'Isolated-Web-App-only API probe (ADR-0008): availability and construction error in this context',
    variants: [directSockets],
    metric: {
      name: 'ms',
      lowerIsBetter: true,
      value: (best) => best.ms,
      digits: 3,
    },
    showMeta: true,
  });

  return {
    id: 'network',
    title: 'Spike E: relay WebSocket vs WebRTC vs Direct Sockets',
    spike: 'E',
    cases,
    verify: async () => {
      // The relay must answer before anything is timed, and echo must be
      // byte-exact (the untrusted-relay transport has to at least not
      // corrupt).
      const ws = await openRelay();
      const probe = new Uint8Array([1, 2, 3, 4, 255]);
      ws.send(probe);
      const echo = await nextMessage(ws);
      ws.close();
      if (typeof echo === 'string') throw new Error('binary echo came back as text');
      const back = new Uint8Array(echo);
      if (back.length !== probe.length || back.some((b, i) => b !== probe[i]))
        throw new Error('relay echo mismatch');
    },
  };
}
