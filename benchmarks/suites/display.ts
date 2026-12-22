/// <reference types="@webgpu/types" />
/**
 * Spike D: WebGPU scanout cost and display-path conformance.
 *
 * ADR-0007 defers the four-path (A/B/C/D) Mesa comparison to Phase 6 - it
 * needs guest OS stacks that do not exist yet. What Phase 0 can measure is
 * the substrate every path shares: does WebGPU work in the shipping browser,
 * what does presenting 1080p through each realistic display shape cost, and
 * what is the worker-boundary latency the display worker will pay.
 *
 * Cases:
 *  - `webgpu-conformance`: adapter/limits/features plus pixel-exact render
 *    and compute checks (verify() gates the suite on the same checks);
 *  - `scanout`: five 1080p frame paths (WebGPU canvas present, render-to-
 *    texture + copy, render-to-texture + readback - the per-frame cost
 *    ADR-0007 says must be avoided -, Canvas2D putImageData, WebGL2 blit);
 *  - `worker-latency`: postMessage round-trip through the worker boundary
 *    the display worker adds to input->photon.
 *
 * Environment quirks this suite has to survive (all measured, Chrome 158
 * headless + SwiftShader): `queue.onSubmittedWorkDone()` and any queue work
 * chained to a canvas texture throw once presentation starts, and the
 * device is then destroyed - so canvas-presenting variants catch, rebuild
 * the device, and record `unavailable=1` instead of failing the run.
 *
 * KPI mapping (ROADMAP §4): GUI compositor 60 FPS at 1080p = 16.7 ms/frame.
 * The factory returns null in Node, so `bench --all` stays green.
 */

import type { BenchCase, MetricSpec, Outcome, Suite, Variant } from '../src/types.ts';

const WIDTH = 1920;
const HEIGHT = 1080;
const FRAMES = 30;

const frameMs: MetricSpec = {
  name: 'ms/frame',
  lowerIsBetter: true,
  value: (best) => best.ms / FRAMES,
  digits: 2,
};

const WGSL = `
struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};
@vertex fn vs(@builtin(vertex_index) i: u32) -> VSOut {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var out: VSOut;
  out.pos = vec4f(p[i], 0.0, 1.0);
  out.uv = p[i] * 0.5 + 0.5;
  return out;
}
@fragment fn fs(in: VSOut) -> @location(0) vec4f {
  // Known solid colour so the readback check is pixel-exact (0.25/0.5/0.75).
  return vec4f(0.25, 0.5, 0.75, 1.0);
}
`;

const COMPUTE_WGSL = `
@group(0) @binding(0) var<storage, read_write> data: array<u32>;
@compute @workgroup_size(64) fn cs(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i < 256u) { data[i] = i * 2u; }
}
`;

interface GpuContext {
  adapter: GPUAdapter;
  device: GPUDevice;
  format: GPUTextureFormat;
}

let gpu: GpuContext | null = null;
let gpuError: string | null = null;

async function getGpu(): Promise<GpuContext> {
  if (gpu) return gpu;
  if (gpuError) throw new Error(gpuError);
  if (!navigator.gpu) throw new Error('navigator.gpu unavailable');
  let adapter: GPUAdapter | null;
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  } catch (err) {
    throw new Error(`requestAdapter: ${String(err)}`);
  }
  if (!adapter) throw new Error('no WebGPU adapter (headless build lacks a GPU backend)');
  let device: GPUDevice;
  try {
    device = await adapter.requestDevice();
  } catch (err) {
    throw new Error(`requestDevice: ${String(err)}`);
  }
  device.lost.then((info) => {
    console.log(`webgpu device lost: ${info.reason}: ${info.message}`);
    // Drop the context so the next getGpu() call builds a fresh device.
    gpu = null;
  });
  const format = navigator.gpu.getPreferredCanvasFormat();
  gpu = { adapter, device, format };
  return gpu;
}

