/**
 * Control-flow recovery for the JIT (Spike A).
 *
 * Guest code is a flat image in RAM; before anything can be translated we need
 * basic blocks and regions. This module implements:
 *
 *  - block discovery by traversal from an entry pc, truncating a block whenever
 *    a branch target lands in the middle of it;
 *  - region formation (ADR-0003): a region is a set of blocks compiled into one
 *    Wasm function with a `br_table` dispatch ladder, bounded by
 *    `maxRegionBlocks` / `maxRegionInsns`;
 *  - loop-header detection, used by region metadata and optimization.
 *    Budget checks are emitted for every block, including acyclic blocks.
 */

import { decode, type Decoded } from '../cpu/encoding.ts';
import type { GuestMemory } from '../machine/memory.ts';

export type BlockExit =
  | { kind: 'fall'; next: number }
  | { kind: 'branch'; taken: number; notTaken: number }
  | { kind: 'jump'; target: number }
  /** jalr / ret: the target is only known at runtime. */
  | { kind: 'indirect'; link: number }
  /** ecall, ebreak, wfi, csr, fence.i, illegal or "ran off the end": leave to the host. */
  | { kind: 'host'; pc: number };

export interface BasicBlock {
  /** Guest pc of the first instruction. */
  start: number;
  /** Instruction words, in order. */
  words: number[];
  /** Decoded forms, parallel to `words` (so the translator never re-decodes). */
  insns: Decoded[];
  exit: BlockExit;
  /** Execution counter used by the tiering heuristic (ADR-0002). */
  heat: number;
  /** True when some backward edge targets this block. */
  isLoopHeader: boolean;
  /** Region this block was compiled into, or -1. */
  region: number;
  /** Index of the block inside its region. */
  localIndex: number;
}

export interface Region {
  /** Guest pc of the region entry block. */
  entry: number;
  blocks: BasicBlock[];
  /** Total instruction count; used for budget accounting and code-size metrics. */
  insnCount: number;
  /** Successor addresses reachable from this region that were not absorbed. */
  externalTargets: number[];
}

export interface CfgOptions {
  /** Stop scanning after this many blocks. */
  maxBlocks?: number;
  /** Stop scanning a block after this many instructions (safety valve). */
  maxBlockInsns?: number;
  /**
   * Guest pcs that must never be translated: an access that repeatedly faults
   * (MMIO polling, an unmapped probe) is learned at runtime and recorded here so
   * the next translation ends the block *before* it and the host single-steps
   * it. Everything else in the loop stays compiled, which is what keeps a UART
   * or CLINT polling loop fast instead of ping-ponging into the interpreter.
   */
  slowPcs?: ReadonlySet<number>;
  /** End blocks before every load/store/AMO so SMP reservations stay coherent. */
  hostMemory?: boolean;
}

export const DEFAULT_MAX_BLOCK_INSNS = 512;

/**
 * Compact 1-indexed AVL tree over unsigned 32-bit block start addresses (`0` is
 * the empty sentinel). Because discovered basic blocks are pairwise disjoint and
 * splitting only shrinks a block's end, at most one existing block — the unique
 * predecessor `max { otherStart < start }` — can ever contain `start`.
 */
class BlockStartTree {
  private keys = new Uint32Array(64);
  private left = new Int32Array(64);
  private right = new Int32Array(64);
  private height = new Uint8Array(64);
  private root = 0;
  private count = 0;

  insert(key: number): void {
    if (this.count + 1 >= this.keys.length) this.grow();
    this.root = this.insertAt(this.root, key >>> 0);
  }

  /** Largest stored key strictly less than `key`, or `-1` when none exists. */
  predecessor(key: number): number {
    const target = key >>> 0;
    let u = this.root;
    let best = -1;
    while (u !== 0) {
      const k = this.keys[u]!;
      if (k < target) {
        best = k;
        u = this.right[u]!;
      } else {
        u = this.left[u]!;
      }
    }
    return best;
  }

  private grow(): void {
    const nextCap = this.keys.length * 2;
    const keys = new Uint32Array(nextCap);
    const left = new Int32Array(nextCap);
    const right = new Int32Array(nextCap);
    const height = new Uint8Array(nextCap);
    keys.set(this.keys);
    left.set(this.left);
    right.set(this.right);
    height.set(this.height);
    this.keys = keys;
    this.left = left;
    this.right = right;
    this.height = height;
  }

  private update(u: number): void {
    const hl = this.height[this.left[u]!]!;
    const hr = this.height[this.right[u]!]!;
    this.height[u] = (hl > hr ? hl : hr) + 1;
  }

  private rotateRight(y: number): number {
    const x = this.left[y]!;
    this.left[y] = this.right[x]!;
    this.right[x] = y;
    this.update(y);
    this.update(x);
    return x;
  }

  private rotateLeft(x: number): number {
    const y = this.right[x]!;
    this.right[x] = this.left[y]!;
    this.left[y] = x;
    this.update(x);
    this.update(y);
    return y;
  }

