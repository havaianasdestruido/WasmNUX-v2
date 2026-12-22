import { createDisplayBackend } from './backends.ts';
import { measureDisplayCase, type DisplaySpikeConfig } from './spike.ts';
import type { Outcome } from '../../../benchmarks/src/types.ts';

export interface DisplayRunRequest {
  id: number;
  config: DisplaySpikeConfig;
  canvas: OffscreenCanvas;
}

self.onmessage = async (event: MessageEvent<DisplayRunRequest>) => {
  const { id, config, canvas } = event.data;
  try {
    const result = await measureDisplayCase(config, createDisplayBackend, canvas);
    self.postMessage({ id, result } satisfies { id: number; result: Outcome });
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error),
    });
  }
};
