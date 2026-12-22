/**
 * WebGPU glyph-atlas renderer (Spike F, ADR-0009): a persistent atlas
 * texture, per-cell instance buffers, and damage-region uploads — only
 * changed cells are re-uploaded. Renders to an OFFSCREEN texture: Spike D
 * proved present() destroys the device headless, so frame timing ends at
 * `queue.onSubmittedWorkDone()` (GPU work complete; presentation excluded,
 * same caveat as spike-d).
 */

import type { CellGrid } from './cells.js';
import type { GlyphAtlas } from './atlas.js';

const BG_STRIDE = 8; // floats: x,y,w,h,r,g,b,a
const FG_STRIDE = 12; // floats: x,y,w,h,u0,v0,u1,v1,r,g,b,a

const WGSL = /* wgsl */ `
struct U { size: vec2f };
@group(0) @binding(0) var<uniform> u: U;

struct VsInBg { @location(0) rect: vec4f, @location(1) color: vec4f };
struct VsOut { @builtin(position) pos: vec4f, @location(0) color: vec4f, @location(1) uv: vec2f };

fn ndc(rect: vec4f, corner: vec2f) -> vec2f {
  let px = rect.xy + corner * rect.zw;
  return vec2f(px.x / u.size.x * 2.0 - 1.0, 1.0 - px.y / u.size.y * 2.0);
}

@vertex fn vsBg(in: VsInBg, @builtin(vertex_index) vi: u32) -> VsOut {
  var corners = array<vec2f, 6>(vec2f(0,0), vec2f(1,0), vec2f(0,1), vec2f(0,1), vec2f(1,0), vec2f(1,1));
  let c = corners[vi];
  var out: VsOut;
  out.pos = vec4f(ndc(in.rect, c), 0.0, 1.0);
  out.color = in.color;
  out.uv = vec2f(0.0);
  return out;
}

struct VsInFg { @location(0) rect: vec4f, @location(1) uvrect: vec4f, @location(2) color: vec4f };
@vertex fn vsFg(in: VsInFg, @builtin(vertex_index) vi: u32) -> VsOut {
  var corners = array<vec2f, 6>(vec2f(0,0), vec2f(1,0), vec2f(0,1), vec2f(0,1), vec2f(1,0), vec2f(1,1));
  let c = corners[vi];
  var out: VsOut;
  out.pos = vec4f(ndc(in.rect, c), 0.0, 1.0);
  out.color = in.color;
  out.uv = mix(in.uvrect.xy, in.uvrect.zw, c);
  return out;
}

@fragment fn fsSolid(in: VsOut) -> @location(0) vec4f { return in.color; }

@group(0) @binding(1) var atlasTex: texture_2d<f32>;
@group(0) @binding(2) var atlasSmp: sampler;
@fragment fn fsGlyph(in: VsOut) -> @location(0) vec4f {
  let tex = textureSample(atlasTex, atlasSmp, in.uv);
  return in.color * tex; // white glyph bitmap × cell tint
}
`;

export interface WebGpuTerminalOptions {
  grid: CellGrid;
  atlas: GlyphAtlas;
  cellW: number;
  cellH: number;
  font: string;
}

export interface WebGpuTerminal {
  readonly kind: 'webgpu-atlas';
  /** Upload damage + draw; resolves when GPU work is done. */
  render(grid: CellGrid, damage: readonly number[]): Promise<void>;
  /** Re-rasterise `text` glyphs and re-upload the atlas. */
  ensureGlyphs(text: string): void;
  destroy(): void;
}

