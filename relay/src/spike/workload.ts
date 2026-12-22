export interface EchoTransport {
  readonly bufferedAmount: number;
  setMessageHandler(handler: (bytes: Uint8Array) => void): void;
  send(bytes: Uint8Array<ArrayBuffer>): void;
  waitForDrain(targetBytes: number): Promise<void>;
}

export interface EchoWorkloadConfig {
  rttMessages: number;
  rttBytes: number;
  messages: number;
  messageBytes: number;
  window: number;
  maxBufferedBytes: number;
  timeoutMs: number;
}

export const DEFAULT_ECHO_WORKLOAD: EchoWorkloadConfig = {
  rttMessages: 32,
  rttBytes: 64,
  messages: 64,
  messageBytes: 16_384,
  window: 16,
  maxBufferedBytes: 131_072,
  timeoutMs: 10_000,
};

export interface EchoMeasurement {
  verified: true;
  ms: number;
  instructions: number;
  rttMs: number[];
  stats: {
    rttMedianMs: number;
    rttP95Ms: number;
    throughputMs: number;
    throughputMiBps: number;
    rttBytesSent: number;
    rttBytesReceived: number;
    throughputBytesSent: number;
    throughputBytesReceived: number;
    drainEvents: number;
    drainMs: number;
    messages: number;
    messageBytes: number;
    window: number;
  };
}

export function validateEchoWorkload(config: EchoWorkloadConfig): void {
  const integer = (value: number, minimum: number, maximum: number): boolean =>
    Number.isSafeInteger(value) && value >= minimum && value <= maximum;
  if (
    !integer(config.rttMessages, 1, 256) ||
    !integer(config.rttBytes, 4, 65_536) ||
    !integer(config.messages, 1, 1024) ||
    !integer(config.messageBytes, 4, 1_048_576) ||
    !integer(config.window, 1, 128) ||
    !integer(config.maxBufferedBytes, 4096, 16 * 1_048_576) ||
    !integer(config.timeoutMs, 1, 60_000) ||
    config.rttMessages * config.rttBytes > 4 * 1_048_576 ||
    config.messages * config.messageBytes > 64 * 1_048_576
  ) {
    throw new RangeError('invalid echo workload configuration');
  }
}

/** Sequence in the first four bytes; every remaining byte is deterministic too. */
export function echoPayload(sequence: number, length: number): Uint8Array<ArrayBuffer> {
  if (
    !Number.isSafeInteger(sequence) ||
    sequence < 0 ||
    sequence > 0xffffffff ||
    !Number.isSafeInteger(length) ||
    length < 4
  ) {
    throw new RangeError('invalid echo payload');
  }
  const bytes = new Uint8Array(length);
  new DataView(bytes.buffer).setUint32(0, sequence, true);
  let state = (sequence ^ 0x9e3779b9) >>> 0;
  for (let i = 4; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
}

export function median(values: number[]): number {
  if (!values.length) throw new Error('median of an empty sample');
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function percentile95(values: number[]): number {
  if (!values.length) throw new Error('p95 of an empty sample');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

interface Pending {
  expected: Uint8Array;
  promise: Promise<number>;
  resolve: (bytes: number) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Measure verified request→echo RTT and a bounded-window echo throughput phase. */
export async function measureEchoTransport(
  transport: EchoTransport,
  config: EchoWorkloadConfig = DEFAULT_ECHO_WORKLOAD,
): Promise<EchoMeasurement> {
  validateEchoWorkload(config);
  const pending = new Map<number, Pending>();
  let protocolError: Error | undefined;

  const failAll = (error: Error): void => {
    protocolError ??= error;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  };

  transport.setMessageHandler((bytes) => {
    try {
      if (bytes.length < 4) throw new Error('echo payload shorter than sequence header');
      const sequence = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
      const item = pending.get(sequence);
      if (!item) throw new Error(`unexpected or duplicate echo sequence ${sequence}`);
      if (
        bytes.length !== item.expected.length ||
        bytes.some((value, index) => value !== item.expected[index])
      ) {
        throw new Error(`echo payload mismatch at sequence ${sequence}`);
      }
      pending.delete(sequence);
      clearTimeout(item.timer);
      item.resolve(bytes.length);
    } catch (error) {
      failAll(error instanceof Error ? error : new Error(String(error)));
    }
  });

  const roundTrip = (sequence: number, length: number): Promise<number> => {
    if (protocolError) return Promise.reject(protocolError);
    const expected = echoPayload(sequence, length);
    let resolve!: (bytes: number) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<number>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const timer = setTimeout(() => {
      const item = pending.get(sequence);
      if (item) {
        pending.delete(sequence);
        item.reject(new Error(`echo sequence ${sequence} timed out after ${config.timeoutMs} ms`));
      }
    }, config.timeoutMs);
    pending.set(sequence, { expected, promise, resolve, reject, timer });
    try {
      transport.send(expected);
    } catch (error) {
      const item = pending.get(sequence);
      if (item) {
        pending.delete(sequence);
        clearTimeout(timer);
        item.reject(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return promise;
  };

  const rttMs: number[] = [];
  let rttBytesReceived = 0;
  const rttStarted = performance.now();
  for (let sequence = 0; sequence < config.rttMessages; sequence++) {
    const started = performance.now();
    rttBytesReceived += await roundTrip(sequence, config.rttBytes);
    rttMs.push(performance.now() - started);
  }
  const rttWallMs = performance.now() - rttStarted;

  const throughputStarted = performance.now();
  const all: Promise<number>[] = [];
  let throughputBytesReceived = 0;
  let drainEvents = 0;
  let drainMs = 0;
  for (let index = 0; index < config.messages; index++) {
    while (pending.size >= config.window)
      await Promise.race([...pending.values()].map((item) => item.promise));
    while (transport.bufferedAmount > config.maxBufferedBytes) {
      const drainStarted = performance.now();
      await transport.waitForDrain(Math.floor(config.maxBufferedBytes / 2));
      drainMs += performance.now() - drainStarted;
      drainEvents++;
    }
    const promise = roundTrip(0x80000000 + index, config.messageBytes);
    all.push(promise);
    // Attach a handler immediately so a rejection is never left unobserved while
    // the bounded window is full.
    void promise.catch(() => {});
  }
  const received = await Promise.all(all);
  for (const bytes of received) throughputBytesReceived += bytes;
  const throughputMs = performance.now() - throughputStarted;
  if (protocolError) throw protocolError;
  if (pending.size) throw new Error(`${pending.size} echo requests remained pending`);

  const rttBytesSent = config.rttMessages * config.rttBytes;
  const throughputBytesSent = config.messages * config.messageBytes;
  if (rttBytesReceived !== rttBytesSent || throughputBytesReceived !== throughputBytesSent) {
    throw new Error('echo byte count mismatch');
  }
  if (!(throughputMs > 0)) throw new Error('invalid throughput interval');
  return {
    verified: true,
    ms: rttWallMs + throughputMs,
    instructions: rttBytesSent + throughputBytesSent,
    rttMs,
    stats: {
      rttMedianMs: median(rttMs),
      rttP95Ms: percentile95(rttMs),
      throughputMs,
      throughputMiBps: throughputBytesSent / 1_048_576 / (throughputMs / 1000),
      rttBytesSent,
      rttBytesReceived,
      throughputBytesSent,
      throughputBytesReceived,
      drainEvents,
      drainMs,
      messages: config.messages,
      messageBytes: config.messageBytes,
      window: config.window,
    },
  };
}
