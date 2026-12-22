/**
 * The spike machine: guest RAM, MMIO devices, a syscall ABI and the tiered CPU.
 *
 * It is deliberately the *smallest* machine that can run a benchmark kernel and
 * report numbers: physical addressing only (no MMU - that keeps the JIT's
 * address arithmetic a single subtraction, and Phase 0 never runs a kernel that
 * needs paging), QEMU-`virt` device addresses, and a Linux syscall subset plus
 * a few WasmNUX calls for instrumentation.
 *
 * Everything here is measured: `stats()` returns the counters the benchmark
 * harness records per commit (ROADMAP §4 KPI table).
 */

import { CAUSE, CSR, CpuState, type StopReason } from '../cpu/state.ts';
import { Interpreter, type MachinePort } from '../cpu/interp.ts';
import { Engine, type EngineOptions, type EngineStats } from '../jit/engine.ts';
import { DeviceBus, type Device } from '../devices/bus.ts';
import { StringUartSink, Uart, UART_BASE, type UartSink } from '../devices/uart.ts';
import { Clint, Plic, TestFinisher, TEST_FAIL, TEST_PASS } from '../devices/clint.ts';
import { DEFAULT_RAM_BASE, GuestMemory, MMIO } from './memory.ts';
import { isElf, parseElf32 } from './elf.ts';
import { Mmu, type AccessKind, type TranslateResult } from '../mmu/mmu.ts';
import { SmpChannel } from '../smp/channel.ts';

export { TEST_PASS, TEST_FAIL };

/** Linux riscv32 syscall numbers used by the spike ABI. */
export const SYS = {
  read: 63,
  write: 64,
  exit: 93,
  exit_group: 94,
  brk: 214,
} as const;

/**
 * WasmNUX-specific calls, above the Linux range so a stock libc never collides.
 * `report` is how a benchmark kernel publishes a KPI without a filesystem.
 */
export const WNX_SYS = {
  /** report(a0 = NUL-terminated name, a1 = value) */
  report: 1000,
  /** mark(a0 = name): timestamp a phase boundary */
  mark: 1001,
  /** poweroff(a0 = exit code) */
  poweroff: 1002,
} as const;

/** Partial syscall transfers bound host work per guest instruction. Callers may retry. */
export const MAX_SYSCALL_IO = 64 * 1024;

const EBADF = -9;
const EINVAL = -22;
/**
 * Longest a vCPU sleeps in one `Atomics.wait` before re-checking the clock.
 * Bounds how late a deadline shortened by another hart can be noticed when its
 * wake notification is missed, and keeps a masked interrupt source from
 * parking a worker forever.
 */
const MAX_PARK_SLICE_MS = 100;

export interface MachineOptions {
  ramBytes?: number;
  ramBase?: number;
  /** SharedArrayBuffer-backed RAM: required for SMP and for Wasm atomics. */
  shared?: boolean;
  /** Control page after RAM (the `regalloc: 'memory'` register file). */
  controlPage?: boolean;
  /** Control pages in the attached memory and which one this hart owns (SMP). */
  controlPages?: number;
  controlPageIndex?: number;
  harts?: number;
  uartSink?: UartSink;
  /** `false` for the interpreter-only baseline, or engine options for the JIT. */
  jit?: boolean | EngineOptions;
  now?: () => bigint;
  onFinish?: (code: number, failed: boolean) => void;
  /** Instructions between device ticks and interrupt delivery. */
  tickInterval?: number;
  /** Attach an existing memory (vCPU workers share one). */
  memory?: WebAssembly.Memory;
  /**
   * Compatibility option; MMU state is always present and defaults to M-mode identity. When paging is
   * active the machine runs the interpreter tier: generated code assumes
   * physical addresses, so the JIT is bypassed rather than producing a wrong
   * translation. JIT + paging is a Phase 1 work item.
   */
  mmu?: boolean;
  /** Hart id for this machine instance (SMP workers). */
  hartId?: number;
  /** Shared SMP channel; installs the write barrier and reservation table. */
  smp?: SmpChannel;
  /**
   * Shared CLINT register state (`msip`/`mtimecmp`/epoch) so cross-hart IPIs
   * and timers are real. Created once by the SMP runtime and cloned into each
   * vCPU worker (Spike B).
   */
  clintState?: SharedArrayBuffer;
}

