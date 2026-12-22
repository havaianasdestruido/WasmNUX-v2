/**
 * RVWMO litmus tests for the SMP spike (Spike B).
 *
 * Each program runs `iterations` rounds of a classic litmus test on real
 * guest code - assembled by our own assembler, executed by the interpreter or
 * the JIT on N worker threads over one shared memory - and records a
 * histogram of observed outcomes in guest RAM. The host then checks the
 * histogram against the outcomes RVWMO forbids for that program.
 *
 * The `sb` control runs with an atomic-only barrier (see LitmusDef) so the
 * two harts enter the racing window in lockstep - otherwise the barrier's
 * fence host-exits stagger entry by more than a store-buffer drain and the
 * (0,0) signature never appears.
 *
 * The forbidden sets are justified as follows:
 *
 *  - Unfenced SB/MP/LB allow every outcome under RVWMO; they run as *controls*
 *    to prove the harness can see weak behaviour at all (SB (0,0) is the
 *    store-buffer signature and must be observable on a TSO host).
 *  - Fenced variants forbid the classic outcome under RVWMO's fence rules
 *    (fenced-SB forbids (0,0), fenced-MP forbids flag=1/data=0, fenced-LB
 *    forbids (1,1) - with fences in place it would be a causality cycle).
 *    FENCE is currently a no-op in both tiers (the host is at least as strong
 *    as the fence needs on x86 - see the spike report's limitations), so these
 *    assertions are really "the host plus our seq-cst atomics never exhibit
 *    what RVWMO+fence forbids".
 *  - `sb-atomic` replaces the fences with `amoswap`, which both tiers lower to
 *    sequentially consistent Wasm atomics (or the interpreter's global write
 *    lock), so (0,0) is forbidden outright.
 *  - `corr` is read-read coherence: a hart may never observe a value older
 *    than one it already read (RVWMO ppo rule 2).
 *  - `iriw` has two readers disagreeing about the order of two writes (h2
 *    reads x then y, h3 reads y then x; the disagreeing encodings are 5 and
 *    10). RVWMO is multi-copy atomic (rvwmo.tex; riscv-isa-manual issue
 *    #1205), so those outcomes are forbidden.
 *
 * Outcome indices: 2-hart tests encode `(first load, second load)` as
 * `a * 2 + b`; IRIW encodes `(a, b, c, d)` as `a*8 + b*4 + c*2 + d`.
 */

import { assemble } from '../cpu/asm.ts';
import { runSmp } from './runtime.ts';
import type { EngineOptions } from '../jit/engine.ts';
import type { SmpHartResult } from './types.ts';

export type LitmusName =
  'sb' | 'sb-fence' | 'sb-atomic' | 'mp' | 'mp-fence' | 'lb' | 'lb-fence' | 'corr' | 'iriw';

export interface LitmusDef {
  name: LitmusName;
  harts: number;
  /** Size of the outcome space (histogram length). */
  outcomes: number;
  /** Outcome indices RVWMO forbids for this program. */
  forbidden: number[];
  /** Whether the program contains fences/atomics that strengthen it. */
  synchronised: boolean;
  /**
   * Whether the barrier itself emits FENCEs. Fences end the block (the host
   * runs a real fence), which staggers the two harts' entry into the racing
   * window by more than a store-buffer drain and hides SB (0,0). The control
   * therefore uses an atomic-only barrier: its atomics are sequentially
   * consistent and the host is at least TSO, so the barrier is still correct
   * here - on a weaker host the control would need its fences back.
   */
  barrierFences: boolean;
  note: string;
}

