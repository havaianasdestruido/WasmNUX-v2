import { SoftwareDamagePresenter, type RowDamage } from './damage.ts';
import type { DisplayBackend, DisplayFrame, DisplaySpikeConfig } from './spike.ts';

const SHADER = `
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
};
@vertex fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  var positions = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var uvs = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
  var out: VertexOut;
  out.position = vec4f(positions[index], 0.0, 1.0);
  out.uv = uvs[index];
  return out;
}
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var nearest: sampler;
@fragment fn fs(in: VertexOut) -> @location(0) vec4f {
  return textureSample(image, nearest, in.uv);
}
`;

function requiredCanvas(canvas: OffscreenCanvas | undefined): OffscreenCanvas {
  if (!canvas) throw new Error('a transferred OffscreenCanvas is required');
  return canvas;
}

class WebGPUBackend implements DisplayBackend {
  readonly meta: Record<string, string | number | boolean>;
  private lost: string | undefined;
  private lastDamage: RowDamage | null = null;
  private constructor(
    private readonly config: DisplaySpikeConfig,
    private readonly device: GPUDevice,
    private readonly context: GPUCanvasContext,
    private readonly source: GPUTexture,
    private readonly target: GPUTexture,
    private readonly targetPipeline: GPURenderPipeline,
    private readonly presentPipeline: GPURenderPipeline,
    private readonly sourceBind: GPUBindGroup,
    private readonly targetBind: GPUBindGroup,
    private readonly canvasFormat: GPUTextureFormat,
    meta: Record<string, string | number | boolean>,
  ) {
    this.meta = {
      backend: 'webgpu',
      completion: 'GPUQueue.onSubmittedWorkDone; final verification replay/read-back is untimed',
      verification: 'untimed final-frame replay with same-encoder presented RGB and target RGBA read-back',
      ...meta,
    };
    void device.lost.then((info) => {
      this.lost = `${info.reason}: ${info.message}`;
    });
  }

