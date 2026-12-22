import { openWebRTCEcho, openWebSocketEcho, type TransportSession } from './transports.ts';
import { measureEchoTransport, type EchoMeasurement, type EchoWorkloadConfig } from './workload.ts';

export type TransportVariant = 'websocket' | 'webrtc';
export type NetworkSample = EchoMeasurement & {
  meta: Record<string, string | number | boolean>;
};

export interface NetworkCapabilities {
  secureContext: boolean;
  crossOriginIsolated: boolean;
  webSocketAvailable: boolean;
  webRtcAvailable: boolean;
  directSocketsType: string;
  directSocketsAvailable: boolean;
  directSocketsMeasurement: 'not attempted; ordinary page is not an installed IWA';
}

async function openVariant(variant: TransportVariant, webSocketUrl: string): Promise<TransportSession> {
  return variant === 'websocket' ? openWebSocketEcho(webSocketUrl) : openWebRTCEcho();
}

export async function runNetworkBrowser(options: {
  webSocketUrl: string;
  config: EchoWorkloadConfig;
  repetitions?: number;
}): Promise<{ results: Record<TransportVariant, NetworkSample[]>; capabilities: NetworkCapabilities }> {
  const repetitions = options.repetitions ?? 5;
  if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 20) {
    throw new RangeError('invalid network repetition count');
  }
  const directSockets = (navigator as Navigator & { directSockets?: unknown }).directSockets;
  const capabilities: NetworkCapabilities = {
    secureContext: window.isSecureContext,
    crossOriginIsolated: window.crossOriginIsolated,
    webSocketAvailable: typeof WebSocket !== 'undefined',
    webRtcAvailable: typeof RTCPeerConnection !== 'undefined',
    directSocketsType: typeof directSockets,
    directSocketsAvailable: typeof directSockets === 'object' && directSockets !== null,
    directSocketsMeasurement: 'not attempted; ordinary page is not an installed IWA',
  };
  if (!window.isSecureContext) throw new Error('network spike requires a secure context');
  if (!capabilities.webSocketAvailable || !capabilities.webRtcAvailable) {
    throw new Error('WebSocket and WebRTC are both required for this comparison');
  }

  const results = {} as Record<TransportVariant, NetworkSample[]>;
  for (const variant of ['websocket', 'webrtc'] as const) {
    const samples: NetworkSample[] = [];
    // Fresh setup and a complete untimed workload warm-up precede recording.
    const warmup = await openVariant(variant, options.webSocketUrl);
    try {
      await measureEchoTransport(warmup.transport, options.config);
    } finally {
      warmup.close();
    }
    for (let repetition = 0; repetition < repetitions; repetition++) {
      const setupStarted = performance.now();
      const session = await openVariant(variant, options.webSocketUrl);
      const setupMs = performance.now() - setupStarted;
      try {
        const measurement = await measureEchoTransport(session.transport, options.config);
        samples.push({
          ...measurement,
          meta: {
            variant,
            repetition,
            verified: measurement.verified,
            setupMs,
            ...session.meta,
          },
        });
      } finally {
        session.close();
      }
    }
    results[variant] = samples;
    await fetch('/log', {
      method: 'POST',
      body: `${variant}: ${samples.length} verified repetitions`,
    });
  }
  return { results, capabilities };
}