export const LITMUS: Record<LitmusName, LitmusDef> = {
  sb: {
    name: 'sb',
    harts: 2,
    outcomes: 4,
    forbidden: [],
    barrierFences: false,
    synchronised: false,
    note: 'store buffering: all four outcomes are RVWMO-legal; (0,0) is the control',
  },
  'sb-fence': {
    name: 'sb-fence',
    harts: 2,
    outcomes: 4,
    forbidden: [0],
    barrierFences: true,
    synchronised: true,
    note: 'SB with fence rw,rw between store and load: (0,0) forbidden',
  },
  'sb-atomic': {
    name: 'sb-atomic',
    harts: 2,
    outcomes: 4,
    forbidden: [0],
    barrierFences: true,
    synchronised: true,
    note: 'SB with amoswap instead of fence: seq-cst AMO forbids (0,0)',
  },
  mp: {
    name: 'mp',
    harts: 2,
    outcomes: 4,
    forbidden: [],
    barrierFences: true,
    synchronised: false,
    note: 'message passing unfenced: all four outcomes are RVWMO-legal',
  },
  'mp-fence': {
    name: 'mp-fence',
    harts: 2,
    outcomes: 4,
    forbidden: [2],
    barrierFences: true,
    synchronised: true,
    note: 'MP with fence w,w / fence r,r: (flag=1, data=0) forbidden',
  },
  lb: {
    name: 'lb',
    harts: 2,
    outcomes: 4,
    forbidden: [],
    barrierFences: true,
    synchronised: false,
    note: 'load buffering unfenced: all four outcomes are RVWMO-legal',
  },
  'lb-fence': {
    name: 'lb-fence',
    harts: 2,
    outcomes: 4,
    forbidden: [3],
    barrierFences: true,
    synchronised: true,
    note: 'LB with fence rw,rw between load and store: (1,1) would be a causality cycle',
  },
  corr: {
    name: 'corr',
    harts: 2,
    outcomes: 4,
    forbidden: [2],
    barrierFences: true,
    synchronised: false,
    note: 'read-read coherence: a hart never sees a value older than one it read',
  },
  iriw: {
    name: 'iriw',
    harts: 4,
    outcomes: 16,
    forbidden: [5, 10],
    barrierFences: true,
    synchronised: false,
    note: 'independent readers disagreeing on write order: forbidden by multi-copy atomicity',
  },
};

export const litmusNames = Object.keys(LITMUS) as LitmusName[];

// Guest layout. All addresses are absolute (RAM base 0x8000_0000) so the
// program needs no relocation, matching the other SMP programs.
const RAM_BASE = 0x80000000;
const STACK_TOP = 0x81000000;
const X = 0x80009000;
const Y = 0x80009004;
const R0 = 0x80009008;
const R1 = 0x8000900c;
const CNT = 0x80009010;
const SENSE = 0x80009014;
const HIST = 0x80009020;

/**
 * Sense-reversing barrier. Clobbers t0-t4; reads/updates s0 (this hart's
 * sense), s9 (counter) and s10 (sense flag). Every access is ordered with
 * explicit fences so the barrier itself is RVWMO-correct.
 */
function barrier(tag: string, fences: boolean): string {
  // Every step of the barrier is a sequentially consistent AMO (with .aqrl
  // for real hardware), including the counter reset - so the barrier needs
  // no fences of its own and, crucially for the control, contains no fence
  // host-exits: both harts leave the barrier in lockstep. The fenced
  // variants keep their leading/trailing fences to order the *body's* plain
  // accesses around the barrier on a weak host.
  const f1 = fences ? '  fence rw, rw\n' : '';
  return `${f1}  li t0, 1
  amoadd.w.aqrl t1, t0, (s9)
  addi t1, t1, 1
  li t2, __HARTS__
  bne t1, t2, ${tag}_wait
  amoswap.w.aqrl t4, zero, (s9)
  li t3, 1
  amoxor.w.aqrl t4, t3, (s10)
  xori s0, t4, 1
  j ${tag}_done
${tag}_wait:
  lw t4, (s10)
  beq t4, s0, ${tag}_wait
  mv s0, t4
${tag}_done:
${f1}`;
}