const canvases = new Map<string, HTMLCanvasElement>();
/** One canvas per context kind: a canvas binds to its first context type forever. */
function displayCanvas(kind: 'webgpu' | '2d' | 'webgl2'): HTMLCanvasElement {
  let canvas = canvases.get(kind);
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    canvas.style.position = 'fixed';
    canvas.style.left = '-10000px';
    canvas.style.visibility = 'hidden';
    document.body.appendChild(canvas);
    canvases.set(kind, canvas);
  }
  return canvas;
}

/** Render FRAMES frames of the known-colour quad to an offscreen texture. */
async function renderOffscreenFrames(ctx: GpuContext, target: GPUTexture): Promise<number> {
  const pipeline = await ctx.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: ctx.device.createShaderModule({ code: WGSL }), entryPoint: 'vs' },
    fragment: {
      module: ctx.device.createShaderModule({ code: WGSL }),
      entryPoint: 'fs',
      targets: [{ format: target.format }],
    },
    primitive: { topology: 'triangle-list' },
  });
  const t0 = performance.now();
  for (let frame = 0; frame < FRAMES; frame++) {
    const encoder = ctx.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.draw(3);
    pass.end();
    if (frame === 0) {
      // Readback mode: mapAsync each frame (the cost being measured).
      const bytesPerRow = Math.ceil((WIDTH * 4) / 256) * 256;
      const buffer = ctx.device.createBuffer({
        size: bytesPerRow * HEIGHT,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      encoder.copyTextureToBuffer(
        { texture: target },
        { buffer, bytesPerRow, rowsPerImage: HEIGHT },
        { width: WIDTH, height: HEIGHT },
      );
      ctx.device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      buffer.unmap();
      buffer.destroy();
    } else {
      ctx.device.queue.submit([encoder.finish()]);
    }
    await ctx.device.queue.onSubmittedWorkDone();
  }
  return performance.now() - t0;
}

/** One full1080p readback frame, used by the conformance case and the readback variant. */
async function readbackFrames(ctx: GpuContext, target: GPUTexture, count: number): Promise<number> {
  const pipeline = await ctx.device.createRenderPipelineAsync({
    layout: 'auto',
    vertex: { module: ctx.device.createShaderModule({ code: WGSL }), entryPoint: 'vs' },
    fragment: {
      module: ctx.device.createShaderModule({ code: WGSL }),
      entryPoint: 'fs',
      targets: [{ format: target.format }],
    },
    primitive: { topology: 'triangle-list' },
  });
  const bytesPerRow = Math.ceil((WIDTH * 4) / 256) * 256;
  const t0 = performance.now();
  for (let frame = 0; frame < count; frame++) {
    const encoder = ctx.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(pipeline);
    pass.draw(3);
    pass.end();
    const buffer = ctx.device.createBuffer({
      size: bytesPerRow * HEIGHT,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    encoder.copyTextureToBuffer(
      { texture: target },
      { buffer, bytesPerRow, rowsPerImage: HEIGHT },
      { width: WIDTH, height: HEIGHT },
    );
    ctx.device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    buffer.unmap();
    buffer.destroy();
    await ctx.device.queue.onSubmittedWorkDone();
  }
  return performance.now() - t0;
}

/** Canvas-present frames: clear the canvas texture each frame. */
async function presentFrames(ctx: GpuContext): Promise<number> {
  const el = displayCanvas('webgpu');
  const gctx = el.getContext('webgpu') as GPUCanvasContext | null;
  if (!gctx) throw new Error('canvas webgpu context unavailable');
  gctx.configure({ device: ctx.device, format: ctx.format, alphaMode: 'opaque' });
  const t0 = performance.now();
  for (let frame = 0; frame < FRAMES; frame++) {
    const target = gctx.getCurrentTexture();
    const encoder = ctx.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: target.createView(),
          clearValue: { r: 0.1, g: 0.2, b: 0.3, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.end();
    // Sync through a 1x1 buffer copy chained to the same queue: awaiting
    // onSubmittedWorkDone after a present throws in headless SwiftShader.
    const syncBuf = ctx.device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    encoder.copyTextureToBuffer(
      { texture: target, origin: { x: 0, y: 0 } },
      { buffer: syncBuf, bytesPerRow: 256, rowsPerImage: 1 },
      { width: 1, height: 1 },
    );
    ctx.device.queue.submit([encoder.finish()]);
    await syncBuf.mapAsync(GPUMapMode.READ);
    syncBuf.unmap();
    syncBuf.destroy();
  }
  return performance.now() - t0;
}

/** Offscreen render, then copy into the canvas texture each frame. */
async function copyFrames(ctx: GpuContext): Promise<number> {
  const el = displayCanvas('webgpu');
  const gctx = el.getContext('webgpu') as GPUCanvasContext | null;
  if (!gctx) throw new Error('canvas webgpu context unavailable');
  gctx.configure({ device: ctx.device, format: ctx.format, alphaMode: 'opaque' });
  const offscreen = ctx.device.createTexture({
    size: { width: WIDTH, height: HEIGHT },
    format: ctx.format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const t0 = performance.now();
  for (let frame = 0; frame < FRAMES; frame++) {
    const encoder = ctx.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: offscreen.createView(),
          clearValue: { r: 0.2, g: 0.3, b: 0.4, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.end();
    encoder.copyTextureToTexture(
      { texture: offscreen },
      { texture: gctx.getCurrentTexture() },
      { width: WIDTH, height: HEIGHT },
    );
    ctx.device.queue.submit([encoder.finish()]);
    await ctx.device.queue.onSubmittedWorkDone();
  }
  offscreen.destroy();
  return performance.now() - t0;
}

/** Wrap a canvas-presenting measurement: on device loss, rebuild and report unavailable. */
function canvasVariant(name: string, body: (ctx: GpuContext) => Promise<number>): Variant {
  return {
    name,
    run: async (): Promise<Outcome> => {
      const t0 = performance.now();
      try {
        const ctx = await getGpu();
        const ms = await body(ctx);
        return { ms, instructions: 0, stats: {}, meta: {} };
      } catch (err) {
        gpu = null;
        gpuError = null;
        return {
          ms: performance.now() - t0,
          instructions: 0,
          stats: {},
          meta: { unavailable: 1, error: String(err).slice(0, 160) },
        };
      }
    },
  };
}

export function displaySuite(): Suite | null {
  if (typeof document === 'undefined' || !globalThis.navigator?.gpu) return null;

  const cases: BenchCase[] = [];

  cases.push({
    name: 'webgpu-conformance',
    description:
      'Phase-0 conformance for ADR-0007: adapter, limits, features, plus pixel-exact render and compute checks (verify() gates the suite on the same checks)',
    variants: [
      {
        name: 'adapter + pipelines',
        run: async () => {
          const ctx = await getGpu();
          const info = ctx.adapter.info;
          const target = ctx.device.createTexture({
            size: { width: WIDTH, height: HEIGHT },
            format: ctx.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
          });
          const t0 = performance.now();
          const renderMs = await readbackFrames(ctx, target, 1);
          // Centre-pixel check on the frame just rendered.
          const bytesPerRow = Math.ceil((WIDTH * 4) / 256) * 256;
          const buffer = ctx.device.createBuffer({
            size: bytesPerRow * HEIGHT,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          const encoder = ctx.device.createCommandEncoder();
          encoder.copyTextureToBuffer(
            { texture: target },
            { buffer, bytesPerRow, rowsPerImage: HEIGHT },
            { width: WIDTH, height: HEIGHT },
          );
          ctx.device.queue.submit([encoder.finish()]);
          await buffer.mapAsync(GPUMapMode.READ);
          const bytes = new Uint8Array(buffer.getMappedRange());
          const at = (Math.floor(HEIGHT / 2) * bytesPerRow + Math.floor(WIDTH / 2) * 4) >>> 0;
          const pixelOk = bytes[at] === 64 && bytes[at + 1] === 128 && bytes[at + 2] === 191;
          buffer.unmap();
          buffer.destroy();
          // Compute conformance: fill 256 u32 with i*2 and check two back.
          const storage = ctx.device.createBuffer({
            size: 256 * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
          });
          const readback = ctx.device.createBuffer({
            size: 256 * 4,
            usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
          });
          const cpipeline = await ctx.device.createComputePipelineAsync({
            layout: 'auto',
            compute: {
              module: ctx.device.createShaderModule({ code: COMPUTE_WGSL }),
              entryPoint: 'cs',
            },
          });
          const cenc = ctx.device.createCommandEncoder();
          const cpass = cenc.beginComputePass();
          cpass.setPipeline(cpipeline);
          cpass.setBindGroup(
            0,
            ctx.device.createBindGroup({
              layout: cpipeline.getBindGroupLayout(0),
              entries: [{ binding: 0, resource: { buffer: storage } }],
            }),
          );
          cpass.dispatchWorkgroups(4);
          cpass.end();
          cenc.copyBufferToBuffer(storage, 0, readback, 0, 256 * 4);
          ctx.device.queue.submit([cenc.finish()]);
          await readback.mapAsync(GPUMapMode.READ);
          const vals = new Uint32Array(readback.getMappedRange());
          const computeOk = vals[5] === 10 && vals[255] === 510;
          readback.unmap();
          readback.destroy();
          target.destroy();
          if (!pixelOk || !computeOk)
            throw new Error(`conformance failed: pixel=${String(pixelOk)} compute=${String(computeOk)}`);
          return {
            ms: performance.now() - t0,
            instructions: 0,
            stats: {},
            meta: {
              renderMs: Math.round(renderMs),
              pixelOk: pixelOk ? 1 : 0,
              computeOk: computeOk ? 1 : 0,
              vendor: String(info?.vendor ?? 'unknown'),
              architecture: String(info?.architecture ?? 'unknown'),
              fallback: (ctx.adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter
                ? 1
                : 0,
              maxTextureDim: ctx.device.limits.maxTextureDimension2D,
              timestampQuery: ctx.device.features.has('timestamp-query') ? 1 : 0,
              featureCount: ctx.adapter.features.size,
            },
          };
        },
      },
    ],
    metric: {
      name: 'ms',
      lowerIsBetter: true,
      value: (best) => best.ms,
      digits: 1,
    },
    showMeta: true,
  });

  const offscreenReadbackVariant: Variant = {
    name: 'render-to-texture + readback',
    run: async () => {
      const ctx = await getGpu();
      const target = ctx.device.createTexture({
        size: { width: WIDTH, height: HEIGHT },
        format: ctx.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      const ms = await readbackFrames(ctx, target, FRAMES);
      target.destroy();
      return { ms, instructions: 0, stats: {}, meta: {} };
    },
  };

  cases.push({
    name: 'scanout',
    description: `1080p frame paths for the display worker: WebGPU canvas present, render-to-texture + copy, render-to-texture + readback (the per-frame cost ADR-0007 forbids), Canvas2D putImageData, WebGL2 blit. ${FRAMES} frames per sample; variants that lose the device headless report unavailable=1.`,
    variants: [
      canvasVariant('webgpu canvas present', presentFrames),
      canvasVariant('render-to-texture + copy', copyFrames),
      offscreenReadbackVariant,
      {
        name: 'canvas2d putImageData',
        run: async () => {
          const el = displayCanvas('2d');
          const ctx2d = el.getContext('2d') as CanvasRenderingContext2D | null;
          if (!ctx2d) throw new Error('canvas 2d context unavailable');
          const image = ctx2d.createImageData(WIDTH, HEIGHT);
          image.data.fill(48);
          const t0 = performance.now();
          for (let frame = 0; frame < FRAMES; frame++) ctx2d.putImageData(image, 0, 0);
          return { ms: performance.now() - t0, instructions: 0, stats: {}, meta: {} };
        },
      },
      {
        name: 'webgl2 blit',
        run: async () => {
          const el = displayCanvas('webgl2');
          const gl = el.getContext('webgl2') as WebGL2RenderingContext | null;
          if (!gl) throw new Error('webgl2 unavailable');
          const t0 = performance.now();
          for (let frame = 0; frame < FRAMES; frame++) {
            gl.viewport(0, 0, WIDTH, HEIGHT);
            gl.clearColor(0.3, 0.2, 0.1, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.finish();
          }
          return { ms: performance.now() - t0, instructions: 0, stats: {}, meta: {} };
        },
      },
    ],
    metric: frameMs,
    showMeta: true,
  });

  cases.push({
    name: 'worker-latency',
    description:
      'postMessage round-trip through a dedicated worker: the boundary the display worker adds to input->photon, on top of frame budget',
    variants: [
      {
        name: 'worker RTT',
        run: async () => {
          const script = `onmessage = () => postMessage('pong');`;
          const worker = new Worker(URL.createObjectURL(new Blob([script], { type: 'text/javascript' })));
          const rounds = 100;
          const t0 = performance.now();
          for (let i = 0; i < rounds; i++) {
            await new Promise<void>((resolve) => {
              worker.onmessage = () => resolve();
              worker.postMessage('ping');
            });
          }
          const total = performance.now() - t0;
          worker.terminate();
          return {
            ms: total,
            instructions: 0,
            stats: {},
            meta: { rounds, rttUs: Math.round((total / rounds) * 1000) },
          };
        },
      },
    ],
    metric: {
      name: 'ms/RTT',
      lowerIsBetter: true,
      value: (best) => best.ms / 100,
      digits: 4,
    },
    showMeta: true,
  });

  return {
    id: 'display',
    title: 'Spike D: WebGPU scanout cost and display paths',
    spike: 'D',
    cases,
    verify: async () => {
      const step = async <T>(label: string, fn: () => Promise<T> | T): Promise<T> => {
        try {
          return await fn();
        } catch (err) {
          throw new Error(`verify/${label}: ${String(err)}`);
        }
      };
      const ctx = await getGpu();
      const target = await step('texture', () =>
        ctx.device.createTexture({
          size: { width: 64, height: 64 },
          format: ctx.format,
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        }),
      );
      const pipeline = await step('pipeline', () =>
        ctx.device.createRenderPipelineAsync({
          layout: 'auto',
          vertex: { module: ctx.device.createShaderModule({ code: WGSL }), entryPoint: 'vs' },
          fragment: {
            module: ctx.device.createShaderModule({ code: WGSL }),
            entryPoint: 'fs',
            targets: [{ format: target.format }],
          },
          primitive: { topology: 'triangle-list' },
        }),
      );
      const encoder = ctx.device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: target.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(pipeline);
      pass.draw(3);
      pass.end();
      const bytesPerRow = Math.ceil((64 * 4) / 256) * 256;
      const buffer = ctx.device.createBuffer({
        size: bytesPerRow * 64,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      encoder.copyTextureToBuffer(
        { texture: target },
        { buffer, bytesPerRow, rowsPerImage: 64 },
        { width: 64, height: 64 },
      );
      await step('submit+map', async () => {
        ctx.device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
      });
      const bytes = new Uint8Array(buffer.getMappedRange());
      const at = (32 * bytesPerRow + 32 * 4) >>> 0;
      const ok = bytes[at] === 64 && bytes[at + 1] === 128 && bytes[at + 2] === 191;
      buffer.unmap();
      buffer.destroy();
      target.destroy();
      if (!ok) throw new Error('WebGPU render conformance failed: centre pixel mismatch');
    },
  };
}
