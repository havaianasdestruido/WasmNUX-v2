import { describe, expect, it } from 'vitest';
import { assemble } from '../src/cpu/asm.ts';
import { decode } from '../src/cpu/encoding.ts';
describe('fence encoding', () => {
  it('encodes bare fence as iorw,iorw', () => {
    const { bytes } = assemble('  fence\n', { base: 0x80000000 });
    const w = new DataView(bytes.buffer).getUint32(0, true);
    expect((w >>> 20) & 0xfff).toBe(0x0ff);
  });
  it('encodes fence rw,rw / w,w / r,r', () => {
    for (const [src, imm] of [
      ['fence rw, rw', 0x0cc],
      ['fence w, w', 0x088],
      ['fence r, r', 0x044],
    ] as const) {
      const { bytes } = assemble(`  ${src}\n`, { base: 0x80000000 });
      const w = new DataView(bytes.buffer).getUint32(0, true);
      expect((w >>> 20) & 0xfff, src).toBe(imm);
    }
  });
  it('round-trips through the decoder', () => {
    const { bytes } = assemble('  fence rw, rw\n', { base: 0x80000000 });
    const w = new DataView(bytes.buffer).getUint32(0, true);
    const d = decode(w);
    expect(d.mnemonic).toBe('fence');
    expect(d.illegal).toBeFalsy();
  });
});