export interface BenchmarkReport {
  name: string;
  value: number;
  /** Instructions retired when the report was made. */
  atInstruction: number;
}

export interface MachineStats {
  instructions: number;
  jitInstructions: number;
  interpInstructions: number;
  regionsCompiled: number;
  blocksCompiled: number;
  wasmBytes: number;
  compileMs: number;
  instantiateMs: number;
  cacheHits: number;
  hostExits: number;
  syscalls: number;
  mmioReads: number;
  mmioWrites: number;
  traps: number;
  /** Regions retired because they exited to the host too often to pay for themselves. */
  tierDowns: number;
  wallMs: number;
  /** Retired instructions per second over the last `run()` call. */
  ips: number;
}

export class Machine implements MachinePort {
  /** Private cell for onFence; created lazily, never guest-visible. */
  private fenceCell: Int32Array | null = null;
  readonly mem: GuestMemory;
  readonly bus: DeviceBus;
  readonly cpu: CpuState;
  readonly uart: Uart;
  readonly clint: Clint;
  readonly plic: Plic;
  readonly finisher: TestFinisher;
  readonly engine: Engine;
  readonly interp: Interpreter;
  /** Experimental page-table walker; machine is identity mapped in M-mode. */
  readonly mmu: Mmu;
  /** Shared SMP channel, or null on a single-hart machine. */
  readonly smp: SmpChannel | null;
  readonly reports: BenchmarkReport[] = [];
  readonly marks: Array<{ name: string; atInstruction: number }> = [];

  private heapBase = 0;
  private heapEnd = 0;
  private startedAt = 0;
  private lastRunMs = 0;
  private lastRunInstructions = 0;
  private mmioReads = 0;
  private mmioWrites = 0;
  private entry = 0;
  /** Private park cell for single-hart WFI (created lazily; needs SAB). */
  private idleCell?: Int32Array;
  /** Instructions retired by the interpreter while paging forced the JIT out. */
  private directInterpInstructions = 0;
  /** Instructions between device/interrupt slices. */
  readonly tickInterval: number;

  constructor(private readonly opts: MachineOptions = {}) {
    this.mem = new GuestMemory({
      ramBytes: opts.ramBytes ?? 16 << 20,
      ramBase: opts.ramBase ?? DEFAULT_RAM_BASE,
      shared: opts.shared ?? false,
      controlPage: opts.controlPage ?? false,
      controlPages: opts.controlPages,
      controlPageIndex: opts.controlPageIndex,
      memory: opts.memory,
    });
    this.cpu = new CpuState({ pc: this.mem.ramBase, hartId: opts.hartId ?? 0 });
    this.smp = opts.smp ?? null;
    if (
      this.smp &&
      (!(this.mem.buffer instanceof SharedArrayBuffer) ||
        this.cpu.hartId >= this.smp.harts ||
        this.cpu.hartId < 0)
    )
      throw new Error('SMP requires shared memory and a valid hart id');
    const sink = opts.uartSink ?? new StringUartSink();
    this.uart = new Uart(sink, MMIO.uart);
    this.clint = new Clint({
      harts: opts.harts ?? 1,
      now: opts.now,
      shared: opts.clintState,
      // A parked vCPU sleeps on Atomics.wait; these are the wake sources.
      onSoftwareInterrupt: (hart) => this.wakeHart(hart),
      onDeadlineChanged: (hart) => this.wakeHart(hart),
    });
    this.plic = new Plic(opts.harts ?? 1);
    this.finisher = new TestFinisher({
      onFinish: (code, failed) => {
        this.cpu.stop = failed ? 'error' : 'exit';
        this.cpu.exitCode = failed ? 1 : 0;
        opts.onFinish?.(code, failed);
      },
    });
    // 64 Ki instructions per slice: at ~1 GIPS that is ~65 us, far finer than the
    // 10 MHz mtime needs, and small enough that register-file sync (the dominant
    // per-slice cost, measured in spike A) stays under a percent of runtime.
    this.tickInterval = opts.tickInterval ?? 65536;
    this.bus = new DeviceBus().add(this.uart).add(this.clint).add(this.plic).add(this.finisher);
    this.mmu = new Mmu({ readPte: (pa, size) => this.readPte(pa, size) });
    this.interp = new Interpreter(this);
    const engineOpts: EngineOptions =
      typeof opts.jit === 'object' && opts.jit !== null ? opts.jit : { jit: opts.jit !== false };
    this.engine = new Engine(this, this.mem, engineOpts);
  }

