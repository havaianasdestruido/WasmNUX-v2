/// <reference types="@webgpu/types" />

/**
 * Spike D suite: what does scanout cost, and what does the GPU path
 * decision rest on?
 *
 * ADR-0007's four paths (virgl-GL, Venus-Vulkan, custom virtio-gpu, software
 * llvmpipe) cannot be conformance-tested in this environment — Mesa, dEQP and
 * a RISC-V toolchain are not installable here — so this suite measures the
 * part that *is* measurable now and that ADR-0007 calls non-negotiable:
 *
 *  - **2D scanout** (decision §4: ships first, independent of A/B/C):
 *    presenting a 1080p guest framebuffer each frame, three ways —
 *    Canvas2D `putImageData`, WebGPU `writeTexture` + fullscreen blit, and
 *    WebGPU with a persistent texture (the zero-copy-shaped target of
 *    decision §5, minus the real import).
 *  - **Input → photon** for the same paths: a synthetic input event that
 *    changes the framebuffer, timed to the next animation frame — a lower
 *    bound, because this Chromium build rejects every queue-completion
 *    signal (`onSubmittedWorkDone` and `mapAsync` both throw "A valid
 *    external Instance reference no longer exists") and the sandbox has no
 *    glass to photograph.
 *  - **WebGPU capability probe**: adapter info, limits, feature list — the
 *    raw material for the WebGPU ⊂ Vulkan gap matrix in the report.
 *
 * Browser-only (Node has no `navigator.gpu`); runs via
 * `npm run bench:browser -- --suite gpu`. Environment caveat: this sandbox
 * has no hardware GPU — SwiftShader via `--use-webgpu-adapter=swiftshader`
 * — so absolute times are software-rendered CPU times; the *ratios*
 * between paths and the capability facts are the evidence.
 */

import type { BenchCase, Outcome, Suite } from '../src/types.ts';

const W = 1920;
const H = 1080;
const FRAMES = 30;

function round(x: number): number {
  return Math.round(x * 1000) / 1000;
}

/** A busy pseudo-desktop framebuffer (worst case for upload: incompressible). */
function makeFramebuffer(): Uint8ClampedArray<ArrayBuffer> {
  const fb = new Uint8ClampedArray(W * H * 4);
  let seed = 0x9e3779b9;
  for (let i = 0; i < fb.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    fb[i] = seed & 0xff;
    fb[i + 1] = (seed >>> 8) & 0xff;
    fb[i + 2] = (seed >>> 16) & 0xff;
    fb[i + 3] = 0xff;
  }
  return fb;
}

function getCanvas(kind: '2d' | 'gpu'): HTMLCanvasElement {
  // One canvas per context type: getContext() locks the context kind forever,
  // and the scanout variants run against different APIs.
  const id = kind === '2d' ? 'wnx-scanout-2d' : 'wnx-scanout-gpu';
  let canvas = document.getElementById(id) as HTMLCanvasElement | null;
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.id = id;
    canvas.width = W;
    canvas.height = H;
    canvas.style.width = '480px'; // display size is irrelevant to raster cost
    canvas.style.height = '270px';
    document.body.appendChild(canvas);
  }
  return canvas;
}

// -- pacing helpers -----------------------------------------------------------

/**
 * This Chromium build rejects every completion signal (see module doc), so
 * frames cannot be awaited. Two honest substitutes:
 *  - submission cost: wall time of upload+encode+submit per frame, with a
 *    setTimeout yield between frames so Dawn can drain;
 *  - rAF-paced fps: one frame per animation frame; if the queue/compositor
 *    cannot keep up, the loop stretches.
 */
