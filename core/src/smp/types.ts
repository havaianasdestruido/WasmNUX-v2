export interface SmpRunOptions {
  harts: number;
  program: Uint8Array;
  entry: number;
  stackTop: number;
  budget: number;
  ramBytes?: number;
  ramBase?: number;
  /** Maximum wall-clock time including worker startup, in milliseconds (default 60 seconds). */
  timeoutMs?: number;
  /** Enable arithmetic/control-flow JIT; memory operations stay on the SMP slow path. */
  jit?: boolean;
}

export interface SmpHartResult {
  hartId: number;
  stop: string;
  exitCode: number;
  instret: number;
  regs: number[];
  /** Execution time and WFI time measured inside this worker. */
  wallMs?: number;
  idleMs?: number;
  jitInstructions?: number;
}

export interface SmpRunResult {
  harts: SmpHartResult[];
  /** The shared guest RAM, so callers can verify shared-memory effects. */
  memory: WebAssembly.Memory;
  /** Shared CLINT registers, exposed for litmus tests and diagnostics. */
  clintState: SharedArrayBuffer;
  /** Controller wall time, including worker startup and teardown submission. */
  wallMs: number;
}