  get uartSinkText(): string {
    return this.opts.uartSink instanceof StringUartSink ? this.opts.uartSink.text : '';
  }

  // -- loading --------------------------------------------------------------

  /**
   * Load a flat image or an ELF32 file. Returns the entry point.
   *
   * Flat images are placed at `base` (default: RAM base). ELF segments are
   * placed at their own virtual addresses, which must already lie inside RAM -
   * the linker script in `benchmarks/suites` does that.
   */
  load(image: Uint8Array, base = this.mem.ramBase): number {
    if (isElf(image)) return this.loadElf(image);
    const off = this.mem.ramOffset(base);
    if (off < 0) throw new Error(`load base ${base} is not guest RAM`);
    if (off + image.length > this.mem.ramSize) throw new Error('image does not fit in guest RAM');
    this.mem.u8.set(image, off);
    this.entry = base >>> 0;
    this.heapBase = (this.mem.ramBase + this.mem.ramSize - (4 << 20)) >>> 0; // top 4 MiB is heap
    this.heapEnd = this.heapBase;
    return this.entry;
  }

  private loadElf(image: Uint8Array): number {
    const elf = parseElf32(image);
    const hi = Math.ceil(elf.hi / 4096) * 4096;
    if (hi > this.mem.ramBase + this.mem.ramSize || hi > 0xffffffff)
      throw new Error('ELF heap base lies outside representable guest RAM');
    // Validate every segment before changing any RAM. A rejected load is non-destructive.
    const offsets = elf.segments.map((seg) => {
      const off = this.mem.ramOffset(seg.vaddr);
      if (off < 0 || off + seg.memSize > this.mem.ramSize)
        throw new Error('ELF segment does not fit in guest RAM');
      return off;
    });
    for (let i = 0; i < elf.segments.length; i++) {
      const seg = elf.segments[i]!;
      const off = offsets[i]!;
      this.mem.u8.fill(0, off, off + seg.memSize);
      this.mem.u8.set(seg.bytes, off);
    }
    this.entry = elf.entry;
    this.heapBase = Math.max(hi, this.mem.ramBase);
    this.heapEnd = this.heapBase;
    return this.entry;
  }

  /** Reset the CPU, keeping RAM. `sp` starts at the top of RAM minus the heap. */
  reset(entry = this.entry, stackTop?: number): void {
    this.cpu.regs.fill(0);
    this.cpu.pc = entry >>> 0;
    this.cpu.stop = 'running';
    this.cpu.exitCode = 0;
    this.cpu.instret = 0;
    this.cpu.instretOffset = 0;
    this.cpu.cycles = 0;
    this.cpu.lrValid = false;
    this.smp?.clearReservation(this.cpu.hartId);
    this.directInterpInstructions = 0;
    this.cpu.setReg(2, (stackTop ?? this.heapBase) >>> 0); // sp
    this.cpu.setReg(4, 0); // tp (thread pointer; unused by the spike)
    this.engine.reset();
    this.reports.length = 0;
    this.marks.length = 0;
  }

  // -- execution ------------------------------------------------------------

  /**
   * Run up to `budget` instructions. Returns why execution stopped.
   *
   * Execution is sliced: after every `tickInterval` instructions the machine
   * advances mtime, refreshes mip from the CLINT and delivers a pending
   * interrupt. Without slicing, a benchmark that runs for 1e8 instructions would
   * see a frozen clock and no timer interrupts at all.
   */
  run(budget: number): StopReason {
    const t0 = performance.now();
    const before = this.cpu.instret;
    let left = budget;
    let retired = 0;
    const runner = this.runner();
    while (left > 0 && this.cpu.stop === 'running') {
      const chunk = Math.min(left, this.tickInterval);
      const at = this.cpu.instret;
      runner.run(this.cpu, chunk);
      const n = this.cpu.instret - at;
      if (runner === this.interp) this.directInterpInstructions += n;
      retired += n;
      left -= Math.max(n, 1); // a chunk that retired nothing must still make progress
      this.clint.tick(this.nowNs());
      this.refreshInterruptState();
      this.deliverInterrupts(); // trap entry redirects pc; the run continues
    }
    this.lastRunMs = performance.now() - t0;
    this.lastRunInstructions = retired;
    return this.cpu.stop;
  }

