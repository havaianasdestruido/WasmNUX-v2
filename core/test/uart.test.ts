import { describe, expect, it } from 'vitest';
import { assemble } from '../src/cpu/asm.ts';
import { StringUartSink, Uart } from '../src/devices/uart.ts';
import { Machine } from '../src/machine/machine.ts';

describe('Uart RX ring buffer', () => {
  it('handles empty, single-byte, DLAB, wraparound, and growth-while-wrapped identically to a FIFO', () => {
    const uart = new Uart(new StringUartSink());
    const ref: number[] = [];

    // Empty state
    expect(uart.pendingInput).toBe(0);
    expect(uart.rxInterrupt).toBe(false);
    expect(uart.read(5, 1) & 1).toBe(0);
    expect(uart.read(0, 1)).toBe(0);

    // Enable RX interrupt (IER bit 0)
    uart.write(1, 1, 1);

    // Advance head past 0, then trigger multiple capacity growths while wrapped (rxHead > 0)
    for (let i = 0; i < 40; i++) {
      const b = (i * 17 + 3) & 0xff;
      uart.pushInput(b);
      ref.push(b);
    }
    for (let i = 0; i < 30; i++) {
      expect(uart.read(0, 1)).toBe(ref.shift());
    }
    expect(uart.pendingInput).toBe(10);
    expect(uart.rxInterrupt).toBe(true);

    // Push 300 more bytes across wraparound + 64 -> 128 -> 256 -> 512 expansions
    for (let i = 0; i < 300; i++) {
      const b = (i * 73 + 257) & 0xff;
      uart.pushInput(b);
      ref.push(b);
    }
    uart.pushInputText('Hi\u00ff');
    for (const b of [0x48, 0x69, 0xff]) ref.push(b);

    // DLAB=1 reads DLL instead of consuming RX bytes
    uart.write(3, 1, 0x83);
    uart.write(0, 1, 0x2a);
    expect(uart.read(0, 1)).toBe(0x2a);
    expect(uart.pendingInput).toBe(ref.length);
    uart.write(3, 1, 0x03);

    while (ref.length > 0) {
      expect(uart.pendingInput).toBe(ref.length);
      expect(uart.read(5, 1) & 1).toBe(1);
      expect(uart.read(0, 1)).toBe(ref.shift());
    }

    expect(uart.pendingInput).toBe(0);
    expect(uart.rxInterrupt).toBe(false);
    expect(uart.read(5, 1) & 1).toBe(0);
    expect(uart.read(0, 1)).toBe(0);
  });

  it('delivers a full 64 KiB SYS.read buffer accurately in linear time', () => {
    const base = 0x80000000;
    const dst = base + 0x10000;
    const prog = assemble(
      `_start:\n  li a0, 0\n  li a1, ${dst}\n  li a2, 65536\n  li a7, 63\n  ecall\n  li a7, 93\n  ecall`,
      { base },
    );
    const expected = new Uint8Array(65536);
    for (let i = 0; i < expected.length; i++) expected[i] = (i * 31 + 7) & 0xff;

    const m = new Machine({ ramBytes: 1 << 20, ramBase: base, jit: false });
    m.load(prog.bytes, base);
    m.reset(base, base + 0x80000);
    for (let i = 0; i < expected.length; i++) m.uart.pushInput(expected[i]!);
    m.run(100);

    expect(m.uart.pendingInput).toBe(0);
    expect(m.mem.readBytes(dst, 65536)).toEqual(expected);
  });
});
