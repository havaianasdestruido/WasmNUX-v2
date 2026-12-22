import type { EngineOptions } from '../jit/engine.ts';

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
  /**
   * Execution tier for every hart: `false` (default) is the interpreter
   * baseline, `true`/an object enables the region JIT with Wasm atomics on
   * shared guest RAM (Spike B). `config.regalloc: 'memory'` allocates one
   * control page per hart.
   */
  jit?: boolean | EngineOptions;
}

export interface SmpHartResult {
  hartId: number;
  stop: string;
  exitCode: number;
  instret: number;
  regs: number[];
  /** Instructions retired in compiled regions (0 on interpreter runs). */
  jitInstructions?: number;
  /** Regions this hart translated before finishing (evidence JIT SMP engaged). */
  regionsCompiled?: number;
}

export interface SmpRunResult {
  harts: SmpHartResult[];
  /** The shared guest RAM, so callers can verify shared-memory effects. */
  memory: WebAssembly.Memory;
}
