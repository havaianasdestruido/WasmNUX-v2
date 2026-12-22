/**
 * `@wasmnux/relay` — `wnx-relay`: network egress, framing and signalling.
 *
 * Phase-0 implementation for Spike E: a dependency-free WebSocket relay
 * (see `ws.ts` for the framing) with the two transport modes the benchmark
 * measures. The constraints from ADR-0008 that shape what is here:
 *
 * - **The relay is untrusted** (ROADMAP §10): this Phase-0 build measures
 *   *transport* only — the end-to-end encryption layer that makes a hostile
 *   relay unable to intercept is a follow-up (Spike E report §5), not
 *   implemented here.
 * - **Self-hostable, zero dependencies**: the framing is hand-rolled; the
 *   whole relay starts with `startRelay()` and one port.
 * - **WebSocket by default** — measured against WebRTC and Direct Sockets
 *   in the `network` bench suite; the Rust-vs-TypeScript question in
 *   ROADMAP §2 is answered by Spike E's report (framing shared with
 *   `host/`, measured cost of the hop).
 *
 * Protocol (after the RFC 6455 handshake), chosen so the benchmark can
 * measure one-way throughput and round-trip latency through the same
 * connection:
 *
 * - any **text** `SINK` message switches the connection into sink mode:
 *   subsequent **binary** messages are counted, not forwarded;
 * - text `FLUSH` in sink mode replies with the decimal byte count;
 * - everything else is **echoed** back (binary as binary, text as text),
 *   which is the RTT shape a tunneled connection pays.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WsConnection, acceptKey, isUpgrade } from './ws.ts';

export interface RelayServer {
  /** The bound port (ephemeral when startRelay() is called without one). */
  readonly port: number;
  /** `ws://127.0.0.1:<port>` for clients on this host. */
  readonly url: string;
  close(): Promise<void>;
}

/** Start the relay on 127.0.0.1 (measurement default; bind host configurable). */
export async function startRelay(options: { port?: number; host?: string } = {}): Promise<RelayServer> {
  const host = options.host ?? '127.0.0.1';
  const sockets = new Set<Duplex>();
  const server: Server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('wnx-relay: WebSocket endpoint at this origin\n');
  });

  server.on('upgrade', (req, socket) => {
    if (!isUpgrade(req.headers)) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${acceptKey(String(req.headers['sec-websocket-key']))}\r\n` +
        '\r\n',
    );
    const ws = new WsConnection(socket);
    let sinkBytes = 0;
    let sink = false;
    ws.on('message', (message) => {
      if (!message.binary) {
        const text = message.data.toString('utf8');
        if (text === 'SINK') {
          sink = true;
          sinkBytes = 0;
          return;
        }
        if (text === 'FLUSH') {
          ws.sendText(String(sinkBytes));
          return;
        }
        ws.sendText(text);
        return;
      }
      if (sink) {
        sinkBytes += message.data.length;
        return;
      }
      ws.sendBinary(message.data);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, resolve);
  });
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `ws://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

export { WsConnection, acceptKey, isUpgrade } from './ws.ts';
