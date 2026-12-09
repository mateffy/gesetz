import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Every test run gets its own cache directory and records no run: tests must
    // not write to the developer's cache or run store, nor contend for them.
    setupFiles: ['tests/setup-isolation.ts'],
  },
});