  static async create(
    config: DisplaySpikeConfig,
    initial: DisplayFrame,
    canvas: OffscreenCanvas | undefined,
  ): Promise<WebGPUBackend> {
    if (!navigator.gpu) throw new Error('navigator.gpu is unavailable');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'low-power' });
    if (!adapter) throw new Error('no WebGPU adapter');
    const device = await adapter.requestDevice();
    const context = requiredCanvas(canvas).getContext('webgpu');
    if (!context) throw new Error('OffscreenCanvas WebGPU context is unavailable');
    const format = navigator.gpu.getPreferredCanvasFormat();
    if (format !== 'rgba8unorm' && format !== 'bgra8unorm') {
      throw new Error(`no byte-exact verification path for canvas format ${format}`);
    }
    context.configure({
      device,
      format,
      alphaMode: 'opaque',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const module = device.createShaderModule({ code: SHADER });
    const compilation = await module.getCompilationInfo();
    const errors = compilation.messages.filter((message) => message.type === 'error');
    if (errors.length) throw new Error(errors.map((message) => message.message).join('\n'));
    const bindLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bindLayout] });
    const pipeline = (outputFormat: GPUTextureFormat): GPURenderPipeline =>
      device.createRenderPipeline({
        layout: pipelineLayout,
        vertex: { module, entryPoint: 'vs' },
        fragment: { module, entryPoint: 'fs', targets: [{ format: outputFormat }] },
        primitive: { topology: 'triangle-list' },
      });
    const targetPipeline = pipeline('rgba8unorm');
    const presentPipeline = pipeline(format);
    const usage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
    const source = device.createTexture({
      size: [config.width, config.height],
      format: 'rgba8unorm',
      usage,
    });
    const target = device.createTexture({
      size: [config.width, config.height],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    const sampler = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' });
    const bind = (texture: GPUTexture): GPUBindGroup =>
      device.createBindGroup({
        layout: bindLayout,
        entries: [
          { binding: 0, resource: texture.createView() },
          { binding: 1, resource: sampler },
        ],
      });
    const info = adapter.info;
    const backend = new WebGPUBackend(
      config,
      device,
      context,
      source,
      target,
      targetPipeline,
      presentPipeline,
      bind(source),
      bind(target),
      format,
      {
        adapterVendor: info.vendor || 'unknown',
        adapterArchitecture: info.architecture || 'unknown',
        adapterDevice: info.device || 'unknown',
        adapterDescription: info.description || 'unknown',
        adapterFeatures: adapter.features.size,
        maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
        canvasFormat: format,
      },
    );
    await backend.present(initial, null); // pipeline/texture warm-up is outside timing
    return backend;
  }

  async present(frame: DisplayFrame, damage: RowDamage | null): Promise<{ bytes: number; rows: number }> {
    return this.submit(frame, damage, false);
  }

  private async submit(
    frame: DisplayFrame,
    damage: RowDamage | null,
    capture: boolean,
  ): Promise<{
    bytes: number;
    rows: number;
    targetBytes?: Uint8Array;
    presentedBytes?: Uint8Array;
  }> {
    if (this.lost) throw new Error(`WebGPU device lost: ${this.lost}`);
    this.lastDamage = damage ? { ...damage } : null;
    const stride = this.config.width * 4;
    const targetReadback = capture
      ? this.device.createBuffer({
          size: frame.length,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        })
      : undefined;
    const presentedReadback = capture
      ? this.device.createBuffer({
          size: frame.length,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        })
      : undefined;
    let targetMapped = false;
    let presentedMapped = false;
    try {
      if (damage) {
        const start = damage.y * stride;
        this.device.queue.writeTexture(
          { texture: this.source, origin: { x: 0, y: damage.y } },
          frame.subarray(start, start + damage.rows * stride),
          { bytesPerRow: stride, rowsPerImage: damage.rows },
          { width: this.config.width, height: damage.rows },
        );
      } else {
        this.device.queue.writeTexture(
          { texture: this.source },
          frame,
          { bytesPerRow: stride, rowsPerImage: this.config.height },
          { width: this.config.width, height: this.config.height },
        );
      }
      const encoder = this.device.createCommandEncoder();
      const targetPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.target.createView(),
            loadOp: damage ? 'load' : 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
      });
      targetPass.setPipeline(this.targetPipeline);
      targetPass.setBindGroup(0, this.sourceBind);
      if (damage) targetPass.setScissorRect(0, damage.y, this.config.width, damage.rows);
      targetPass.draw(3);
      targetPass.end();
      const presented = this.context.getCurrentTexture();
      const presentPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: presented.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
      });
      presentPass.setPipeline(this.presentPipeline);
      presentPass.setBindGroup(0, this.targetBind);
      presentPass.draw(3);
      presentPass.end();
      if (targetReadback && presentedReadback) {
        const size = { width: this.config.width, height: this.config.height };
        encoder.copyTextureToBuffer(
          { texture: this.target },
          { buffer: targetReadback, bytesPerRow: stride, rowsPerImage: this.config.height },
          size,
        );
        encoder.copyTextureToBuffer(
          { texture: presented },
          { buffer: presentedReadback, bytesPerRow: stride, rowsPerImage: this.config.height },
          size,
        );
      }
      this.device.queue.submit([encoder.finish()]);
      await this.device.queue.onSubmittedWorkDone();
      if (this.lost) throw new Error(`WebGPU device lost: ${this.lost}`);
      let targetBytes: Uint8Array | undefined;
      let presentedBytes: Uint8Array | undefined;
      if (targetReadback && presentedReadback) {
        await targetReadback.mapAsync(GPUMapMode.READ);
        targetMapped = true;
        targetBytes = new Uint8Array(targetReadback.getMappedRange()).slice();
        await presentedReadback.mapAsync(GPUMapMode.READ);
        presentedMapped = true;
        presentedBytes = new Uint8Array(presentedReadback.getMappedRange()).slice();
      }
      return {
        bytes: damage ? damage.rows * stride : frame.length,
        rows: damage ? damage.rows : this.config.height,
        targetBytes,
        presentedBytes,
      };
    } finally {
      if (targetMapped) targetReadback?.unmap();
      if (presentedMapped) presentedReadback?.unmap();
      targetReadback?.destroy();
      presentedReadback?.destroy();
    }
  }

  async verify(frame: DisplayFrame): Promise<void> {
    // Replay outside the timed region so readback copies share the render submission.
    const captured = await this.submit(frame, this.lastDamage, true);
    const targetBytes = captured.targetBytes;
    const presentedBytes = captured.presentedBytes;
    if (!targetBytes || !presentedBytes) throw new Error('WebGPU capture returned no readback');
    for (let i = 0; i < frame.length; i++) {
      if (targetBytes[i] !== frame[i]) {
        throw new Error(
          `WebGPU ${this.config.variant} target mismatch at byte ${i}: actual ${targetBytes[i]}, expected ${frame[i]}`,
        );
      }
    }

    const bgra = this.canvasFormat === 'bgra8unorm';
    const presentedAlpha = new Set<number>();
    for (let i = 0; i < frame.length; i += 4) {
      const expected = bgra ? [frame[i + 2], frame[i + 1], frame[i]] : [frame[i], frame[i + 1], frame[i + 2]];
      for (let channel = 0; channel < 3; channel++) {
        if (presentedBytes[i + channel] !== expected[channel]) {
          throw new Error(
            `WebGPU ${this.config.variant} presented-RGB mismatch at byte ${i + channel}: actual ${presentedBytes[i + channel]}, expected ${expected[channel]}, format ${this.canvasFormat}`,
          );
        }
      }
      presentedAlpha.add(presentedBytes[i + 3] ?? -1);
    }
    // Opaque-canvas display ignores alpha; the target comparison above checks RGBA.
    this.meta.presentedAlphaReadback = [...presentedAlpha].sort((a, b) => a - b).join(',');
  }

  close(): void {
    this.source.destroy();
    this.target.destroy();
    this.context.unconfigure();
    this.device.destroy();
  }
}