/** The per-litmus bodies: role0 runs on hart 0, role1 on hart 1 (+ roles for IRIW). */
function bodies(name: LitmusName): string {
  // Labels cannot contain '-' (it parses as a minus); use a safe id.
  const id = name.replace(/-/g, '_');
  switch (name) {
    case 'sb':
      return `  bnez s7, ${id}_r1
  li t0, 1
  sw t0, (s2)
  lw t1, (s3)
  sw t1, (s4)
  j ${id}_body
${id}_r1:
  li t0, 1
  sw t0, (s3)
  lw t1, (s2)
  sw t1, (s5)
${id}_body:`;
    case 'sb-fence':
      return `  bnez s7, ${id}_r1
  li t0, 1
  sw t0, (s2)
  fence rw, rw
  lw t1, (s3)
  sw t1, (s4)
  j ${id}_body
${id}_r1:
  li t0, 1
  sw t0, (s3)
  fence rw, rw
  lw t1, (s2)
  sw t1, (s5)
${id}_body:`;
    case 'sb-atomic':
      return `  bnez s7, ${id}_r1
  li t0, 1
  amoswap.w t1, t0, (s2)
  lw t1, (s3)
  sw t1, (s4)
  j ${id}_body
${id}_r1:
  li t0, 1
  amoswap.w t1, t0, (s3)
  lw t1, (s2)
  sw t1, (s5)
${id}_body:`;
    case 'mp':
      return `  bnez s7, ${id}_r1
  li t0, 1
  sw t0, (s2)
  sw t0, (s3)
  j ${id}_body
${id}_r1:
  lw t0, (s3)
  lw t1, (s2)
  sw t0, (s4)
  sw t1, (s5)
${id}_body:`;
    case 'mp-fence':
      return `  bnez s7, ${id}_r1
  li t0, 1
  sw t0, (s2)
  fence w, w
  sw t0, (s3)
  j ${id}_body
${id}_r1:
  lw t0, (s3)
  fence r, r
  lw t1, (s2)
  sw t0, (s4)
  sw t1, (s5)
${id}_body:`;
    case 'lb':
      return `  bnez s7, ${id}_r1
  lw t1, (s2)
  li t0, 1
  sw t0, (s3)
  sw t1, (s4)
  j ${id}_body
${id}_r1:
  lw t1, (s3)
  li t0, 1
  sw t0, (s2)
  sw t1, (s5)
${id}_body:`;
    case 'lb-fence':
      return `  bnez s7, ${id}_r1
  lw t1, (s2)
  fence rw, rw
  li t0, 1
  sw t0, (s3)
  sw t1, (s4)
  j ${id}_body
${id}_r1:
  lw t1, (s3)
  fence rw, rw
  li t0, 1
  sw t0, (s2)
  sw t1, (s5)
${id}_body:`;
    case 'corr':
      return `  bnez s7, ${id}_r1
  lw t0, (s2)
  sw t0, (s4)
  lw t0, (s2)
  sw t0, (s5)
  j ${id}_body
${id}_r1:
  li t0, 1
  sw t0, (s2)
${id}_body:`;
    case 'iriw':
      // h0 writes x, h1 writes y, h2 reads (x, y), h3 reads (y, x).
      // r0 holds h2's pair as a*2+b; r1 holds h3's pair as c*2+d.
      return `  li t5, 1
  beqz s7, ${id}_w0
  li t6, 1
  beq s7, t6, ${id}_w1
  li t6, 2
  beq s7, t6, ${id}_r2
  lw t0, (s3)
  lw t1, (s2)
  slli t0, t0, 1
  add t0, t0, t1
  sw t0, (s5)
  j ${id}_body
${id}_w0:
  sw t5, (s2)
  j ${id}_body
${id}_w1:
  sw t5, (s3)
  j ${id}_body
${id}_r2:
  lw t0, (s2)
  lw t1, (s3)
  slli t0, t0, 1
  add t0, t0, t1
  sw t0, (s4)
${id}_body:`;
  }
}

