import { displayConfigs, runDisplayBrowser } from './browser.ts';

async function main(): Promise<void> {
  const params = new URLSearchParams(location.search);
  const width = Number(params.get('width') ?? 1280);
  const height = Number(params.get('height') ?? 720);
  const frames = Number(params.get('frames') ?? 32);
  const report = {
    schemaVersion: 1,
    kind: 'display-capability-measurement',
    generatedAt: new Date().toISOString(),
    environment: {
      userAgent: navigator.userAgent,
      secureContext: window.isSecureContext,
      crossOriginIsolated: window.crossOriginIsolated,
    },
    limitations: [
      'Timings cover row updates and host API submission/completion; setup and final verification (including WebGPU replay/read-back) are untimed.',
      'These timings are not input-to-photon latency or physical scanout timing.',
      'A software WebGPU/WebGL adapter is not a guest GPU and proves no virgl, Venus, or Mesa conformance.',
      'Connected 1-pixel opacity-0 canvases do not measure visible desktop compositing.',
      'No physical display, power, thermals, or compositor frame scheduling is controlled.',
    ],
    results: await runDisplayBrowser({
      url: '/display-worker.js',
      configs: displayConfigs(width, height, frames),
    }),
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
