/**
 * Standard benchmark workloads (ROADMAP §5 harness checkbox): CoreMark,
 * Dhrystone 2.1 and a boot-time probe, run as real RV32IMA ELFs through the
 * engine - interpreted and JIT - with the harness timing from the outside.
 *
 * Sources and build: benchmarks/workloads/README.md. The ELFs are committed;
 * this suite only reads them. `sysbench`, `fio` and self-compiling `gcc` are
 * guest-userspace workloads and arrive with Phase 1's Debian boot.
 *
 * Scores:
 *   CoreMark   = iterations / wall seconds (40 iterations, validated run)
 *   Dhrystone  = runs / wall seconds (100 000 runs, UART-fed, output-checked)
 *   boot probe = machine construct -> UART banner -> exit, milliseconds
 *
 * The guest's own printed rates are guest-cycle based (the engine models
 * 1 IPC) and are recorded in meta but never used as the score.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Machine } from '../../core/src/machine/machine.ts';
import { StringUartSink } from '../../core/src/devices/uart.ts';
import type { BenchCase, Outcome, Suite } from '../src/types.ts';

const RAM = 16 * 1024 * 1024;
const STACK_TOP = 0x80000000 + 0x100000;
const COREMARK_ITERATIONS = 40;
const DHRYSTONE_RUNS = 100_000;

function elf(name: string): Uint8Array {
  return new Uint8Array(
    readFileSync(fileURLToPath(new URL(`../workloads/elf/${name}.elf`, import.meta.url))),
  );
}

interface RunResult {
  ms: number;
  instret: number;
  exit: number;
  uart: string;
}

function runElf(image: Uint8Array, opts: { jit: boolean; input?: string; budget?: number }): RunResult {
  const sink = new StringUartSink();
  const m = new Machine({ ramBytes: RAM, uartSink: sink, jit: opts.jit });
  const entry = m.load(image);
  m.reset(entry, STACK_TOP);
  if (opts.input) m.uart.pushInputText(opts.input);
  const t0 = performance.now();
  m.run(opts.budget ?? 2_000_000_000);
  const ms = performance.now() - t0;
  const chunks = (sink as unknown as { chunks?: string[] }).chunks;
  const uart = Array.isArray(chunks) ? chunks.join('') : '';
  return { ms, instret: m.cpu.instret, exit: m.cpu.exitCode, uart };
}

export function standardSuite(): Suite | null {
  if (typeof document !== 'undefined') return null; // Node-only: reads ELFs from disk

  const images = {
    coremark: elf('coremark'),
    dhrystone: elf('dhrystone'),
    boot: elf('boot'),
  };

  const cases: BenchCase[] = [];

  cases.push({
    name: 'coremark',
    description:
      'EEMBC CoreMark 1.0 as a guest ELF (40 iterations, run validates its own CRCs) - ROADMAP harness workload',
    variants: [false, true].map((jit) => ({
      name: jit ? 'jit' : 'interpreted',
      run: (): Outcome => {
        const r = runElf(images.coremark, { jit });
        const validated = r.uart.includes('Correct operation validated');
        return {
          ms: r.ms,
          instructions: r.instret,
          stats: { iterations: COREMARK_ITERATIONS, instret: r.instret, validated: validated ? 1 : 0 },
          meta: {
            exit: r.exit,
            validated,
            guestScore: extract(r.uart, /Iterations\/Sec\s+:\s+([0-9.]+)/),
          },
        };
      },
    })),
    metric: {
      name: 'CoreMark',
      lowerIsBetter: false,
      value: (best, stats) => (stats?.iterations ?? COREMARK_ITERATIONS) / (best.ms / 1000),
      digits: 1,
    },
    showMeta: true,
  });

  cases.push({
    name: 'dhrystone',
    description:
      'Dhrystone 2.1 as a guest ELF (100k runs, number fed over the UART; final-value block checked) - ROADMAP harness workload',
    variants: [false, true].map((jit) => ({
      name: jit ? 'jit' : 'interpreted',
      run: (): Outcome => {
        const r = runElf(images.dhrystone, {
          jit,
          input: `${DHRYSTONE_RUNS}\n`,
        });
        const ok =
          r.exit === 0 &&
          r.uart.includes('Execution ends') &&
          r.uart.includes("Str_2_Loc:           DHRYSTONE PROGRAM, 2'ND STRING");
        return {
          ms: r.ms,
          instructions: r.instret,
          stats: { runs: DHRYSTONE_RUNS, instret: r.instret, valid: ok ? 1 : 0 },
          meta: { exit: r.exit, valid: ok },
        };
      },
    })),
    metric: {
      name: 'Dhyrstones/s',
      lowerIsBetter: false,
      value: (best, stats) => (stats?.runs ?? DHRYSTONE_RUNS) / (best.ms / 1000),
      digits: 0,
    },
    showMeta: true,
  });

  cases.push({
    name: 'boot',
    description:
      'Boot-time probe: fresh machine -> load ELF -> first UART banner -> exit (engine-side boot overhead; Debian boot probes are Phase 1)',
    variants: [
      {
        name: 'interpreted',
        run: (): Outcome => {
          const r = runElf(images.boot, { jit: false });
          const ok = r.uart.includes('wasmnux boot probe') && r.exit === 0;
          return {
            ms: r.ms,
            instructions: r.instret,
            stats: { instret: r.instret, banner: ok ? 1 : 0 },
            meta: { exit: r.exit, banner: ok },
          };
        },
      },
    ],
    metric: {
      name: 'ms',
      lowerIsBetter: true,
      value: (best) => best.ms,
      digits: 4,
    },
    showMeta: true,
  });

  return {
    id: 'standard',
    title: 'Standard workloads: CoreMark, Dhrystone, boot probe',
    spike: '0',
    cases,
    verify: () => {
      // Correctness gates: CoreMark validates its CRCs, Dhrystone checks its
      // final-value block, the boot probe must print its banner and exit 0.
      const cm = runElf(images.coremark, { jit: false, budget: 2_000_000_000 });
      if (!cm.uart.includes('Correct operation validated')) {
        throw new Error(`coremark validation failed: …${cm.uart.slice(-240)}`);
      }
      const dh = runElf(images.dhrystone, { jit: false, input: `${DHRYSTONE_RUNS}\n` });
      if (dh.exit !== 0 || !dh.uart.includes('Execution ends')) {
        throw new Error(`dhrystone failed (exit ${dh.exit}): …${dh.uart.slice(-240)}`);
      }
      const bp = runElf(images.boot, { jit: false });
      if (bp.exit !== 0 || !bp.uart.includes('wasmnux boot probe')) {
        throw new Error(`boot probe failed (exit ${bp.exit})`);
      }
    },
  };
}

function extract(s: string, re: RegExp): string {
  return s.match(re)?.[1] ?? '';
}
