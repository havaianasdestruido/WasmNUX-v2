export interface RowDamage {
  y: number;
  rows: number;
}

export function checkedDamage(width: number, height: number, damage: RowDamage): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isSafeInteger(damage.y) ||
    !Number.isSafeInteger(damage.rows) ||
    damage.y < 0 ||
    damage.rows <= 0 ||
    damage.y > height - damage.rows
  ) {
    throw new RangeError('invalid display damage rectangle');
  }
}

/** Deterministic RGBA fixture; setup cost is deliberately outside scanout timing. */
export function fillFrame(frame: Uint8Array, width: number, height: number): void {
  if (frame.length !== width * height * 4) throw new RangeError('RGBA frame size mismatch');
  let state = 0x51f15eed;
  for (let i = 0; i < frame.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    frame[i] = state & 0xff;
    frame[i + 1] = (state >>> 8) & 0xff;
    frame[i + 2] = (state >>> 16) & 0xff;
    frame[i + 3] = 0xff;
  }
}

export function updateRows(frame: Uint8Array, width: number, damage: RowDamage, sequence: number): void {
  checkedDamage(width, frame.length / (width * 4), damage);
  const stride = width * 4;
  for (let y = damage.y; y < damage.y + damage.rows; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + x * 4;
      frame[offset] = (x + sequence * 17) & 0xff;
      frame[offset + 1] = (y + sequence * 29) & 0xff;
      frame[offset + 2] = (x ^ y ^ sequence) & 0xff;
      frame[offset + 3] = 0xff;
    }
  }
}

/** CPU reference presenter. It copies only changed damaged rows, not changed bytes. */
export class SoftwareDamagePresenter {
  private readonly previous: Uint8Array;
  readonly staging: Uint8Array;
  constructor(
    frame: Uint8Array,
    private readonly width: number,
    private readonly height: number,
  ) {
    this.previous = frame.slice();
    this.staging = frame.slice();
  }

  present(frame: Uint8Array, damage: RowDamage): { bytes: number; rows: number } {
    checkedDamage(this.width, this.height, damage);
    if (frame.length !== this.width * this.height * 4) throw new RangeError('RGBA frame size mismatch');
    const stride = this.width * 4;
    let bytes = 0;
    let rows = 0;
    for (let y = damage.y; y < damage.y + damage.rows; y++) {
      const start = y * stride;
      const end = start + stride;
      let changed = false;
      for (let i = start; i < end; i++) {
        if (frame[i] !== this.previous[i]) {
          changed = true;
          break;
        }
      }
      if (changed) {
        this.staging.set(frame.subarray(start, end), start);
        this.previous.set(frame.subarray(start, end), start);
        bytes += stride;
        rows++;
      }
    }
    return { bytes, rows };
  }

  verify(frame: Uint8Array): void {
    for (let i = 0; i < frame.length; i++) {
      if (this.staging[i] !== frame[i]) throw new Error(`software scanout mismatch at byte ${i}`);
    }
  }
}