  /** Single-step, JIT or interpreter depending on what covers the pc. */
  step(): void {
    this.runner().run(this.cpu, 1);
  }

  /** True while guest virtual addresses must be translated. */
  get mmuActive(): boolean {
    return this.mmu.active;
  }

  /**
   * The execution tier. Compiled code addresses guest RAM physically, so an
   * active MMU forces the interpreter; the semantics stay exact. SMP no longer
   * forces the interpreter: with shared guest RAM the engine emits Wasm
   * atomics for the A extension and each hart owns its control page (Spike B),
   * while `jit: false` machines step the interpreter through the engine's own
   * fallback exactly as before.
   */
  private runner(): { run(cpu: CpuState, budget: number): StopReason } {
    return this.mmuActive ? this.interp : this.engine;
  }

  private nowNs(): bigint {
    return BigInt(Math.round(performance.now() * 1e6));
  }

  /**
   * Deliver a pending machine timer/software interrupt.
   *
   * The interpreter takes synchronous traps itself; asynchronous ones are the
   * machine's job because they can only be observed between instruction chunks.
   * Delegation (medeleg/mideleg) and S-mode delivery land with the MMU work in
   * Phase 1 - M-mode is enough for the SMP spike, where an IPI wakes a worker.
   */
  deliverInterrupts(): boolean {
    const mip = this.cpu.readCsr(CSR.mip) | 0;
    if (!mip) return false;
    const mie = this.cpu.readCsr(CSR.mie) | 0;
    const mstatus = this.cpu.readCsr(CSR.mstatus) | 0;
    if (!(mstatus & (1 << 3))) return false; // MIE
    const enabled = mip & mie;
    if (!enabled) return false;
    // RISC-V interrupt priority: MEI > MSI > MTI.
    let cause = -1;
    if (enabled & (1 << 11)) cause = 11;
    else if (enabled & (1 << 3)) cause = 3;
    else if (enabled & (1 << 7)) cause = 7;
    if (cause < 0) return false;

    this.cpu.writeCsr(CSR.mepc, this.cpu.pc);
    this.cpu.writeCsr(CSR.mcause, 0x80000000 | cause | 0);
    this.cpu.writeCsr(CSR.mtval, 0);
    this.cpu.writeCsr(CSR.mip, mip & ~(1 << cause));
    // Trap entry clears MIE and remembers it in MPIE.
    this.cpu.writeCsr(CSR.mstatus, (mstatus & ~(1 << 3)) | ((mstatus & (1 << 3)) << 4) | 0);
    const mtvec = this.cpu.readCsr(CSR.mtvec) >>> 0;
    this.cpu.pc = (mtvec & ~3) >>> 0; // direct mode; vectored mode is Phase 1
    this.engine.invalidateAll('interrupt');
    return true;
  }

  /** Update mip from the CLINT. Called by `run()` and by tests. */
  refreshInterruptState(): void {
    let mip = this.cpu.readCsr(CSR.mip) | 0;
    const timer = this.clint.timerInterruptPending(this.cpu.hartId);
    const soft = this.clint.softwareInterruptPending(this.cpu.hartId);
    mip = timer ? mip | (1 << 7) : mip & ~(1 << 7);
    mip = soft ? mip | (1 << 3) : mip & ~(1 << 3);
    this.cpu.writeCsr(CSR.mip, mip);
  }