/** Record the round's outcome into the histogram and reset the two variables. */
function recorder(name: LitmusName): string {
  // 2-hart: index = first*2 + second. IRIW: index = (a*2+b)*4 + (c*2+d).
  const scale = name === 'iriw' ? '  slli t0, t0, 2\n' : '  slli t0, t0, 1\n';
  return `  lw t0, (s4)
  lw t1, (s5)
${scale}  add t0, t0, t1
  slli t0, t0, 2
  add t0, t0, s1
  li t2, 1
  amoadd.w t3, t2, (t0)
  sw zero, (s2)
  sw zero, (s3)
`;
}

function programSource(def: LitmusDef, iterations: number): string {
  const id = def.name.replace(/-/g, '_');
  return ` _start:
  li s0, 0
  li s1, ${HIST}
  li s2, ${X}
  li s3, ${Y}
  li s4, ${R0}
  li s5, ${R1}
  li s9, ${CNT}
  li s10, ${SENSE}
  li s6, ${iterations}
  csrr s7, mhartid
iter:
${barrier(`${id}_b1`, def.barrierFences)}
${bodies(def.name)}
${barrier(`${id}_b2`, def.barrierFences)}
  bnez s7, ${id}_norec
${recorder(def.name)}
${id}_norec:
  addi s6, s6, -1
  bnez s6, iter
  li a7, 93
  li a0, 0
  ecall
`;
}

/** Assemble a litmus program for `iterations` rounds. */
export function litmusProgram(name: LitmusName, iterations: number): Uint8Array {
  const def = LITMUS[name];
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError('iterations must be >= 1');
  return assemble(programSource(def, iterations).replace(/__HARTS__/g, String(def.harts)), {
    base: RAM_BASE,
  }).bytes;
}

export interface LitmusRun {
  def: LitmusDef;
  iterations: number;
  /** Observed outcome counts, indexed like `def.forbidden`. */
  histogram: number[];
  harts: SmpHartResult[];
  wallMs: number;
}

export interface LitmusRunOptions {
  iterations?: number;
  /** Execution tier: undefined/false is the interpreter. */
  jit?: boolean | EngineOptions;
  timeoutMs?: number;
  /** Instruction budget; barrier spins count against it, so spin-heavy
   * programs (IRIW on few vCPUs) need a large one. */
  budget?: number;
}

/** Run one litmus test and read the histogram back from guest RAM. */
export async function runLitmus(name: LitmusName, opts: LitmusRunOptions = {}): Promise<LitmusRun> {
  const def = LITMUS[name];
  const iterations = opts.iterations ?? 5000;
  const program = litmusProgram(name, iterations);
  const t0 = performance.now();
  const { harts, memory } = await runSmp({
    harts: def.harts,
    program,
    entry: RAM_BASE,
    stackTop: STACK_TOP,
    // Barrier spins dominate the worst case; the timeout still bounds a hang.
    budget: opts.budget ?? 500_000_000,
    timeoutMs: opts.timeoutMs ?? 60_000,
    jit: opts.jit,
  });
  const wallMs = performance.now() - t0;
  const view = new Int32Array(memory.buffer, HIST - RAM_BASE, def.outcomes);
  const histogram = Array.from(view);
  return { def, iterations, histogram, harts, wallMs };
}

/** Total observed rounds; must equal the iteration count. */
export function litmusTotal(run: LitmusRun): number {
  return run.histogram.reduce((a, b) => a + b, 0);
}

/** Outcome indices observed at least once. */
export function litmusObserved(run: LitmusRun): number[] {
  return run.histogram.flatMap((count, index) => (count > 0 ? [index] : []));
}

/** Forbidden outcomes that were observed (empty is the pass condition). */
export function litmusViolations(run: LitmusRun): number[] {
  return run.def.forbidden.filter((index) => run.histogram[index]! > 0);
}