  private rebalance(u: number): number {
    this.update(u);
    const bf = this.height[this.left[u]!]! - this.height[this.right[u]!]!;
    if (bf > 1) {
      const l = this.left[u]!;
      if (this.height[this.left[l]!]! < this.height[this.right[l]!]!) this.left[u] = this.rotateLeft(l);
      return this.rotateRight(u);
    }
    if (bf < -1) {
      const r = this.right[u]!;
      if (this.height[this.right[r]!]! < this.height[this.left[r]!]!) this.right[u] = this.rotateRight(r);
      return this.rotateLeft(u);
    }
    return u;
  }

  private insertAt(u: number, key: number): number {
    if (u === 0) {
      const id = ++this.count;
      this.keys[id] = key;
      this.left[id] = 0;
      this.right[id] = 0;
      this.height[id] = 1;
      return id;
    }
    const cur = this.keys[u]!;
    if (key < cur) {
      const next = this.insertAt(this.left[u]!, key);
      this.left[u] = next;
    } else if (key > cur) {
      const next = this.insertAt(this.right[u]!, key);
      this.right[u] = next;
    } else {
      return u;
    }
    return this.rebalance(u);
  }
}

/**
 * Discover basic blocks reachable from `entry`.
 *
 * Scanning stops at unmapped addresses, at host-exit instructions and at the
 * configured limits. Blocks that a jump lands inside of are truncated so every
 * block starts at a real control-flow target.
 */
export function buildCfg(mem: GuestMemory, entry: number, opts: CfgOptions = {}): Map<number, BasicBlock> {
  const maxBlocks = opts.maxBlocks ?? 4096;
  const maxBlockInsns = opts.maxBlockInsns ?? DEFAULT_MAX_BLOCK_INSNS;
  const blocks = new Map<number, BasicBlock>();
  const starts = new BlockStartTree();
  const cappedStarts = new Set<number>();
  const entryPc = entry >>> 0;
  const queue: number[] = [entryPc];
  const queued = new Set<number>([entryPc]);
  let qHead = 0;

  while (qHead < queue.length && blocks.size < maxBlocks) {
    const start = queue[qHead++]! >>> 0;
    if (blocks.has(start)) continue;
    const startOff = mem.ramOffset(start);
    if ((start & 3) !== 0 || startOff < 0 || startOff + 4 > mem.ramSize) continue;

    // Disjoint-interval invariant: only the immediate predecessor can contain `start`.
    let block: BasicBlock | null = null;
    const predStart = starts.predecessor(start);
    if (predStart >= 0) {
      const pred = blocks.get(predStart)!;
      const end = (predStart + pred.words.length * 4) >>> 0;
      if (start < end) {
        const split = splitBlock(pred, (start - predStart) >>> 2, start, cappedStarts);
        block = split.wasCapped
          ? scanBlock(
              mem,
              start,
              maxBlockInsns,
              opts.slowPcs,
              opts.hostMemory ?? false,
              blocks,
              cappedStarts,
              split.tail.words,
              split.tail.insns,
            )
          : split.tail;
      }
    }
    if (!block) {
      block = scanBlock(
        mem,
        start,
        maxBlockInsns,
        opts.slowPcs,
        opts.hostMemory ?? false,
        blocks,
        cappedStarts,
      );
    }
    if (!block) continue;
    blocks.set(start, block);
    starts.insert(start);
    for (const t of successorsOf(block)) {
      const next = t >>> 0;
      if (!queued.has(next) && !blocks.has(next)) {
        queued.add(next);
        queue.push(next);
      }
    }
  }

  // Loop headers: blocks targeted by a backward edge.
  for (const [, b] of blocks) {
    for (const t of successorsOf(b)) {
      const target = blocks.get(t);
      if (target && t <= b.start) target.isLoopHeader = true;
    }
  }
  return blocks;
}