  /**
   * Coordinated physical host/DMA write. With SMP, call from a worker because
   * contention may block in Atomics.wait. Raw memory views bypass this contract.
   */
  writeHostBytes(address: number, data: Uint8Array): void {
    const offset = this.mem.ramOffset(address);
    if (offset < 0 || data.byteLength > this.mem.ramSize - offset)
      throw new RangeError('host write outside guest RAM');
    if (data.byteLength === 0) return;
    const bytes = new Uint8Array(data);
    this.smp?.beginWrite();
    try {
      this.mem.writeBytes(address, bytes);
    } finally {
      this.smp?.endWrite(address, bytes.byteLength);
    }
    // SMP does not execute generated code; for uniprocessor host writes, discard stale code.
    this.engine.invalidateAll('host memory write');
  }

  // -- MachinePort ----------------------------------------------------------

  translate(kind: AccessKind, va: number): TranslateResult {
    return this.mmu.translate(va, kind);
  }

  onWriteBegin(hart: number): void {
    void hart;
    this.smp?.beginWrite();
  }

  onWriteEnd(hart: number, addr: number, size: number): void {
    void hart;
    this.smp?.endWrite(addr, size);
  }

  onLr(hart: number, addr: number, index: number): number | null {
    return this.smp?.lr(hart, addr, this.mem.i32, index) ?? null;
  }

  onSc(hart: number, addr: number, value: number, index: number): boolean | null {
    return this.smp?.sc(hart, addr, value, this.mem.i32, index) ?? null;
  }

  onSatpWrite(value: number): void {
    // `satp` is a 32-bit CSR on RV32; the MMU keeps the full BigInt form for
    // the Sv39 expansion.
    this.mmu.setSatp(BigInt(value) & 0xffff_ffffn);
    this.engine.invalidateAll('satp');
  }

  onFenceI(): void {
    this.engine.invalidateAll('fence.i');
  }

  onSfenceVma(address: number | null, asid: number | null): void {
    void asid; // The TLB is flushed on every satp write; ASID-specific flushes may over-flush.
    if (address === null) this.mmu.invalidateAll();
    else this.mmu.invalidateVpn(address);
    this.engine.invalidateAll('sfence.vma');
  }

  /** Physical PTE read for the page-table walker. */
  private readPte(pa: number, size: 4 | 8): bigint | null {
    const off = this.mem.ramOffset(pa >>> 0);
    if (off < 0 || off + size > this.mem.ramSize) return null;
    if (size === 4) return BigInt(this.mem.view.getUint32(off, true));
    const lo = BigInt(this.mem.view.getUint32(off, true));
    const hi = BigInt(this.mem.view.getUint32(off + 4, true));
    return lo | (hi << 32n);
  }

  onSyscall(cpu: CpuState): void {
    const nr = cpu.reg(17) >>> 0; // a7
    const a0 = cpu.reg(10);
    const a1 = cpu.reg(11);
    const a2 = cpu.reg(12);
    switch (nr) {
      case SYS.write: {
        const fd = a0;
        if (fd !== 1 && fd !== 2) {
          cpu.setReg(10, EBADF);
          return;
        }
        const buf = a1 >>> 0;
        const count = a2 >>> 0;
        const offset = this.mem.ramOffset(buf);
        const written = offset < 0 ? 0 : Math.min(count, MAX_SYSCALL_IO, this.mem.ramSize - offset);
        for (let i = 0; i < written; i++) this.uart.write(0, 1, this.mem.u8[offset + i]!);
        cpu.setReg(10, written);
        return;
      }
      case SYS.read: {
        if (a0 !== 0) {
          cpu.setReg(10, EBADF);
          return;
        }
        const buf = a1 >>> 0;
        const count = a2 >>> 0;
        const offset = this.mem.ramOffset(buf);
        const n =
          offset < 0 ? 0 : Math.min(count, MAX_SYSCALL_IO, this.uart.pendingInput, this.mem.ramSize - offset);
        if (n > 0) {
          const bytes = new Uint8Array(n);
          for (let i = 0; i < n; i++) bytes[i] = this.uart.read(0, 1) & 0xff;
          this.writeHostBytes(buf, bytes);
        }
        cpu.setReg(10, n);
        return;
      }
      case SYS.exit:
      case SYS.exit_group:
        cpu.stop = 'exit';
        cpu.exitCode = a0 | 0;
        return;
      case SYS.brk: {
        const want = a0 >>> 0;
        if (want === 0) {
          cpu.setReg(10, this.heapEnd);
          return;
        }
        const limit = (this.mem.ramBase + this.mem.ramSize) >>> 0;
        if (want < this.heapBase || want > limit) {
          cpu.setReg(10, this.heapEnd);
          return;
        }
        this.heapEnd = want;
        cpu.setReg(10, this.heapEnd);
        return;
      }
      case WNX_SYS.report: {
        const name = this.readString(a0 >>> 0);
        this.reports.push({ name, value: a1 | 0, atInstruction: cpu.instret });
        cpu.setReg(10, 0);
        return;
      }
      case WNX_SYS.mark:
        this.marks.push({ name: this.readString(a0 >>> 0), atInstruction: cpu.instret });
        cpu.setReg(10, 0);
        return;
      case WNX_SYS.poweroff:
        cpu.stop = 'exit';
        cpu.exitCode = a0 | 0;
        return;
      default:
        // Unimplemented: report -ENOSYS rather than trapping, so a benchmark
        // that probes for a feature keeps running.
        cpu.setReg(10, -38);
        return;
    }
  }

