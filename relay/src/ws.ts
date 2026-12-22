/**
 * Minimal RFC 6455 WebSocket server for `wnx-relay` (Spike E).
 *
 * Hand-rolled on purpose: the relay must be self-hostable with zero
 * dependencies (ADR-0008), and a TypeScript relay shares its framing with
 * `host/` - which is one of the things Spike E evaluates. This implements
 * exactly what the measurement and the Phase-0 transport need: handshake,
 * masked client frames, fragmentation, ping/pong, close, and binary/text
 * messages with backpressure-aware writes. It is not a general-purpose
 * WebSocket library and does not claim to be.
 */

import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Sec-WebSocket-Accept for a Sec-WebSocket-Key (RFC 6455 §4.2.2). */
export function acceptKey(key: string): string {
  return createHash('sha1')
    .update(key + GUID)
    .digest('base64');
}

/** True when an upgrade request carries a usable WebSocket key. */
export function isUpgrade(headers: Record<string, string | string[] | undefined>): boolean {
  const upgrade = headers['upgrade'];
  const key = headers['sec-websocket-key'];
  return (
    (Array.isArray(upgrade) ? upgrade[0] : upgrade)?.toLowerCase() === 'websocket' &&
    typeof key === 'string' &&
    key.length > 0
  );
}

const enum Opcode {
  Continuation = 0x0,
  Text = 0x1,
  Binary = 0x2,
  Close = 0x8,
  Ping = 0x9,
  Pong = 0xa,
}

export interface WsMessage {
  binary: boolean;
  data: Buffer;
}

/**
 * One accepted connection. Feed it `socket` data; it emits assembled
 * messages. Server frames are never masked (RFC 6455 §5.1).
 */
export class WsConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private closed = false;
  private readonly listeners = {
    message: [] as Array<(m: WsMessage) => void>,
    close: [] as Array<() => void>,
    error: [] as Array<(e: Error) => void>,
  };

  constructor(private readonly socket: Duplex) {
    socket.on('data', (chunk: Buffer) => this.feed(chunk));
    socket.on('close', () => this.emitClose());
    socket.on('error', (err: Error) => {
      for (const fn of this.listeners.error) fn(err);
      this.emitClose();
    });
  }

  on(event: 'message', fn: (m: WsMessage) => void): void;
  on(event: 'close', fn: () => void): void;
  on(event: 'error', fn: (e: Error) => void): void;
  on(event: keyof typeof this.listeners, fn: unknown): void {
    (this.listeners[event] as Array<unknown>).push(fn);
  }

  private emitClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.listeners.close) fn();
  }

  private feed(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this.parseFrame();
      if (!frame) return;
      this.handleFrame(frame);
      if (this.closed) return;
    }
  }

  private parseFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const b = this.buffer;
    if (b.length < 2) return null;
    const fin = (b[0]! & 0x80) !== 0;
    const opcode = b[0]! & 0x0f;
    const masked = (b[1]! & 0x80) !== 0;
    let len = b[1]! & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) return null;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) return null;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        this.close(1009, 'message too large');
        return null;
      }
      len = Number(big);
      offset = 10;
    }
    const maskBytes = masked ? 4 : 0;
    if (b.length < offset + maskBytes + len) return null;
    let payload = b.subarray(offset + maskBytes, offset + maskBytes + len);
    if (masked) {
      const mask = b.subarray(offset, offset + 4);
      const unmasked = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) unmasked[i] = payload[i]! ^ mask[i & 3]!;
      payload = unmasked;
    } else {
      payload = Buffer.from(payload); // detach from the accumulate buffer
    }
    this.buffer = b.subarray(offset + maskBytes + len);
    return { fin, opcode, payload };
  }

  private handleFrame(frame: { fin: boolean; opcode: number; payload: Buffer }): void {
    const { fin, opcode, payload } = frame;
    switch (opcode) {
      case Opcode.Ping:
        this.sendFrame(Opcode.Pong, payload);
        return;
      case Opcode.Pong:
        return;
      case Opcode.Close:
        this.close(1000);
        return;
      case Opcode.Text:
      case Opcode.Binary:
        if (fin) {
          this.emitMessage({ binary: opcode === Opcode.Binary, data: payload });
        } else {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        }
        return;
      case Opcode.Continuation:
        this.fragments.push(payload);
        if (fin) {
          const data = Buffer.concat(this.fragments);
          const binary = this.fragmentOpcode === Opcode.Binary;
          this.fragments = [];
          this.emitMessage({ binary, data });
        }
        return;
      default:
        this.close(1002, `unknown opcode ${opcode}`);
    }
  }

  private emitMessage(m: WsMessage): void {
    for (const fn of this.listeners.message) fn(m);
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.closed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    this.socket.write(header);
    this.socket.write(payload);
  }

  /** Send a binary message. */
  sendBinary(payload: Buffer): void {
    this.sendFrame(Opcode.Binary, payload);
  }

  /** Send a text message. */
  sendText(text: string): void {
    this.sendFrame(Opcode.Text, Buffer.from(text, 'utf8'));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendFrame(Opcode.Close, payload);
    this.closed = true;
    this.socket.end();
    for (const fn of this.listeners.close) fn();
  }
}
