# Real-workload provisioning note — 2026-12-20

## Status

**Blocked in the inspected environment; no genuine workload result is recorded.**
No CoreMark, Dhrystone, sysbench, fio, self-compiling-GCC, or Linux-boot workload
ELF/image was built or obtained. The synthetic RV32IMA/Wasm/baseline suites remain
useful mechanism tests, but they are not substitutes for those workloads and must
not be relabelled as their scores.

This is a provisioning result for the routes checked below, not proof that a
real-workload measurement is impossible. It does not change the existing Spike A
mechanism result, and it does not qualify any Phase 0 KPI that depends on a real
guest workload.

## Routes inspected

| Route                                            | Observed result                                                                                                                                                                                                                                                         | Consequence                                                                                                                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| System tool executables                          | `command -v` found no QEMU RISC-V, RISC-V GCC, Clang, LLD, or LLVM-MC executable.                                                                                                                                                                                       | No local compile/link/emulation route was available through those executables.                                                               |
| `@xpack-dev-tools/riscv-none-elf-gcc@15.2.0-1.1` | The npm tarball is a metadata/release wrapper (about 57 KiB installed), not the compiler. Its metadata names `xpack-riscv-none-elf-gcc-15.2.0-1-linux-x64.tar.gz`, release `v15.2.0-1`, and SHA-256 `aaaa8060c914851a3e5ee1ba82cc3d6f80972f90638a05c6e823a37557a33758`. | Package installation alone supplies no RV32 compiler. The named archive still has to be obtained and its published hash verified before use. |
| Official xPack binary redirect                   | The release-asset connection failed with `curl: (35) OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to release-assets.githubusercontent.com:443`.                                                                                                                 | Hash verification and extraction never ran. This blocked route was not counted as a successful provisioning attempt.                         |
| `@live-codes/clang-wasm@0.3.0`                   | The package installed and its low-level toolchain executed Clang 22.1.8, but actual `clang --print-targets` output registered only `wasm32` and `wasm64`.                                                                                                               | Its Wasm output cannot be substituted for a guest RISC-V object; filesystem/API access cannot add a backend absent from the binary.          |
| Other inspected Clang/Zig npm packages           | `@ai-ecoverse/wasm-clang@24.0.0-27`, `@ai-ecoverse/wasi-zig@0.16.0-22`, and `clang-wasm@20.1.3-c` documentation/artifacts inspected were Wasm/WASI-only or wrapper-like; no confirmed RISC-V backend was found.                                                         | No genuine RV32/RV64 workload was produced through these packages.                                                                           |
| `@gnu-mcu-eclipse/riscv-none-gcc@8.2.0-2.2.1`    | Registry metadata reported `dist.unpackedSize=9877`; the package was not extracted.                                                                                                                                                                                     | It is not evidence of a compiler and was not used.                                                                                           |
| GitHub CoreMark/Dhrystone RISC-V repositories    | Recursive tree inspection of `vgegok/coremark-riscv`, `Yuxin-Yu/Coremark-riscv-linux`, `lrg11/dhrystone-riscv`, and `Yuxin-Yu/Dhrystone-riscv-linux` found source, makefiles, and documentation, but no tracked ELF/BIN/HEX workload.                                   | Source availability does not provide a runnable guest binary without a suitable toolchain.                                                   |
| npm workload-artifact searches                   | Searches for packaged RISC-V CoreMark/Dhrystone artifacts found no confirmed prebuilt RV32 workload.                                                                                                                                                                    | No download was accepted as workload evidence without identity and executable-format verification.                                           |

## Required evidence to clear the blocker

- [ ] Provision a toolchain that actually lists and emits the chosen RISC-V target;
      record its version, target triple, source, and artifact hash.
- [ ] Build CoreMark and Dhrystone from pinned source with documented flags, or
      obtain a reproducible binary with a verified provenance chain.
- [ ] Inspect every workload as the intended ELF machine/class and record its
      entry point, sections, and required machine facilities before execution.
- [ ] Run the genuine guest binary through the intended interpreter/JIT path and
      retain its output plus an independent correctness oracle. Add QEMU-TCG or
      native reference measurements only when those references actually run.
- [ ] Provision guest sysbench/fio/GCC/boot images and measure them through the
      real guest, virtio, and filesystem stack. Host-block microbenchmarks and
      synthetic lookalikes do not clear these rows.
- [ ] Commit the resulting raw JSON and workload hashes, then update the benchmark
      harness checklist and affected ADRs with explicit GO/NO-GO decisions.

Until those items exist, the corresponding roadmap rows remain **NOT
QUALIFIED**, not passed and not failed by an invented score.
