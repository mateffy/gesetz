import { defineConfig } from 'tsdown';

/**
 * @gesetz/core — standard build plus the ./reporters subpath export.
 *
 * The root workspace config builds src/index.ts → dist/index.js; this
 * per-package config adds src/reporters/index.ts, which tsdown emits as
 * dist/reporters/index.js (it preserves the entry's directory). The
 * `exports["./reporters"]` entry in package.json points at that exact path —
 * the two must stay in sync, which `pnpm publint` verifies in CI.
 *
 * `vitest` and `bun:test` are externalized: they are runtime-provided test
 * runners imported dynamically by the defineQualityTestsVitest /
 * defineQualityTestsBunTest helpers. They must not be bundled — consumers
 * provide them when they opt into those helpers.
 */
export default defineConfig({
  entry: ['src/index.ts', 'src/reporters/index.ts'],
  format: ['esm'],
  dts: true,
  // Clean: chunk names are content hashes, so a build over an old dist leaves the
  // old chunks beside the new ones, and they were published (3.0.0-rc.8 shipped 71).
  clean: true,
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
  external: ['vitest', 'bun:test'],
});
