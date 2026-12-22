import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@wasmnux/core': `${root}core/src/index.ts`,
      '@wasmnux/host': `${root}host/src/index.ts`,
      '@wasmnux/relay': `${root}relay/src/index.ts`,
      '@wasmnux/bench': `${root}benchmarks/src/index.ts`,
    },
  },
  test: {
    include: [
      'core/test/**/*.test.ts',
      'host/test/**/*.test.ts',
      'relay/test/**/*.test.ts',
      'benchmarks/test/**/*.test.ts',
      'web/test/**/*.test.ts',
    ],
    // The SMP litmus/worker tests need real threads; keep them off the fake-timer path.
    // pool 'forks' (not 'threads'): core/test/idle.test.ts asserts on
    // process.cpuUsage(), which is process-wide — with the threads pool every
    // test file shares one process and sibling files' CPU inflates the parked-
    // run measurement (seen on CI, where overlap is heavier). Forks give each
    // file its own process; worker_threads still work inside a fork.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    reporters: ['default'],
  },
});