function scanBlock(
  mem: GuestMemory,
  start: number,
  maxInsns: number,
  slowPcs: ReadonlySet<number> | undefined,
  hostMemory: boolean,
  knownBlocks?: ReadonlyMap<number, BasicBlock>,
  cappedStarts?: Set<number>,
  seedWords?: number[],
  seedInsns?: Decoded[],
): BasicBlock | null {
  const words: number[] = seedWords ?? [];
  const insns: Decoded[] = seedInsns ?? [];
  let pc = ((start >>> 0) + words.length * 4) >>> 0;
  let exit: BlockExit | null = null;
  let stoppedEarly = false;

  for (let i = words.length; i < maxInsns; i++) {
    if (i > 0 && knownBlocks?.has(pc)) {
      exit = { kind: 'fall', next: pc };
      stoppedEarly = true;
      break;
    }
    const off = mem.ramOffset(pc);
    if (off < 0 || (off & 3) !== 0 || off + 4 > mem.ramSize) {
      stoppedEarly = true;
      break;
    }
    const word = mem.view.getUint32(off, true);
    const d = decode(word, pc);
    if (d.illegal || ((d.mnemonic === 'jal' || d.isBranch) && (d.target & 3) !== 0)) {
      // Leave the illegal word out: the interpreter traps on it.
      exit = { kind: 'host', pc };
      stoppedEarly = true;
      break;
    }
    // SMP generated stores cannot invalidate remote LR reservations. End the
    // block before every memory access and let the coordinated interpreter own it.
    if (hostMemory && d.touchesMemory) {
      exit = { kind: 'host', pc };
      stoppedEarly = true;
      break;
    }
    // CSR and FENCE.I stay in the interpreter. The block ends *before* them so
    // the host can single-step the instruction with exact semantics (including
    // flushing the code cache for self-modifying code).
    if (d.isSlowPath && d.mnemonic !== 'ecall' && d.mnemonic !== 'ebreak' && d.mnemonic !== 'wfi') {
      exit = { kind: 'host', pc };
      stoppedEarly = true;
      break;
    }
    // A pc the runtime learned to keep out of compiled code (see CfgOptions).
    if (slowPcs && slowPcs.has(pc)) {
      exit = { kind: 'host', pc };
      stoppedEarly = true;
      break;
    }
    words.push(word);
    insns.push(d);
    pc = (pc + 4) >>> 0;

    if (d.mnemonic === 'jal') {
      exit = { kind: 'jump', target: d.target };
      stoppedEarly = true;
      break;
    }
    if (d.mnemonic === 'jalr') {
      exit = { kind: 'indirect', link: pc };
      stoppedEarly = true;
      break;
    }
    if (d.isBranch) {
      exit = { kind: 'branch', taken: d.target, notTaken: pc };
      stoppedEarly = true;
      break;
    }
    if (d.isSlowPath) {
      // ecall / ebreak / wfi: the interpreter advances pc past them, so the host
      // resumes at `pc` (already incremented).
      exit = { kind: 'host', pc };
      stoppedEarly = true;
      break;
    }
  }
  if (!words.length) return null;
  if (!stoppedEarly && words.length === maxInsns) cappedStarts?.add(start >>> 0);
  if (!exit) exit = { kind: 'host', pc };

  return { start: start >>> 0, words, insns, exit, heat: 0, isLoopHeader: false, region: -1, localIndex: -1 };
}

/**
 * Truncate `block` in-place to its first `keep` instructions and return the
 * already-decoded suffix as the block starting at `splitPc`, avoiding re-decoding.
 */
function splitBlock(
  block: BasicBlock,
  keep: number,
  splitPc: number,
  cappedStarts: Set<number>,
): { tail: BasicBlock; wasCapped: boolean } {
  const tailWords = block.words.slice(keep);
  const tailInsns = block.insns.slice(keep);
  const prevExit = block.exit;
  const wasCapped = cappedStarts.delete(block.start);
  block.words.length = keep;
  block.insns.length = keep;
  block.exit = { kind: 'fall', next: splitPc };
  return {
    tail: {
      start: splitPc,
      words: tailWords,
      insns: tailInsns,
      exit: prevExit,
      heat: 0,
      isLoopHeader: false,
      region: -1,
      localIndex: -1,
    },
    wasCapped,
  };
}

export function successorsOf(block: BasicBlock): number[] {
  switch (block.exit.kind) {
    case 'fall':
      return [block.exit.next];
    case 'branch':
      return [block.exit.taken, block.exit.notTaken];
    case 'jump':
      return [block.exit.target];
    default:
      return [];
  }
}

export interface RegionOptions {
  maxRegionBlocks: number;
  maxRegionInsns: number;
  /** Refuse to steal blocks that are already compiled into another region. */
  skipAssigned?: boolean;
}

/**
 * Grow a region from `entry` by breadth-first absorption of successors.
 *
 * Region size matters twice over: it amortises module instantiation (ADR-0003)
 * and it keeps control flow inside Wasm instead of bouncing through the JS
 * dispatcher - the single largest overhead the spike measures.
 */
export function formRegion(
  blocks: Map<number, BasicBlock>,
  entry: number,
  opts: RegionOptions,
): Region | null {
  const start = blocks.get(entry >>> 0);
  if (!start) return null;
  const region: BasicBlock[] = [];
  const inRegion = new Set<number>();
  const queue: BasicBlock[] = [start];
  let qHead = 0;
  let insnCount = 0;

  while (qHead < queue.length && region.length < opts.maxRegionBlocks && insnCount < opts.maxRegionInsns) {
    const b = queue[qHead++]!;
    if (inRegion.has(b.start)) continue;
    if (opts.skipAssigned !== false && b.region >= 0 && b !== start) continue;
    inRegion.add(b.start);
    b.localIndex = region.length;
    region.push(b);
    insnCount += b.words.length;
    for (const succ of successorsOf(b)) {
      const sb = blocks.get(succ);
      if (sb && !inRegion.has(sb.start)) queue.push(sb);
    }
  }
  if (!region.length) return null;

  const external = new Set<number>();
  for (const b of region) {
    for (const succ of successorsOf(b)) {
      if (!inRegion.has(succ)) external.add(succ);
    }
  }
  return { entry: start.start, blocks: region, insnCount, externalTargets: [...external] };
}
