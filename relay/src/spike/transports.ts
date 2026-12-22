import type { EchoTransport } from './workload.ts';

export interface TransportSession {
  transport: EchoTransport;
  meta: Record<string, string | number | boolean>;
  close(): void;
}

function bytesOf(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error(`expected a binary echo, got ${typeof data}`);
}

function timeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

class WebSocketEchoTransport implements EchoTransport {
  bufferedAmount = 0;
  private handler: ((bytes: Uint8Array) => void) | undefined;

  constructor(private readonly socket: WebSocket) {
    socket.binaryType = 'arraybuffer';
    socket.onmessage = (event) => {
      this.bufferedAmount = socket.bufferedAmount;
      this.handler?.(bytesOf(event.data));
    };
  }

  setMessageHandler(handler: (bytes: Uint8Array) => void): void {
    this.handler = handler;
  }

  send(bytes: Uint8Array): void {
    this.socket.send(bytes);
    this.bufferedAmount = this.socket.bufferedAmount;
  }

  async waitForDrain(targetBytes: number): Promise<void> {
    const deadline = performance.now() + 10_000;
    while (this.socket.bufferedAmount > targetBytes) {
      if (performance.now() >= deadline) throw new Error('WebSocket bufferedAmount drain timed out');
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    this.bufferedAmount = this.socket.bufferedAmount;
  }
}

export async function openWebSocketEcho(url: string): Promise<TransportSession> {
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  await timeout(
    new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('WebSocket connection failed'));
    }),
    10_000,
    'WebSocket open',
  );
  const transport = new WebSocketEchoTransport(socket);
  return {
    transport,
    meta: {
      topology: 'browser → local Node ws echo server → browser',
      urlPath: new URL(url).pathname,
      binaryType: socket.binaryType,
      subprotocol: socket.protocol || 'none',
      tls: new URL(url).protocol === 'wss:',
    },
    close: () => socket.close(),
  };
}

function waitForOpen(channel: RTCDataChannel): Promise<void> {
  if (channel.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    channel.onopen = () => resolve();
    channel.onerror = () => reject(new Error('WebRTC data channel failed'));
  });
}

async function gather(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      if (pc.iceGatheringState !== 'complete') return;
      pc.removeEventListener('icegatheringstatechange', done);
      resolve();
    };
    pc.addEventListener('icegatheringstatechange', done);
    done();
  });
}

class WebRTCEchoTransport implements EchoTransport {
  private handler: ((bytes: Uint8Array) => void) | undefined;

  constructor(private readonly channel: RTCDataChannel) {
    channel.binaryType = 'arraybuffer';
    channel.onmessage = (event) => this.handler?.(bytesOf(event.data));
  }

  get bufferedAmount(): number {
    return this.channel.bufferedAmount;
  }

  setMessageHandler(handler: (bytes: Uint8Array) => void): void {
    this.handler = handler;
  }

  send(bytes: Uint8Array<ArrayBuffer>): void {
    this.channel.send(bytes);
  }

  waitForDrain(targetBytes: number): Promise<void> {
    this.channel.bufferedAmountLowThreshold = targetBytes;
    return timeout(
      new Promise<void>((resolve) => {
        const check = (): void => {
          if (this.channel.bufferedAmount > targetBytes) return;
          this.channel.removeEventListener('bufferedamountlow', check);
          resolve();
        };
        this.channel.addEventListener('bufferedamountlow', check);
        check();
      }),
      10_000,
      'WebRTC bufferedAmount drain',
    );
  }
}

/** Local host-candidate data channel; no STUN/TURN or external signalling service. */
export async function openWebRTCEcho(): Promise<TransportSession> {
  const pc1 = new RTCPeerConnection({ iceServers: [] });
  const pc2 = new RTCPeerConnection({ iceServers: [] });
  const channel1 = pc1.createDataChannel('echo', { ordered: true });
  channel1.binaryType = 'arraybuffer';
  let channel2: RTCDataChannel | undefined;
  const channel2Ready = new Promise<RTCDataChannel>((resolve) => {
    pc2.ondatachannel = (event) => {
      channel2 = event.channel;
      channel2.binaryType = 'arraybuffer';
      channel2.onmessage = (message) => channel2?.send(message.data);
      resolve(channel2);
    };
  });
  const opened1 = waitForOpen(channel1);
  void opened1.catch(() => {});
  try {
    const offer = await pc1.createOffer();
    await pc1.setLocalDescription(offer);
    await timeout(gather(pc1), 10_000, 'WebRTC offer ICE gathering');
    await pc2.setRemoteDescription(pc1.localDescription!);
    const answer = await pc2.createAnswer();
    await pc2.setLocalDescription(answer);
    await timeout(gather(pc2), 10_000, 'WebRTC answer ICE gathering');
    await pc1.setRemoteDescription(pc2.localDescription!);
    const peerChannel = await timeout(channel2Ready, 10_000, 'WebRTC data channel');
    await timeout(Promise.all([opened1, waitForOpen(peerChannel)]), 10_000, 'WebRTC data channel open');
    const transport = new WebRTCEchoTransport(channel1);
    return {
      transport,
      meta: {
        topology: 'two local RTCPeerConnections → reliable ordered data channel echo → browser',
        iceServers: 0,
        signalling: 'in-page offer/answer with non-trickle host-candidate SDP',
        ordered: channel1.ordered,
        binaryType: channel1.binaryType,
        iceConnectionState: pc1.iceConnectionState,
        iceGatheringState: pc1.iceGatheringState,
        readyState: channel1.readyState,
      },
      close: () => {
        channel1.close();
        channel2?.close();
        pc1.close();
        pc2.close();
      },
    };
  } catch (error) {
    channel1.close();
    channel2?.close();
    pc1.close();
    pc2.close();
    throw error;
  }
}
