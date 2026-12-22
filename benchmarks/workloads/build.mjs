/**
 * Build the Phase-0 standard benchmark workloads (CoreMark, Dhrystone,
 * boot probe) to RV32IMA freestanding ELFs for the WasmNUX engine.
 *
 * Requirements (not vendored - see README.md):
 *   - sources:  tools/coremark, tools/dhrystone   (git clone, see README)
 *   - compiler: python3 -m ziglang cc             (pip install ziglang)
 *
 * Two upstream files are patched at build time into .gen/ (never edited in
 * place; the patches are trivial and listed in README.md):
 *   - coremark/barebones/ee_printf.c  -> uart_send_char writes the UART
 *   - dhrystone/v2.1/dhry_1.c         -> drop `extern int times();` clash
 *
 * The produced elf/*.elf files are committed so normal runs need no toolchain.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const gen = join(here, '.gen');
const elfDir = join(here, 'elf');
mkdirSync(gen, { recursive: true });
mkdirSync(elfDir, { recursive: true });

// Override with ZIG_PYTHON=/path/to/python when ziglang is installed in a venv
// (pip install ziglang). Default assumes `python3 -m ziglang` works.
const zig = (args) =>
  execFileSync(process.env.ZIG_PYTHON ?? 'python3', ['-m', 'ziglang', 'cc', ...args], {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
  });

const TARGET = [
  '-target',
  'riscv32-freestanding-none',
  '-mcpu=generic_rv32+m+a+zicsr+zifencei',
  '-O2',
  '-ffreestanding',
  '-I',
  'benchmarks/workloads/shim/include',
  '-Wl,-T,benchmarks/workloads/shim/link.ld',
];
const shim = ['benchmarks/workloads/shim/start.S', 'benchmarks/workloads/shim/shim.c'];

function need(path, hint) {
  if (!existsSync(path)) {
    console.error(`missing ${path}\n${hint}`);
    process.exit(1);
  }
}

need('tools/coremark/core_main.c', 'git clone --depth 1 https://github.com/eembc/coremark tools/coremark');
need(
  'tools/dhrystone/v2.1/dhry_1.c',
  'git clone --depth 1 https://github.com/Keith-S-Thompson/dhrystone tools/dhrystone',
);

// --- patch: ee_printf's uart hook -----------------------------------------
{
  const src = readFileSync('tools/coremark/barebones/ee_printf.c', 'utf8');
  const patched = src.replace(
    /void\s+uart_send_char\s*\(\s*char\s+c\s*\)\s*\{.*?\n\}/s,
    'void\nuart_send_char(char c)\n{\n    *(volatile unsigned char *)0x10000000u = (unsigned char)c;\n}',
  );
  if (patched === src && !patched.includes('0x10000000u')) {
    throw new Error('ee_printf patch failed: uart_send_char not found');
  }
  writeFileSync(join(gen, 'ee_printf.c'), patched);
}
// --- patch: dhry extern-times clash ----------------------------------------
{
  const src = readFileSync('tools/dhrystone/v2.1/dhry_1.c', 'utf8');
  writeFileSync(join(gen, 'dhry_1.c'), src.replace(/extern\s+int\s+times\s*\(\s*\)\s*;/, ''));
}

// --- boot probe ------------------------------------------------------------
zig([...TARGET, '-o', 'benchmarks/workloads/elf/boot.elf', ...shim, 'benchmarks/workloads/boot.c']);

// --- CoreMark (40 iterations: passes CoreMark's >=10 s guest-tick gate) ----
zig([
  ...TARGET,
  '-I',
  'tools/coremark',
  '-I',
  'benchmarks/workloads/coremark',
  '-DITERATIONS=40',
  '-DPERFORMANCE_RUN=1',
  '-o',
  'benchmarks/workloads/elf/coremark.elf',
  ...shim,
  'benchmarks/workloads/coremark/core_portme.c',
  'tools/coremark/core_main.c',
  'tools/coremark/core_matrix.c',
  'tools/coremark/core_state.c',
  'tools/coremark/core_util.c',
  'tools/coremark/core_list_join.c',
  join(gen, 'ee_printf.c'),
  'tools/coremark/barebones/cvt.c',
]);

// --- Dhrystone 2.1 (100k runs, fed over the UART by the harness) -----------
zig([
  ...TARGET,
  '-std=gnu89',
  '-Wno-implicit-function-declaration',
  '-Wno-implicit-int',
  '-Wno-deprecated-non-prototype',
  '-DTIMES',
  '-DHZ=100',
  '-I',
  'tools/dhrystone/v2.1',
  '-o',
  'benchmarks/workloads/elf/dhrystone.elf',
  ...shim,
  join(gen, 'dhry_1.c'),
  'tools/dhrystone/v2.1/dhry_2.c',
]);

console.log('built:', ['boot', 'coremark', 'dhrystone'].map((n) => `elf/${n}.elf`).join(', '));