export async function createWebGpuTerminalRenderer(opts: WebGpuTerminalOptions): Promise<WebGpuTerminal> {
  if (typeof navigator === 'undefined' || !navigator.gpu) {
    throw new Error('WebGPU unavailable');
  }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');
  const device = await adapter.requestDevice();

  const { grid, atlas, cellW, cellH } = opts;
  const W = grid.cols * cellW;
  const H = grid.rows * cellH;

  const target = device.createTexture({
    size: [W, H],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });

  const uniformData = new Float32Array([W, H]);
  const uniform = device.createBuffer({
    size: 8,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(uniform, 0, uniformData);

  const bgBuf = device.createBuffer({
    size: grid.cells.length * BG_STRIDE * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const fgBuf = device.createBuffer({
    size: grid.cells.length * FG_STRIDE * 4,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });

  const module = device.createShaderModule({ code: WGSL });
  const bgPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module,
      entryPoint: 'vsBg',
      buffers: [
        {
          arrayStride: BG_STRIDE * 4,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x4' },
            { shaderLocation: 1, offset: 16, format: 'float32x4' },
          ],
        },
      ],
    },
    fragment: { module, entryPoint: 'fsSolid', targets: [{ format: 'rgba8unorm' }] },
    primitive: { topology: 'triangle-list' },
  });
  const fgPipeline = device.createRenderPipeline({
    layout: 'auto',
    vertex: {
      module,
      entryPoint: 'vsFg',
      buffers: [
        {
          arrayStride: FG_STRIDE * 4,
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x4' },
            { shaderLocation: 1, offset: 16, format: 'float32x4' },
            { shaderLocation: 2, offset: 32, format: 'float32x4' },
          ],
        },
      ],
    },
    fragment: {
      module,
      entryPoint: 'fsGlyph',
      targets: [
        {
          format: 'rgba8unorm',
          blend: {
            color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      ],
    },
    primitive: { topology: 'triangle-list' },
  });

  const atlasTex = device.createTexture({
    size: [atlas.sizePx, atlas.sizePx],
    format: 'rgba8unorm',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  const atlasSampler = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });

  const bindGroupBg = device.createBindGroup({
    layout: bgPipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: uniform } }],
  });
  const bindGroupFg = device.createBindGroup({
    layout: fgPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: uniform } },
      { binding: 1, resource: atlasTex.createView() },
      { binding: 2, resource: atlasSampler },
    ],
  });

  const bgData = new Float32Array(BG_STRIDE);
  const fgData = new Float32Array(FG_STRIDE);

  function uploadCell(i: number): void {
    const cell = grid.cells[i]!;
    const x = (i % grid.cols) * cellW;
    const y = Math.floor(i / grid.cols) * cellH;
    const wide = cell.cp.length > 1;
    const inverse = (cell.attrs & 4) !== 0;
    const bg = inverse ? cell.fg : cell.bg;
    const fg = inverse ? cell.bg : cell.fg;

    bgData[0] = x;
    bgData[1] = y;
    bgData[2] = cellW * (wide ? 2 : 1);
    bgData[3] = cellH;
    bgData[4] = ((bg >>> 24) & 0xff) / 255;
    bgData[5] = ((bg >>> 16) & 0xff) / 255;
    bgData[6] = ((bg >>> 8) & 0xff) / 255;
    bgData[7] = (bg & 0xff) / 255;
    device.queue.writeBuffer(bgBuf, i * BG_STRIDE * 4, bgData);

    const slot = cell.cp ? atlas.slot(cell.cp.codePointAt(0)!) : undefined;
    const hasGlyph = Boolean(slot) && cell.cp !== ' ' && cell.cp !== '';
    fgData[0] = x;
    fgData[1] = y;
    fgData[2] = cellW * (wide ? 2 : 1);
    fgData[3] = cellH;
    if (slot) {
      fgData[4] = slot.u0;
      fgData[5] = slot.v0;
      fgData[6] = slot.u1;
      fgData[7] = slot.v1;
    } else {
      fgData[4] = 0;
      fgData[5] = 0;
      fgData[6] = 0;
      fgData[7] = 0;
    }
    fgData[8] = ((fg >>> 24) & 0xff) / 255;
    fgData[9] = ((fg >>> 16) & 0xff) / 255;
    fgData[10] = ((fg >>> 8) & 0xff) / 255;
    fgData[11] = hasGlyph ? (fg & 0xff) / 255 : 0;
    device.queue.writeBuffer(fgBuf, i * FG_STRIDE * 4, fgData);
  }

  function uploadAtlas(): void {
    device.queue.copyExternalImageToTexture({ source: atlas.bitmap() }, { texture: atlasTex }, [
      atlas.sizePx,
      atlas.sizePx,
    ]);
  }

  uploadAtlas();

  let destroyed = false;
  return {
    kind: 'webgpu-atlas',
    async render(g: CellGrid, damage: readonly number[]): Promise<void> {
      if (destroyed) throw new Error('renderer destroyed');
      if (damage.length === g.cells.length) {
        // full frame: one bulk upload per buffer
        const bgAll = new Float32Array(g.cells.length * BG_STRIDE);
        const fgAll = new Float32Array(g.cells.length * FG_STRIDE);
        for (let i = 0; i < g.cells.length; i++) {
          const cell = g.cells[i]!;
          const x = (i % g.cols) * cellW;
          const y = Math.floor(i / g.cols) * cellH;
          const wide = cell.cp.length > 1;
          const inverse = (cell.attrs & 4) !== 0;
          const bg = inverse ? cell.fg : cell.bg;
          const fg = inverse ? cell.bg : cell.fg;
          const o = i * BG_STRIDE;
          bgAll[o] = x;
          bgAll[o + 1] = y;
          bgAll[o + 2] = cellW * (wide ? 2 : 1);
          bgAll[o + 3] = cellH;
          bgAll[o + 4] = ((bg >>> 24) & 0xff) / 255;
          bgAll[o + 5] = ((bg >>> 16) & 0xff) / 255;
          bgAll[o + 6] = ((bg >>> 8) & 0xff) / 255;
          bgAll[o + 7] = (bg & 0xff) / 255;
          const p = i * FG_STRIDE;
          fgAll[p] = x;
          fgAll[p + 1] = y;
          fgAll[p + 2] = cellW * (wide ? 2 : 1);
          fgAll[p + 3] = cellH;
          const slot = cell.cp ? atlas.slot(cell.cp.codePointAt(0)!) : undefined;
          if (slot) {
            fgAll[p + 4] = slot.u0;
            fgAll[p + 5] = slot.v0;
            fgAll[p + 6] = slot.u1;
            fgAll[p + 7] = slot.v1;
          }
          const hasGlyph = Boolean(slot) && cell.cp !== ' ' && cell.cp !== '';
          fgAll[p + 8] = ((fg >>> 24) & 0xff) / 255;
          fgAll[p + 9] = ((fg >>> 16) & 0xff) / 255;
          fgAll[p + 10] = ((fg >>> 8) & 0xff) / 255;
          fgAll[p + 11] = hasGlyph ? (fg & 0xff) / 255 : 0;
        }
        device.queue.writeBuffer(bgBuf, 0, bgAll);
        device.queue.writeBuffer(fgBuf, 0, fgAll);
      } else {
        for (const i of damage) uploadCell(i);
      }

      const enc = device.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [
          {
            view: target.createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      pass.setPipeline(bgPipeline);
      pass.setBindGroup(0, bindGroupBg);
      pass.setVertexBuffer(0, bgBuf);
      pass.draw(6, g.cells.length);
      pass.setPipeline(fgPipeline);
      pass.setBindGroup(0, bindGroupFg);
      pass.setVertexBuffer(0, fgBuf);
      pass.draw(6, g.cells.length);
      pass.end();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
    },
    ensureGlyphs(text: string): void {
      atlas.ensure(text);
      uploadAtlas();
    },
    destroy(): void {
      destroyed = true;
      target.destroy();
      bgBuf.destroy();
      fgBuf.destroy();
      uniform.destroy();
      atlasTex.destroy();
      device.destroy();
    },
  };
}
