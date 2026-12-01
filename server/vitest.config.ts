import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    // beforeAll may wait up to 15s for Redis/Postgres containers that are still booting.
    hookTimeout: 30_000,
    // Integration suites share one Redis/Postgres; run files sequentially to keep them isolated.
    fileParallelism: false,
  },
});