  onMMIORead(cpu: CpuState, addr: number, size: number): number {
    this.mmioReads++;
    const value = this.bus.read(addr >>> 0, size);
    if (value === null) {
      this.trap(cpu, CAUSE.LOAD_ACCESS_FAULT, addr >>> 0);
      return 0;
    }
    return value;
  }

  onMMIOWrite(cpu: CpuState, addr: number, size: number, value: number): void {
    this.mmioWrites++;
    if (!this.bus.write(addr >>> 0, size, value)) {
      this.trap(cpu, CAUSE.STORE_ACCESS_FAULT, addr >>> 0);
    }
  }

  /**
   * WFI: park the vCPU on `Atomics.wait` instead of spinning or stopping
   * (ROADMAP §5 Spike B: "Atomics.wait for idle (no spin)").
   *
   * The wait is sliced at `MAX_PARK_SLICE_MS` so a deadline shortened by
   * another hart is noticed even if its wake notification is missed, and it
   * returns `false` (vCPU stops with reason `idle`) exactly when there is no
   * wake source at all: no armed timer and no SMP channel to be notified on.
   * `Atomics.wait` is unavailable on a non-isolated browser main thread, which
   * falls back to the same stop.
   */
  /**
   * A real fence. On a single-threaded machine there is nothing to order
   * against, so this is free. With shared memory it becomes a sequentially
   * consistent RMW on a private cell: on x86 that is a LOCK-prefixed add (a
   * full hardware fence) and on ARM a release+acquire pair - either way the
   * guest's prior accesses are ordered before its subsequent ones, which is
   * what FENCE RW,RW promises under RVWMO.
   */
  onFence(): void {
    if (!this.mem.shared) return;
    if (!this.fenceCell) this.fenceCell = new Int32Array(new SharedArrayBuffer(16));
    Atomics.add(this.fenceCell, 0, 0);
  }

  onIdle(cpu: CpuState): boolean {
    this.refreshInterruptState();
    if (cpu.readCsr(CSR.mip) & cpu.readCsr(CSR.mie)) {
      this.deliverInterrupts();
      return true;
    }
    const park = this.parkCell(cpu.hartId);
    if (!park) return false;
    let expected = park.expected;
    for (;;) {
      const slice = this.parkSliceMs(cpu.hartId);
      if (slice === null) return false;
      if (slice > 0) {
        let verdict: 'ok' | 'timed-out' | 'not-equal';
        try {
          verdict = Atomics.wait(park.cell, 0, expected, slice);
        } catch {
          return false; // Atomics.wait blocked (main thread without SAB)
        }
        expected = Atomics.load(park.cell, 0);
        if (verdict === 'not-equal') {
          // A notification flipped the gate: an IPI, or another hart moving
          // our deadline. Recompute and keep sleeping unless an interrupt is
          // actually taken - the guest only resumes past WFI when the trap is
          // delivered (or its own deadline fires with the source masked).
          this.clint.tick(this.nowNs());
          this.refreshInterruptState();
          if (cpu.readCsr(CSR.mip) & cpu.readCsr(CSR.mie)) {
            this.deliverInterrupts();
            return true;
          }
          continue;
        }
      }
      this.clint.tick(this.nowNs());
      this.refreshInterruptState();
      if (cpu.readCsr(CSR.mip) & cpu.readCsr(CSR.mie)) {
        this.deliverInterrupts();
        return true;
      }
      if (slice === 0) return true; // deadline passed but the source is masked
    }
  }

