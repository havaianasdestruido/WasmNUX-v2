# Standard guest benchmark workloads

Real RV32IMA ELF programs run through the WasmNUX engine by the `standard`
benchmark suite (ROADMAP §5 harness checkbox): **CoreMark 1.0**, **Dhrystone
2.1**, and a **boot-time probe**. The produced `elf/*.elf` files are
committed, so running the suite needs no cross toolchain.

## Layout

| Path                | What                                                                              |
| ------------------- | --------------------------------------------------------------------------------- |
| `elf/boot.elf`      | banner over the UART, exit 0 — engine boot overhead                               |
| `elf/coremark.elf`  | EEMBC CoreMark, 40 iterations, self-validating CRCs                               |
| `elf/dhrystone.elf` | Dhrystone 2.1, 100 000 runs (the count is fed over the UART by the suite)         |
| `shim/`             | freestanding libc subset + UART + `cycle`-CSR timing + linker script + reset stub |
| `coremark/`         | our `core_portme` (derived from EEMBC's barebones port, Apache-2.0)               |
| `build.mjs`         | rebuild driver (two trivial upstream patches are generated into `.gen/`)          |
| `.gen/`             | generated patched sources — gitignored                                            |

Upstream sources are **not** vendored; `build.mjs` expects:

```sh
git clone --depth 1 https://github.com/eembc/coremark tools/coremark
git clone --depth 1 https://github.com/Keith-S-Thompson/dhrystone tools/dhrystone
pip install ziglang            # or a venv; point ZIG_PYTHON at its python
node benchmarks/workloads/build.mjs
```

Patches applied at build time (never in place):

1. `coremark/barebones/ee_printf.c` — `uart_send_char` writes byte to
   `0x10000000` (QEMU-virt UART, the machine model WasmNUX targets).
2. `dhrystone/v2.1/dhry_1.c` — drop `extern int times();`, which clashes with
   the shim's prototype.

## Scoring

The harness times each run from the outside; `iterations / wall seconds` is
the score. The guest's own printed rates use the `cycle` CSR (the engine
models 1 IPC, so cycles ≈ instructions) and are recorded in `meta` only —
they are not comparable to hardware CoreMark numbers.
