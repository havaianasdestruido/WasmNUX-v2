import type { Outcome } from '../../../benchmarks/src/types.ts';
import { checkedDamage, fillFrame, updateRows, type RowDamage } from './damage.ts';

export type DisplayFrame = Uint8Array<ArrayBuffer>;

export type DisplayVariant =
  'webgpu-full' | 'webgpu-damage' | 'webgl2-full' | 'canvas2d-full' | 'canvas2d-damage' | 'software-damage';

export interface DisplaySpikeConfig {
  variant: DisplayVariant;
  width: number;
  height: number;
  frames: number;
  damageRows: number;
}

export interface DisplayBackend {
  meta?: Record<string, string | number | boolean>;
  present(frame: DisplayFrame, damage: RowDamage | null): Promise<{ bytes: number; rows?: number }>;
  verify(frame: DisplayFrame): Promise<void>;
  close?(): void | Promise<void>;
}

export type DisplayBackendFactory = (
  config: DisplaySpikeConfig,
  initialFrame: DisplayFrame,
  canvas?: OffscreenCanvas,
) => Promise<DisplayBackend>;

export const DISPLAY_VARIANTS: DisplayVariant[] = [
  'webgpu-full',
  'webgpu-damage',
  'webgl2-full',
  'canvas2d-full',
  'canvas2d-damage',
  'software-damage',
];

export function validateDisplayConfig(config: DisplaySpikeConfig): void {
  if (
    !DISPLAY_VARIANTS.includes(config.variant) ||
    !Number.isSafeInteger(config.width) ||
    !Number.isSafeInteger(config.height) ||
    config.width < 64 ||
    config.width % 64 !== 0 ||
    config.height < 1 ||
    config.width * config.height * 4 > 64 * 1024 * 1024 ||
    !Number.isSafeInteger(config.frames) ||
    config.frames < 1 ||
    config.frames > 64 ||
    !Number.isSafeInteger(config.damageRows) ||
    config.damageRows < 1 ||
    config.damageRows > config.height
  ) {
    throw new RangeError('invalid display spike configuration');
  }
}

function percentile95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

/** Time row updates and presentation; adapter/shader setup and verification are untimed. */
export async function measureDisplayCase(
  config: DisplaySpikeConfig,
  factory: DisplayBackendFactory,
  canvas?: OffscreenCanvas,
): Promise<Outcome> {
  validateDisplayConfig(config);
  const frame = new Uint8Array(config.width * config.height * 4);
  fillFrame(frame, config.width, config.height);
  const backend = await factory(config, frame, canvas);
  try {
    const updateLatencies: number[] = [];
    const presentLatencies: number[] = [];
    let sourceBytes = 0;
    let sourceRows = 0;
    const started = performance.now();
    for (let sequence = 0; sequence < config.frames; sequence++) {
      const maxY = config.height - config.damageRows;
      const y = config.frames === 1 ? 0 : Math.round((sequence * maxY) / (config.frames - 1));
      const update: RowDamage = { y, rows: config.damageRows };
      checkedDamage(config.width, config.height, update);
      const updateStarted = performance.now();
      updateRows(frame, config.width, update, sequence);
      updateLatencies.push(performance.now() - updateStarted);

      const presentStarted = performance.now();
      const damage = config.variant.endsWith('-damage') ? update : null;
      const result = await backend.present(frame, damage);
      presentLatencies.push(performance.now() - presentStarted);
      sourceBytes += result.bytes;
      sourceRows += result.rows ?? (damage ? damage.rows : config.height);
    }
    const ms = performance.now() - started;
    await backend.verify(frame);
    return {
      ms,
      instructions: config.frames * config.width * config.height,
      stats: {
        frames: config.frames,
        sourceBytes,
        sourceRows,
        updateP95Ms: percentile95(updateLatencies),
        presentP95Ms: percentile95(presentLatencies),
      },
      meta: {
        variant: config.variant,
        width: config.width,
        height: config.height,
        frames: config.frames,
        damageRows: config.damageRows,
        sourceBytesPerFrame: sourceBytes / config.frames,
        sourceByteMeaning: 'CPU frame bytes uploaded, put, or copied; excludes GPU passes and scanout',
        verified: true,
        counterUnit: 'Outcome.instructions counts potential frame pixels, not retired guest instructions',
        damagePattern: 'evenly distributed row starts across the full frame',
        latencyP95: 'nearest-rank within each repetition',
        ...backend.meta,
      },
    };
  } finally {
    await backend.close?.();
  }
}
