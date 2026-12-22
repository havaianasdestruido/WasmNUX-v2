import {
  DISPLAY_VARIANTS,
  measureDisplayCase,
  type DisplaySpikeConfig,
  type DisplayVariant,
} from './spike.ts';
import type { Outcome } from '../../../benchmarks/src/types.ts';

export interface DisplayBrowserRun {
  url: string;
  configs: DisplaySpikeConfig[];
  warmup?: boolean;
}

let nextId = 0;
async function runTransferred(url: string, config: DisplaySpikeConfig): Promise<Outcome> {
  const canvas = document.createElement('canvas');
  canvas.width = config.width;
  canvas.height = config.height;
  // Keep the canvas connected: compositor behavior differs for detached canvases.
  canvas.style.cssText = 'width:1px;height:1px;position:fixed;left:0;top:0;opacity:0;pointer-events:none';
  document.body.append(canvas);
  const worker = new Worker(url, { type: 'module' });
  try {
    const offscreen = canvas.transferControlToOffscreen();
    const id = ++nextId;
    const result = new Promise<Outcome>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${config.variant} timed out`)), 180_000);
      worker.onmessage = (event: MessageEvent<{ id: number; result?: Outcome; error?: string }>) => {
        if (event.data.id !== id) return;
        clearTimeout(timer);
        if (event.data.error) reject(new Error(event.data.error));
        else if (event.data.result) resolve(event.data.result);
        else reject(new Error('display worker returned no result'));
      };
      worker.onerror = (event) => {
        clearTimeout(timer);
        reject(new Error(event.message));
      };
    });
    worker.postMessage({ id, config, canvas: offscreen }, [offscreen]);
    return await result;
  } finally {
    worker.terminate();
    canvas.remove();
  }
}

export async function runDisplayBrowser(options: DisplayBrowserRun): Promise<Record<string, Outcome[]>> {
  if (!window.isSecureContext) throw new Error('display spike requires a secure browser context');
  if (typeof OffscreenCanvas === 'undefined') throw new Error('OffscreenCanvas is unavailable');
  const results: Record<string, Outcome[]> = {};
  for (const config of options.configs) {
    const outcomes: Outcome[] = [];
    // A separate untimed warm-up catches initialization/size-specific failures.
    if (options.warmup !== false) {
      await runTransferred(options.url, { ...config, frames: 1 });
    }
    for (let run = 0; run < 5; run++) outcomes.push(await runTransferred(options.url, config));
    results[config.variant] = outcomes;
    await fetch('/log', {
      method: 'POST',
      body: `${config.variant}: ${outcomes.length} verified repetitions`,
    });
  }
  return results;
}

export const displayConfigs = (width: number, height: number, frames = 32): DisplaySpikeConfig[] =>
  DISPLAY_VARIANTS.map((variant: DisplayVariant) => ({
    variant,
    width,
    height,
    frames,
    damageRows: 4,
  }));

/** Exposed for browser verification without changing the shared suite registry. */
export async function measureDisplayDirect(
  config: DisplaySpikeConfig,
  factory: typeof import('./backends.ts').createDisplayBackend,
) {
  const canvas = new OffscreenCanvas(config.width, config.height);
  return measureDisplayCase(config, factory, canvas);
}
