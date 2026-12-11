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
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { lockfilePackageManager } from './init/detect';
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

/**
 * A package the config (or a module it loads) imports and the project does not
 * have: `gesetz.config.ts uses @gesetz/command, which isn't installed in this
 * project: add it with pnpm add -D @gesetz/command`.
 */
export class ConfigModuleMissingError extends Error {
  readonly _tag = 'ConfigModuleMissingError';
  constructor(
    readonly importer: string,
    readonly packageName: string,
    readonly packageManager: string,
  ) {
    super(
      `${importer} uses ${packageName}, which isn't installed in this project: ` +
        `add it with ${packageManager} add -D ${packageName}`,
    );
  }
}

/**
 * The packages the running gesetz provides to a config, whatever the project
 * has installed: `gesetz` and `@gesetz/core` are this gesetz's own core. A
 * config's `import { defineConfig } from 'gesetz'` needs nothing installed, and
 * an adapter the project installs (`@gesetz/command`, `@gesetz/oxlint`) runs on
 * the same core as the CLI that loads it, never a second copy. Only the
 * adapters a config imports are the project's to install.
 */
export const PROVIDED_PACKAGES = ['gesetz', '@gesetz/core', '@gesetz/core/reporters'] as const;

/** Where each of `PROVIDED_PACKAGES` is, for this gesetz: the loader's aliases. */
export function providedModules(
  resolve: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): Record<string, string> {
  const core = fileURLToPath(resolve('@gesetz/core'));
  return {
    gesetz: core,
    '@gesetz/core': core,
    '@gesetz/core/reporters': fileURLToPath(resolve('@gesetz/core/reporters')),
  };
}

/** The package a bare specifier names: `@scope/name` or `name`, without a subpath. */
function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

/**
 * A failed import that is a package the project has not installed, imported by
 * the config or one of the project's own modules, as the error that says what
 * to add and how. Anything else (a syntax error, a package's own broken
 * install) is undefined.
 */
export function missingModuleOf(
  error: unknown,
  configPath: string,
): ConfigModuleMissingError | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, message, requireStack } = error as {
    code?: unknown;
    message?: unknown;
    requireStack?: unknown;
  };
  if (code !== 'MODULE_NOT_FOUND' || typeof message !== 'string') return undefined;
  const specifier = /^Cannot find module '([^']+)'/.exec(message)?.[1];
  if (specifier === undefined || specifier.startsWith('.') || nodePath.isAbsolute(specifier)) {
    return undefined;
  }
  const importer =
    Array.isArray(requireStack) && typeof requireStack[0] === 'string'
      ? requireStack[0]
      : configPath;
  if (importer.split(nodePath.sep).includes('node_modules')) return undefined;
  const base = nodePath.dirname(configPath);
  return new ConfigModuleMissingError(
    nodePath.relative(base, importer),
    packageNameOf(specifier),
    lockfilePackageManager(base),
  );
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
    .filter(
      (path) => nodePath.isAbsolute(path) && !path.split(nodePath.sep).includes('node_modules'),
    )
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
): Effect.Effect<ResolvedConfig, ConfigNotFoundError | ConfigModuleMissingError> {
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
    // Resolved from the config: a package it imports is the project's (or one
    // of the provided ones), never one that happens to sit beside this gesetz.
    const jiti = createJiti(resolvedConfigPath, {
      // Force jiti to transpile TypeScript itself rather than delegating to
      // Node's native (experimental) TS support. Node 22+ strips types only
      // for files in a `"type": "module"` package or with `.mts`/`.mjs` — a
      // consumer project with a CJS package.json and `gesetz.config.ts`
      // would otherwise fail to load. Disabling `tryNative` gives consistent
      // behavior across Node versions and package configurations.
      tryNative: false,
      // The config, its helpers and the adapters it imports get this gesetz's own
      // core, so nothing but the adapters needs installing in the project.
      alias: providedModules(),
    });
    const mod = (yield* Effect.tryPromise({
      try: () => jiti.import(resolvedConfigPath),
      catch: (e) =>
        missingModuleOf(e, resolvedConfigPath) ??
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
    const config = overrides?.projectRootOverride === true ? { ...loaded, projectRoot } : loaded;
    if (overrides?.changedSince !== undefined) {
      return { ...config, changedSince: overrides.changedSince };
    }

    return config;
  });
}