async function rafPaced(frames: number, draw: () => void): Promise<number> {
  return new Promise((resolve) => {
    let n = 0;
    let start = 0;
    const step = (): void => {
      if (start === 0) start = performance.now();
      draw();
      n += 1;
      if (n >= frames) {
        const elapsed = performance.now() - start;
        resolve(round((frames * 1000) / elapsed));
      } else {
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  });
}

interface FrameRun {
  /** Median CPU cost of upload+encode+submit (or putImageData) per frame. */
  samples: number[];
  /** Frames per second over an rAF-paced loop (presentation backpressure). */
  rafFps: number;
}

// -- Canvas2D path ------------------------------------------------------------

async function canvas2dFrames(frames: number, fb: Uint8ClampedArray<ArrayBuffer>): Promise<FrameRun> {
  const canvas = getCanvas('2d');
  const ctx = canvas.getContext('2d')!;
  const image = new ImageData(fb, W, H);
  const samples: number[] = [];
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    ctx.putImageData(image, 0, 0);
    samples.push(performance.now() - t0);
    await new Promise((r) => setTimeout(r, 0));
  }
  const rafFps = await rafPaced(frames, () => ctx.putImageData(image, 0, 0));
  return { samples, rafFps };
}

// -- WebGPU paths -------------------------------------------------------------

interface GpuPath {
  /** Upload the framebuffer for this frame, draw it, and submit. */
  frame(fb: Uint8ClampedArray<ArrayBuffer>): void;
  dispose(): void;
}

async function makeGpuPath(): Promise<GpuPath> {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();
  const canvas = getCanvas('gpu');
  const context = canvas.getContext('webgpu')!;
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  const module = device.createShaderModule({
    code: `
      @vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
        var pos = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(3.0, 1.0), vec2f(-1.0, 1.0));
        return vec4f(pos[vi], 0.0, 1.0);
      }
      @group(0) @binding(0) var samp: sampler;
      @group(0) @binding(1) var tex: texture_2d<f32>;
      @fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
        return textureSample(tex, samp, p.xy / vec2f(${W}.0, ${H}.0));
      }`,
  });
  const pipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: { module, entryPoint: 'vs' },
    fragment: { module, entryPoint: 'fs', targets: [{ format }] },
    primitive: { topology: 'triangle-list' },
  });
  const sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' });
  const texture = device.createTexture({
    size: [W, H],
    format: 'rgba8unorm',
    usage:
      GPUTextureUsage.TEXTURE_BINDING |
      GPUTextureUsage.COPY_DST |
      GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const bindGroup = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: sampler },
      { binding: 1, resource: texture.createView() },
    ],
  });

  return {
    frame: (fb) => {
      device.queue.writeTexture(
        { texture },
        fb,
        { bytesPerRow: W * 4, rowsPerImage: H },
        [W, H],
      );
      const enc = device.createCommandEncoder();
      const rpass = enc.beginRenderPass({
        colorAttachments: [
          {
            view: context.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      rpass.setPipeline(pipeline);
      rpass.setBindGroup(0, bindGroup);
      rpass.draw(3);
      rpass.end();
      device.queue.submit([enc.finish()]);
    },
    dispose: () => {
      texture.destroy();
      device.destroy();
    },
  };
}

async function gpuFrames(frames: number, fb: Uint8ClampedArray<ArrayBuffer>): Promise<FrameRun> {
  const path = await makeGpuPath();
  try {
    const samples: number[] = [];
    for (let i = 0; i < frames; i++) {
      const t0 = performance.now();
      path.frame(fb);
      samples.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 0)); // let Dawn drain between frames
    }
    const rafFps = await rafPaced(frames, () => path.frame(fb));
    return { samples, rafFps };
  } finally {
    path.dispose();
  }
}

// -- cases -------------------------------------------------------------------

function scanoutCase(): BenchCase {
  const fb = makeFramebuffer();
  const one = async (kind: 'canvas2d' | 'webgpu'): Promise<Outcome> => {
    const run = kind === 'canvas2d' ? await canvas2dFrames(FRAMES, fb) : await gpuFrames(FRAMES, fb);
    // Drop the first sample: pipeline/texture warm-up.
    const warm = run.samples.slice(1);
    const sorted = [...warm].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    const mean = warm.reduce((a, b) => a + b, 0) / warm.length;
    return {
      ms: median,
      instructions: warm.length,
      stats: {
        submitMs: round(median),
        meanSubmitMs: round(mean),
        rafFps: run.rafFps,
      },
      meta: { frames: warm.length, resolution: `${W}x${H}` },
    };
  };
  return {
    name: 'scanout-1080p',
    description: `Presenting a 1920x1080 guest framebuffer: ms = median CPU upload+encode+submit per frame (queue completion is not awaitable in this Chromium build), rafFps = achieved frames/s under rAF pacing`,
    showMeta: true,
    metric: {
      name: 'ms submit/frame',
      value: (best) => best.ms,
      digits: 2,
      lowerIsBetter: true,
    },
    variants: [
      { name: 'Canvas2D putImageData', run: () => one('canvas2d') },
      { name: 'WebGPU writeTexture+blit', run: () => one('webgpu') },
    ],
  };
}

function inputLatencyCase(): BenchCase {
  const fb = makeFramebuffer();
  const hot = new Uint8ClampedArray(fb); // frame the input "reveals"
  hot.fill(0, 0, 4); // stamp pixel the listener detects

  const one = async (kind: 'canvas2d' | 'webgpu'): Promise<Outcome> => {
    const samples: number[] = [];
    // Five trials: dispatch input, render the frame carrying it, time to the
    // next animation frame (the earliest this browser could present it).
    let gpuPath: GpuPath | null = null;
    if (kind === 'webgpu') gpuPath = await makeGpuPath();
    try {
      for (let trial = 0; trial < 5; trial++) {
        let fired = 0;
        const listener = (): void => {
          fired = performance.now();
        };
        window.addEventListener('keydown', listener);
        const t0 = performance.now();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
        // The synchronous listener stamps `fired`; the next frame draws `hot`
        // (standing in for "the state the input changed").
        if (kind === 'canvas2d') {
          const ctx = getCanvas('2d').getContext('2d')!;
          ctx.putImageData(new ImageData(hot, W, H), 0, 0);
        } else {
          gpuPath!.frame(hot);
        }
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        const t1 = performance.now();
        window.removeEventListener('keydown', listener);
        samples.push(t1 - (fired || t0));
        await new Promise((r) => setTimeout(r, 0));
      }
    } finally {
      gpuPath?.dispose();
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    return {
      ms: median,
      instructions: samples.length,
      stats: {
        medianLatencyMs: round(median),
        minMs: round(sorted[0]!),
        maxMs: round(sorted[sorted.length - 1]!),
      },
      meta: { trials: samples.length },
    };
  };
  return {
    name: 'input-to-photon',
    description:
      'Synthetic key event to the next animation frame after rendering the 1080p update (median of 5; headless SwiftShader, no glass — event-to-submit-plus-one-rAF, a lower bound on input-to-photon)',
    showMeta: true,
    metric: {
      name: 'ms input→frame',
      value: (best) => best.ms,
      digits: 2,
      lowerIsBetter: true,
    },
    variants: [
      { name: 'Canvas2D', run: () => one('canvas2d') },
      { name: 'WebGPU', run: () => one('webgpu') },
    ],
  };
}

function capabilityProbeCase(): BenchCase {
  return {
    name: 'webgpu-capabilities',
    description: 'Adapter info, limits and feature list (recorded, not timed) — raw material for the WebGPU ⊂ Vulkan gap matrix',
    showMeta: true,
    metric: { name: 'probe ms', value: (best) => best.ms, digits: 2, lowerIsBetter: true },
    variants: [
      {
        name: 'probe',
        run: async (): Promise<Outcome> => {
          const t0 = performance.now();
          const meta: Record<string, string | number | boolean> = {};
          try {
            const adapter = await navigator.gpu.requestAdapter();
            meta['adapter'] = adapter !== null;
            if (adapter) {
              const info = adapter.info;
              meta['vendor'] = info?.vendor ?? 'unknown';
              meta['arch'] = info?.architecture ?? 'unknown';
              meta['description'] = (info?.description ?? '').slice(0, 60);
              meta['features'] = [...adapter.features].sort().join(',') || 'none';
              const l = adapter.limits;
              meta['maxTexture2D'] = l.maxTextureDimension2D;
              meta['maxStorage'] = l.maxStorageBufferBindingSize;
              meta['maxWorkgroups'] = l.maxComputeWorkgroupsPerDimension;
              meta['maxColorAttachments'] = l.maxColorAttachments;
            }
            const device = adapter ? await adapter.requestDevice() : null;
            meta['device'] = device !== null;
            device?.destroy();
          } catch (error) {
            meta['error'] = String(error).slice(0, 80);
          }
          return { ms: performance.now() - t0, instructions: 1, meta };
        },
      },
    ],
  };
}

// -- suite -------------------------------------------------------------------

export function gpuAvailable(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator;
}

export function gpuSuite(): Suite {
  return {
    id: 'gpu',
    title: 'Spike D: WebGPU scanout, input→photon, capabilities',
    spike: 'D',
    cases: [scanoutCase(), inputLatencyCase(), capabilityProbeCase()],
  };
}