class WebGLBackend implements DisplayBackend {
  readonly meta: Record<string, string | number | boolean>;
  private constructor(
    private readonly config: DisplaySpikeConfig,
    private readonly gl: WebGL2RenderingContext,
    private readonly program: WebGLProgram,
    private readonly buffer: WebGLBuffer,
    private readonly texture: WebGLTexture,
    meta: Record<string, string | number | boolean>,
  ) {
    this.meta = {
      backend: 'webgl2',
      completion: 'WebGL2.finish; final read-back verification is untimed',
      ...meta,
    };
  }

  static async create(
    config: DisplaySpikeConfig,
    initial: DisplayFrame,
    canvas: OffscreenCanvas | undefined,
  ): Promise<WebGLBackend> {
    const gl = requiredCanvas(canvas).getContext('webgl2', {
      alpha: false,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('OffscreenCanvas WebGL2 context is unavailable');
    const compile = (type: number, source: string): WebGLShader => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('WebGL shader allocation failed');
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) ?? 'WebGL shader compilation failed');
      }
      return shader;
    };
    const vertex = compile(
      gl.VERTEX_SHADER,
      `#version 300 es
      in vec2 position; out vec2 uv;
      void main(){ uv=position*0.5+0.5; gl_Position=vec4(position,0.0,1.0); }`,
    );
    const fragment = compile(
      gl.FRAGMENT_SHADER,
      `#version 300 es
      precision highp float; in vec2 uv; out vec4 color; uniform sampler2D image;
      void main(){ color=texture(image,uv); }`,
    );
    const program = gl.createProgram();
    const buffer = gl.createBuffer();
    const texture = gl.createTexture();
    if (!program || !buffer || !texture) throw new Error('WebGL resource allocation failed');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) ?? 'WebGL link failed');
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, config.width, config.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const backend = new WebGLBackend(config, gl, program, buffer, texture, {
      adapterVendor: String(gl.getParameter(debug ? debug.UNMASKED_VENDOR_WEBGL : gl.VENDOR) || 'unknown'),
      adapterDevice: String(
        gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER) || 'unknown',
      ),
    });
    await backend.present(initial, null);
    return backend;
  }

  async present(frame: DisplayFrame, damage: RowDamage | null): Promise<{ bytes: number }> {
    if (damage) throw new Error('WebGL2 damage variant is not implemented');
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      this.config.width,
      this.config.height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      frame,
    );
    gl.viewport(0, 0, this.config.width, this.config.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    const position = gl.getAttribLocation(this.program, 'position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.finish();
    return { bytes: frame.length };
  }

  async verify(frame: DisplayFrame): Promise<void> {
    const bytes = new Uint8Array(frame.length);
    this.gl.readPixels(
      0,
      0,
      this.config.width,
      this.config.height,
      this.gl.RGBA,
      this.gl.UNSIGNED_BYTE,
      bytes,
    );
    for (let i = 0; i < frame.length; i++) {
      if (bytes[i] !== frame[i]) throw new Error(`WebGL2 scanout mismatch at byte ${i}`);
    }
  }

  close(): void {
    const gl = this.gl;
    gl.deleteTexture(this.texture);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

class Canvas2DBackend implements DisplayBackend {
  readonly meta = {
    backend: 'canvas2d',
    completion: 'synchronous putImageData; no compositor wait; final read-back is untimed',
  };
  private readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  constructor(
    private readonly config: DisplaySpikeConfig,
    private readonly context: OffscreenCanvasRenderingContext2D,
    frame: DisplayFrame,
  ) {
    this.pixels = new Uint8ClampedArray(frame.buffer as ArrayBuffer, frame.byteOffset, frame.length);
  }
  static async create(
    config: DisplaySpikeConfig,
    initial: DisplayFrame,
    canvas: OffscreenCanvas | undefined,
  ): Promise<Canvas2DBackend> {
    const context = requiredCanvas(canvas).getContext('2d', { alpha: false });
    if (!context) throw new Error('OffscreenCanvas 2D context is unavailable');
    const backend = new Canvas2DBackend(config, context, initial);
    await backend.present(initial, null);
    return backend;
  }
  async present(frame: DisplayFrame, damage: RowDamage | null): Promise<{ bytes: number }> {
    if (damage) {
      const stride = this.config.width * 4;
      const start = damage.y * stride;
      const pixels = new Uint8ClampedArray(
        frame.buffer as ArrayBuffer,
        frame.byteOffset + start,
        damage.rows * stride,
      );
      this.context.putImageData(new ImageData(pixels, this.config.width, damage.rows), 0, damage.y);
      return { bytes: pixels.length };
    }
    this.context.putImageData(new ImageData(this.pixels, this.config.width, this.config.height), 0, 0);
    return { bytes: frame.length };
  }
  async verify(frame: DisplayFrame): Promise<void> {
    const bytes = this.context.getImageData(0, 0, this.config.width, this.config.height).data;
    for (let i = 0; i < frame.length; i++) {
      if (bytes[i] !== frame[i]) throw new Error(`Canvas2D scanout mismatch at byte ${i}`);
    }
  }
}

class SoftwareBackend implements DisplayBackend {
  readonly meta = {
    backend: 'software-damage',
    completion: 'synchronous changed-row CPU copy; final staging read-back is untimed',
  };
  private readonly presenter: SoftwareDamagePresenter;
  constructor(frame: DisplayFrame, config: DisplaySpikeConfig) {
    this.presenter = new SoftwareDamagePresenter(frame, config.width, config.height);
  }
  async present(frame: DisplayFrame, damage: RowDamage | null) {
    if (!damage) throw new Error('software presenter requires damage');
    return this.presenter.present(frame, damage);
  }
  async verify(frame: DisplayFrame): Promise<void> {
    this.presenter.verify(frame);
  }
}

export async function createDisplayBackend(
  config: DisplaySpikeConfig,
  initial: DisplayFrame,
  canvas?: OffscreenCanvas,
): Promise<DisplayBackend> {
  if (config.variant.startsWith('webgpu')) return WebGPUBackend.create(config, initial, canvas);
  if (config.variant === 'webgl2-full') return WebGLBackend.create(config, initial, canvas);
  if (config.variant.startsWith('canvas2d')) return Canvas2DBackend.create(config, initial, canvas);
  return new SoftwareBackend(initial, config);
}
