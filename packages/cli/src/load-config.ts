/**
 * Loads a `gesetz.config.ts` (or `.js`) from the project root, or an explicit path.
 *
 * The config file must default-export the result of `defineConfig()`.
 * When no config file is found, throws a descriptive error.
 */
import * as nodePath from 'node:path';
import * as nodeFs from 'node:fs';
import { Effect } from 'effect';
import { createHash } from 'node:crypto';
import { createJiti } from 'jiti';
import { gesetzVersion } from './version';
import type { ResolvedConfig } from '@gesetz/core';

const CONFIG_NAMES = [
  'gesetz.config.ts',
  'gesetz.config.js',
  'gesetz.config.mts',
  'gesetz.config.mjs',
];

export class ConfigNotFoundError extends Error {
  readonly _tag = 'ConfigNotFoundError';
  constructor(readonly projectRoot: string) {
    super(
      `No gesetz config found in ${projectRoot}.\n` +
        `Create a ${CONFIG_NAMES[0]} that default-exports defineConfig({ rules: [...] }).\n\n` +
        `Example:\n` +
        `  import { defineConfig, select } from '@gesetz/core';\n` +
        `  export default defineConfig({ rules: [] });`,
    );
  }
}

export interface LoadConfigOverrides {
  readonly changedSince?: string | undefined;
  readonly configPath?: string | undefined;
  /**
   * When true, `projectRoot` wins over whatever the config set for its own
   * `projectRoot`. Set this when the user passed `--project-root` explicitly:
   * the flag locates the config *and* names the tree to scan, so a config that
   * omits `projectRoot` (and therefore defaults to `process.cwd()`) must not
   * silently scan the wrong directory.
   */
  readonly projectRootOverride?: boolean | undefined;
}

/** Lockfiles: a dependency upgrade (a parser, a linter) changes answers without touching a source. */
const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb'];

/**
 * The configuration's code, as validity material for every cached result: the
 * config file, every module of the project it loaded (not `node_modules`), the
 * project's lockfile and this gesetz's version.
 *
 * A rule's fingerprint is its check functions' source text, which does not see a
 * helper module those functions call; this does. Hashing the files costs a few
 * milliseconds against a cache that otherwise serves a stale answer after an edit
 * to a rule's helper.
 */
export function codeFingerprintOf(
  configPath: string,
  loadedModules: readonly string[],
  projectRoot: string,
): string {
  const hash = createHash('sha256');
  hash.update(`gesetz:${gesetzVersion()}\0`);
  const modules = new Set([configPath, ...loadedModules]);
  const local = [...modules]
    .filter((path) => nodePath.isAbsolute(path) && !path.split(nodePath.sep).includes('node_modules'))
    .sort();
  for (const path of local) {
    hash.update(`${path}\0`);
    try {
      hash.update(nodeFs.readFileSync(path, 'latin1'));
    } catch {
      hash.update('\0missing');
    }
    hash.update('\0');
  }
  for (const name of LOCKFILES) {
    const path = nodePath.join(projectRoot, name);
    if (!nodeFs.existsSync(path)) continue;
    hash.update(`${name}\0`);
    hash.update(nodeFs.readFileSync(path, 'latin1'));
  }
  return hash.digest('hex').slice(0, 32);
}

export function loadConfig(
  projectRoot: string,
  overrides?: LoadConfigOverrides,
): Effect.Effect<ResolvedConfig, ConfigNotFoundError> {
  return Effect.gen(function* () {
    const resolvedConfigPath =
      overrides?.configPath !== undefined
        ? nodePath.resolve(overrides.configPath)
        : CONFIG_NAMES.map((name) => nodePath.join(projectRoot, name)).find((p) =>
            nodeFs.existsSync(p),
          );

    if (!resolvedConfigPath) {
      return yield* Effect.fail(new ConfigNotFoundError(projectRoot));
    }

    // jiti transpiles TypeScript config files on the fly so the CLI can load
    // `gesetz.config.ts` under plain Node (not just under Bun). It also handles
    // `.js`/`.mjs`/`.cjs`, so it's a strict superset of the native `import()`
    // we used before. The jiti instance is cheap to create; its filesystem
    // transpile cache lives in `node_modules/.cache/jiti`.
    const jiti = createJiti(import.meta.url, {
      // Force jiti to transpile TypeScript itself rather than delegating to
      // Node's native (experimental) TS support. Node 22+ strips types only
      // for files in a `"type": "module"` package or with `.mts`/`.mjs` — a
      // consumer project with a CJS package.json and `gesetz.config.ts`
      // would otherwise fail to load. Disabling `tryNative` gives consistent
      // behavior across Node versions and package configurations.
      tryNative: false,
    });
    const mod = (yield* Effect.tryPromise({
      try: () => jiti.import(resolvedConfigPath),
      catch: (e) =>
        new ConfigNotFoundError(
          `${projectRoot} (failed to import ${resolvedConfigPath}: ${String(e)})`,
        ),
    })) as { default?: unknown } & Record<string, unknown>;

    const raw = mod.default ?? mod;
    if (
      typeof raw !== 'object' ||
      raw === null ||
      !Array.isArray((raw as Record<string, unknown>).rules)
    ) {
      return yield* Effect.fail(
        new ConfigNotFoundError(
          `${projectRoot} (invalid config export in ${resolvedConfigPath} — expected { rules: [...] })`,
        ),
      );
    }
    const loaded: ResolvedConfig = {
      ...(raw as ResolvedConfig),
      codeFingerprint: codeFingerprintOf(
        resolvedConfigPath,
        Object.keys(jiti.cache ?? {}),
        overrides?.projectRootOverride === true ? projectRoot : (raw as ResolvedConfig).projectRoot,
      ),
    };

    // Apply CLI overrides
    const config =
      overrides?.projectRootOverride === true ? { ...loaded, projectRoot } : loaded;
    if (overrides?.changedSince !== undefined) {
      return { ...config, changedSince: overrides.changedSince };
    }

    return config;
  });
}
