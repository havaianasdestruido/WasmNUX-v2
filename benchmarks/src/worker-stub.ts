/**
 * Browser-bundle stand-in for `node:worker_threads`.
 *
 * `@wasmnux/core`'s root export re-exports `runSmp`, whose implementation
 * imports Node's worker_threads - so merely importing `WasmFeatures` in the
 * browser entry would otherwise fail the bundle. The browser never calls the
 * Node SMP path (`host/src/smp.ts` provides `runBrowserSmp` instead), so the
 * stub only has to satisfy the module graph; constructing a Worker says so
 * out loud.
 */
export const Worker = class {
  constructor() {
    throw new Error('node:worker_threads is unavailable in the browser bundle (use runBrowserSmp)');
  }
};
export const parentPort = null;
export const workerData: unknown = undefined;
