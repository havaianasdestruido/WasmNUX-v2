import {
  amoCounterProgram,
  amoPrivateProgram,
  lrscLockProgram,
  messagePassingProgram,
  SMP_DATA,
  SMP_PRIVATE_STRIDE,
  SMP_RAM_BASE,
  wfiIpiProgram,
} from '../../core/src/smp/programs.ts';
import type { SmpRunOptions, SmpRunResult } from '../../core/src/smp/types.ts';
import type { AsyncSuite, Outcome } from '../src/types.ts';

export type SmpRunner = (options: SmpRunOptions) => Promise<SmpRunResult>;

const RAM_BYTES = 1024 * 1024;
const STACK_TOP = SMP_RAM_BASE + RAM_BYTES;
const word = (memory: WebAssembly.Memory, address: number): number =>
  new Int32Array(memory.buffer)[(address - SMP_RAM_BASE) >> 2]!;

function options(harts: number, program: Uint8Array, budget = 5_000_000, jit = false): SmpRunOptions {
  return {
    harts,
    program,
    entry: SMP_RAM_BASE,
    stackTop: STACK_TOP,
    ramBytes: RAM_BYTES,
    budget,
    timeoutMs: 30_000,
    jit,
  };
}

function check(ok: boolean, message: string): asserts ok {
  if (!ok) throw new Error(`SMP benchmark correctness: ${message}`);
}

function privateWords(run: SmpRunResult, harts: number): number[] {
  return Array.from({ length: harts }, (_, hart) =>
    word(run.memory, SMP_DATA.privateBase + hart * SMP_PRIVATE_STRIDE),
  );
}

/** Real worker measurements; the runner selects node:worker_threads or browser Worker. */
export function smpSuite(scale: number, run: SmpRunner): AsyncSuite {
  const iters = Math.max(8, Math.round(4096 * scale));
  const execute = async (
    name: string,
    harts: number,
    program: Uint8Array,
    expected: (result: SmpRunResult) => void,
    jit = false,
  ): Promise<Outcome> => {
    const result = await run(options(harts, program, Math.max(100_000, iters * 300), jit));
    check(
      result.harts.every((hart) => hart.stop === 'exit'),
      `${name}: every hart must exit`,
    );
    expected(result);
    const wallMs = Math.max(0.001, ...result.harts.map((hart) => hart.wallMs ?? result.wallMs));
    return {
      ms: wallMs,
      instructions: result.harts.reduce((sum, hart) => sum + hart.instret, 0),
      stats: {
        controllerMs: result.wallMs,
        idleMs: Math.max(0, ...result.harts.map((hart) => hart.idleMs ?? 0)),
        jitInstructions: result.harts.reduce((sum, hart) => sum + (hart.jitInstructions ?? 0), 0),
      },
      meta: { harts, workload: name, syntheticRv32ima: true },
    };
  };

  const privateCase = (harts: number, jit = false) => ({
    name: `${harts} hart${harts === 1 ? '' : 's'}${jit ? ' JIT' : ' interpreter'}`,
    comparable: true,
    run: () =>
      execute(
        'private AMO',
        harts,
        amoPrivateProgram(iters).bytes,
        (result) => {
          check(
            privateWords(result, harts).every((value) => value === iters),
            `private counters ${privateWords(result, harts).join(',')}`,
          );
        },
        jit,
      ),
  });

  return {
    id: 'smp',
    title: 'Spike B: real vCPU workers, shared atomics, WFI and scaling',
    spike: 'B',
    verify: async () => {
      const privateRun = await run(options(2, amoPrivateProgram(4).bytes));
      check(
        privateWords(privateRun, 2).every((value) => value === 4),
        'private AMO preflight',
      );
      const locked = await run(options(2, lrscLockProgram(4).bytes, 1_000_000));
      check(word(locked.memory, SMP_DATA.cell) === 8, 'LR/SC preflight');
      const litmus = await run(options(2, messagePassingProgram().bytes, 1_000_000));
      check(word(litmus.memory, SMP_DATA.out) === 0x12345678, 'release/acquire preflight');
      const idle = await run(options(2, wfiIpiProgram().bytes, 100_000));
      check(idle.harts[1]?.regs[10] === 0x42, 'WFI/IPI preflight');
    },
    cases: [
      {
        name: 'private-amo-scaling',
        description: 'Total retired guest instructions/s; each hart owns a separate cache-line-region word.',
        variants: [1, 2, 4, 8].map((harts) => privateCase(harts)),
      },
      {
        name: 'contended-amo',
        description: 'All harts increment one word; this measures contention, not ideal parallel scaling.',
        variants: [1, 4].map((harts) => ({
          name: `${harts} hart${harts === 1 ? '' : 's'}`,
          comparable: true,
          run: () =>
            execute('contended AMO', harts, amoCounterProgram(iters).bytes, (result) => {
              check(word(result.memory, SMP_DATA.counter) === harts * iters, 'contended counter');
            }),
        })),
      },
      {
        name: 'jit-smp',
        description: 'Arithmetic/control flow compiles; all memory operations use the coordinated slow path.',
        variants: [false, true].map((jit) => privateCase(2, jit)),
      },
      {
        name: 'wfi-ipi',
        description: 'Hart 1 parks in Atomics.wait until hart 0 raises the shared CLINT MSIP.',
        metric: { name: 'ms (lower better)', lowerIsBetter: true, value: (sample) => sample.ms, digits: 3 },
        variants: [
          {
            name: 'shared CLINT + Atomics.wait',
            run: () =>
              execute('WFI/IPI', 2, wfiIpiProgram().bytes, (result) => {
                check(result.harts[1]?.regs[10] === 0x42, 'WFI handler result');
              }),
          },
        ],
      },
    ],
  };
}