  /** Wake a parked vCPU (IPI or a changed timer deadline). */
  private wakeHart(hart: number): void {
    if (!this.smp || hart === this.cpu.hartId) return;
    try {
      this.smp.wake(hart);
    } catch {
      /* A malformed hart id is not worth crashing the writer. */
    }
  }

  /**
   * The cell this vCPU parks on: the channel gate when SMP can notify it, a
   * private SharedArrayBuffer otherwise (timer deadlines only). Returns null
   * when no cell can exist here.
   */
  private parkCell(hart: number): { cell: Int32Array; expected: number } | null {
    if (this.smp) return this.smp.gateCell(hart);
    try {
      if (!this.idleCell) this.idleCell = new Int32Array(new SharedArrayBuffer(4));
    } catch {
      return null; // SharedArrayBuffer unavailable (no cross-origin isolation)
    }
    return { cell: this.idleCell, expected: Atomics.load(this.idleCell, 0) };
  }

  /** How long to sleep before re-checking; null when there is nothing to wait for. */
  private parkSliceMs(hart: number): number | null {
    const until = this.clint.timeUntilDeadlineNs(hart);
    if (until === null) return this.smp ? MAX_PARK_SLICE_MS : null;
    return Math.min(MAX_PARK_SLICE_MS, Math.ceil(Number(until) / 1e6));
  }

  private trap(cpu: CpuState, cause: number, tval: number): void {
    cpu.cause = cause;
    cpu.tval = tval;
    cpu.writeCsr(CSR.mepc, cpu.pc);
    cpu.writeCsr(CSR.mcause, cause);
    cpu.writeCsr(CSR.mtval, tval);
    const mtvec = cpu.readCsr(CSR.mtvec) >>> 0;
    if (mtvec === 0) {
      // No handler installed: this is a fatal fault for the spike.
      cpu.stop = 'trap';
      return;
    }
    cpu.pc = (mtvec & ~3) >>> 0;
    this.engine.invalidateAll('trap');
  }

  private readString(addr: number, max = 256): string {
    const off = this.mem.ramOffset(addr >>> 0);
    if (off < 0) return '';
    let out = '';
    for (let i = 0; i < max; i++) {
      const b = this.mem.u8[off + i];
      if (!b) break;
      out += String.fromCharCode(b);
    }
    return out;
  }

  // -- metrics --------------------------------------------------------------

  stats(): MachineStats {
    const jit: EngineStats = this.engine.stats;
    return {
      instructions: this.cpu.instret,
      jitInstructions: jit.jitInstructions,
      interpInstructions: jit.interpInstructions + this.directInterpInstructions,
      regionsCompiled: jit.regionsCompiled,
      blocksCompiled: jit.blocksCompiled,
      wasmBytes: jit.wasmBytes,
      compileMs: jit.compileMs,
      instantiateMs: jit.instantiateMs,
      cacheHits: jit.cacheHits,
      hostExits: jit.hostExits,
      syscalls: jit.syscalls,
      mmioReads: this.mmioReads,
      mmioWrites: this.mmioWrites,
      traps: jit.wasmTraps,
      tierDowns: jit.tierDowns,
      wallMs: this.lastRunMs,
      ips: this.lastRunMs > 0 ? (this.lastRunInstructions / this.lastRunMs) * 1000 : 0,
    };
  }

  /** Devices, for tests and for the host's device bridge. */
  devices(): readonly Device[] {
    return this.bus.all;
  }
}

/** Convenience: a machine whose console is captured as a string. */
export function headlessMachine(opts: MachineOptions = {}): { machine: Machine; sink: StringUartSink } {
  const sink = new StringUartSink();
  return { machine: new Machine({ ...opts, uartSink: sink }), sink };
}

export { UART_BASE };
