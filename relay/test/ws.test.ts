import { describe, expect, it } from 'vitest';
import { startRelay } from '../src/index.ts';
import { acceptKey, isUpgrade } from '../src/ws.ts';

/** Node's WebSocket client (global since Node 22) against the hand-rolled server. */
function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('connect failed'));
  });
}

function next(ws: WebSocket): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    // Text frames arrive as strings, binary (binaryType=arraybuffer) as buffers.
    ws.onmessage = (e) => resolve(e.data as string | ArrayBuffer);
    ws.onerror = () => reject(new Error('socket error'));
  });
}

describe('wnx-relay (Spike E)', () => {
  it('computes the RFC 6455 accept key', () => {
    // Example from RFC 6455 §1.3.
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('rejects non-upgrade requests', () => {
    expect(isUpgrade({ upgrade: 'websocket', 'sec-websocket-key': 'x' })).toBe(true);
    expect(isUpgrade({ upgrade: 'h2c' })).toBe(false);
    expect(isUpgrade({})).toBe(false);
  });

  it('echoes binary and text messages byte-exactly', async () => {
    const relay = await startRelay();
    try {
      const ws = await connect(relay.url);
      const bytes = new Uint8Array([0, 1, 2, 254, 255]);
      ws.send(bytes);
      const echo = await next(ws);
      expect(typeof echo).not.toBe('string');
      expect(new Uint8Array(echo as ArrayBuffer)).toEqual(bytes);
      ws.send('hello relay');
      expect(await next(ws)).toBe('hello relay');
      ws.close();
    } finally {
      await relay.close();
    }
  });

  it('sinks counted bytes and answers FLUSH with the total', async () => {
    const relay = await startRelay();
    try {
      const ws = await connect(relay.url);
      ws.send('SINK');
      const chunk = new Uint8Array(1024).fill(7);
      for (let i = 0; i < 5; i++) ws.send(chunk);
      ws.send('FLUSH');
      expect(await next(ws)).toBe('5120');
      ws.close();
    } finally {
      await relay.close();
    }
  });

  it('assembles fragmented client messages', async () => {
    const relay = await startRelay();
    try {
      // Node's WebSocket API does not expose raw fragmentation, so build the
      // frames by hand over a raw socket: text "AB" without FIN, then "CD"
      // as a continuation with FIN. The relay must echo the assembled "ABCD".
      const { connect: rawConnect } = await import('node:net');
      const url = new URL(relay.url);
      const socket = rawConnect({ host: url.hostname, port: relay.port });
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(
        'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
      const head = await new Promise<string>((resolve) => {
        let data = '';
        const onData = (c: Buffer): void => {
          data += c.toString('latin1');
          if (data.includes('\r\n\r\n')) {
            socket.off('data', onData);
            resolve(data);
          }
        };
        socket.on('data', onData);
      });
      expect(head).toContain('101 Switching Protocols');
      const mask = Buffer.from([1, 2, 3, 4]);
      const frame = (first: boolean, opcode: number, payload: string): Buffer => {
        const body = Buffer.from(payload, 'utf8');
        const masked = Buffer.from(body.map((b, i) => b ^ mask[i & 3]!));
        return Buffer.concat([Buffer.from([(first ? 0x80 : 0) | opcode, 0x80 | body.length]), mask, masked]);
      };
      socket.write(frame(false, 0x1, 'AB')); // text, no FIN
      socket.write(frame(true, 0x0, 'CD')); // continuation, FIN
      const reply = await new Promise<Buffer>((resolve) => {
        socket.once('data', (chunk) => resolve(chunk));
      });
      // Server text frame: 0x81, len 4, payload ABCD.
      expect(reply[0]).toBe(0x81);
      expect(reply.subarray(2).toString('utf8')).toBe('ABCD');
      socket.destroy();
    } finally {
      await relay.close();
    }
  });
});
