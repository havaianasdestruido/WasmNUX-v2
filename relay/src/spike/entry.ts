import { runNetworkBrowser } from './browser.ts';
import { DEFAULT_ECHO_WORKLOAD, type EchoWorkloadConfig } from './workload.ts';

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const number = (name: keyof EchoWorkloadConfig): number => {
    const value = params.get(name);
    return value === null ? DEFAULT_ECHO_WORKLOAD[name] : Number(value);
  };
  const config: EchoWorkloadConfig = {
    rttMessages: number('rttMessages'),
    rttBytes: number('rttBytes'),
    messages: number('messages'),
    messageBytes: number('messageBytes'),
    window: number('window'),
    maxBufferedBytes: number('maxBufferedBytes'),
    timeoutMs: number('timeoutMs'),
  };
  const repetitions = Number(params.get('repetitions') ?? 5);
  const webSocketUrl = new URL('/ws-echo', location.origin);
  webSocketUrl.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const measured = await runNetworkBrowser({
    webSocketUrl: webSocketUrl.href,
    config,
    repetitions,
  });
  const report = {
    schemaVersion: 1,
    kind: 'network-transport-capability-measurement',
    generatedAt: new Date().toISOString(),
    environment: {
      userAgent: navigator.userAgent,
      secureContext: window.isSecureContext,
      crossOriginIsolated: window.crossOriginIsolated,
    },
    request: { ...config, repetitions },
    capabilities: measured.capabilities,
    limitations: [
      'Local echo transports are not guest TCP/IP, Internet egress, apt, or a Debian workload.',
      'WebSocket and WebRTC have different endpoints and setup paths; this is not the ADR-0008 controlled same-endpoint comparison.',
      'Direct Sockets is only probed as a capability; no IWA installation or raw-socket measurement is claimed.',
      'No packet loss, congestion, Internet RTT, TLS WebSocket, application end-to-end encryption, or hostile-relay test is included.',
      'Throughput is sent application payload divided by total request→echo wall time; returned echo bytes are verified but not counted again.',
    ],
    results: measured.results,
  };
  await fetch('/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(report),
  });
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
  await fetch('/error', { method: 'POST', body: message });
}
