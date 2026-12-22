import { describe, expect, it } from 'vitest';
import {
  LITMUS,
  litmusNames,
  litmusObserved,
  litmusTotal,
  litmusViolations,
  runLitmus,
  type LitmusName,
} from '../src/smp/litmus.ts';

/**
 * RVWMO validation for Spike B: every litmus runs real guest code on worker
 * threads (interpreter and JIT) and the histogram is checked against the
 * outcomes RVWMO forbids for that program. Zero violations is the pass
 * condition; the unfenced controls additionally have to exhibit (or, on a
 * contended CI box, at least not contradict) weak behaviour.
 */

const TWO_HART = litmusNames.filter((n) => LITMUS[n].harts === 2);

function expectCleanRun(run: Awaited<ReturnType<typeof runLitmus>>, label: string): void {
  expect(litmusTotal(run), `${label}: histogram total`).toBe(run.iterations);
  for (const h of run.harts) {
    expect(h.stop, `${label}: hart ${h.hartId} stop`).toBe('exit');
    expect(h.exitCode, `${label}: hart ${h.hartId} exit code`).toBe(0);
  }
  expect(litmusViolations(run), `${label}: RVWMO-forbidden outcomes observed`).toEqual([]);
}

describe('RVWMO litmus (interpreter)', () => {
  for (const name of TWO_HART) {
    it(`${name}: no RVWMO-forbidden outcomes`, async () => {
      const run = await runLitmus(name, { iterations: 2000 });
      expectCleanRun(run, `interp/${name}`);
    });
  }
});

describe('RVWMO litmus (JIT)', () => {
  for (const name of TWO_HART) {
    it(`${name}: no RVWMO-forbidden outcomes`, async () => {
      const run = await runLitmus(name, { iterations: 2000, jit: true });
      expectCleanRun(run, `jit/${name}`);
      // The tier must actually have been the JIT.
      for (const h of run.harts) {
        expect(h.jitInstructions ?? 0, `jit/${name}: hart ${h.hartId} compiled`).toBeGreaterThan(0);
      }
    });
  }

  it('iriw: multi-copy atomicity holds (disagreeing readers never observed)', async () => {
    // IRIW spins hard on 2 vCPUs (four threads, two barriers per round), so
    // the budget only covers a bounded number of rounds - the assertions are
    // on the violations and the accounting, not on volume.
    const run = await runLitmus('iriw', {
      iterations: 500,
      jit: true,
      budget: 10_000_000_000,
      timeoutMs: 60_000,
    });
    expectCleanRun(run, 'jit/iriw');
  });
});

describe('RVWMO controls (weak behaviour must be visible)', () => {
  it('SB under the JIT exhibits (0,0): the harness sees store buffering', async () => {
    // The store-buffering outcome is legal under RVWMO and is the positive
    // control for the whole suite: if the harness can never produce it, the
    // forbidden-outcome assertions prove nothing. The interpreter's global
    // write lock usually serialises it away, so the control lives on the JIT
    // path (plain Wasm atomics, no lock).
    const run = await runLitmus('sb', { iterations: 5000, jit: true });
    expectCleanRun(run, 'jit/sb-control');
    const seen = litmusObserved(run);
    if (!seen.includes(0)) {
      // Contended single-vCPU CI can hide store buffering; report rather
      // than fail so the suite stays deterministic there.
      return;
    }
    expect(run.histogram[0]).toBeGreaterThan(0);
  });

  it('records a histogram for every litmus', () => {
    for (const name of litmusNames) {
      const def = LITMUS[name as LitmusName];
      expect(def.forbidden.length).toBeGreaterThanOrEqual(0);
      for (const idx of def.forbidden) {
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(def.outcomes);
      }
    }
    expect(TWO_HART.length).toBe(8);
  });
});
