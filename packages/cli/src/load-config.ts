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
 * have: `gesetz.config.ts uses lodash, which isn't installed in this project:
 * add it with pnpm add -D lodash`. Never a package a host provides: see
 * `ConfigModuleNotProvidedError`.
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
 * A `@gesetz/*` package the config imports and the host that runs gesetz does
 * not provide (`GESETZ_PACKAGES_FROM`): a package that is not one of gesetz's,
 * or a host without it. The project cannot add it: under a host, gesetz's
 * packages are the host's, never the project's.
 */
export class ConfigModuleNotProvidedError extends Error {
  readonly _tag = 'ConfigModuleNotProvidedError';
  constructor(
    readonly importer: string,
    readonly packageName: string,
    readonly packagesFrom: string,
  ) {
    super(
      `${importer} uses ${packageName}, which the gesetz running it (${packagesFrom}) does not provide`,
    );
  }
}

/** A `GESETZ_PACKAGES_FROM` that names no folder of packages, or one that lacks a package it lists. */
export class PackagesFromError extends Error {
  readonly _tag = 'PackagesFromError';
}

/**
 * The packages the running gesetz provides to a config, whatever the project
 * has installed: `gesetz` and `@gesetz/core` are this gesetz's own core. A
 * config's `import { defineConfig } from 'gesetz'` needs nothing installed, and
 * every adapter runs on the same core as the CLI that loads it, never a second
 * copy.
 */
export const PROVIDED_PACKAGES = ['gesetz', '@gesetz/core', '@gesetz/core/reporters'] as const;

/**
 * The environment variable by which a host that runs gesetz (fabrik) provides
 * gesetz's packages: a folder whose `package.json` depends on the `@gesetz/*`
 * adapters. Set, every `@gesetz/*` import of a config, and of every adapter it
 * loads, resolves to the host's copy, whatever the project has installed; a
 * project then installs nothing of gesetz. Unset, adapters resolve from the
 * project. It is inherited by the file workers and a daemon this gesetz starts.
 */
export const PACKAGES_FROM_ENV = 'GESETZ_PACKAGES_FROM';

/** The scope of gesetz's packages: `gesetz` and `@gesetz/*`. */
export function isGesetzPackage(name: string): boolean {
  return name === 'gesetz' || name.startsWith('@gesetz/');
}

/** The file an `exports` target names for `import`: a path, or the `import` or `default` of a conditions object. */
function importTarget(target: unknown): string | undefined {
  if (typeof target === 'string') return target;
  if (typeof target !== 'object' || target === null) return undefined;
  const conditions = target as Record<string, unknown>;
  return importTarget(conditions['import'] ?? conditions['default']);
}

/** The folder of package `name` as Node finds it from `folder`: `node_modules/<name>` there or in a folder above. */
function packageFolderOf(folder: string, name: string): string | undefined {
  for (let at = folder; ; at = nodePath.dirname(at)) {
    const candidate = nodePath.join(at, 'node_modules', name);
    if (nodeFs.existsSync(nodePath.join(candidate, 'package.json'))) {
      return nodeFs.realpathSync(candidate);
    }
    if (nodePath.dirname(at) === at) return undefined;
  }
}

function manifestOf(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(nodeFs.readFileSync(path, 'utf8'));
  return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

/**
 * The `@gesetz/*` packages a host provides, as the loader's aliases: each
 * package the folder's `package.json` depends on, at every entry its `exports`
 * names (`@gesetz/command`, `@gesetz/cli/main`).
 */
export function hostModules(packagesFrom: string): Record<string, string> {
  const folder = nodePath.resolve(packagesFrom);
  const manifestPath = nodePath.join(folder, 'package.json');
  if (!nodeFs.existsSync(manifestPath)) {
    throw new PackagesFromError(
      `${PACKAGES_FROM_ENV} is ${packagesFrom}, which has no package.json naming gesetz's packages`,
    );
  }
  const dependencies = manifestOf(manifestPath)['dependencies'];
  const names = Object.keys(
    typeof dependencies === 'object' && dependencies !== null ? dependencies : {},
  ).filter((name) => name.startsWith('@gesetz/'));
  const aliases: Record<string, string> = {};
  for (const name of names) {
    const packageFolder = packageFolderOf(folder, name);
    if (packageFolder === undefined) {
      throw new PackagesFromError(
        `${PACKAGES_FROM_ENV} is ${packagesFrom}, which depends on ${name} but has it nowhere in its node_modules`,
      );
    }
    const manifest = manifestOf(nodePath.join(packageFolder, 'package.json'));
    const exportsField = manifest['exports'];
    const entries: [string, unknown][] =
      typeof exportsField === 'object' &&
      exportsField !== null &&
      Object.keys(exportsField).every((key) => key.startsWith('.'))
        ? Object.entries(exportsField)
        : [['.', exportsField]];
    for (const [subpath, target] of entries) {
      const file = importTarget(target);
      if (subpath.includes('*') || file === undefined) continue;
      aliases[`${name}${subpath.slice(1)}`] = nodePath.join(packageFolder, file);
    }
  }
  return aliases;
}

/**
 * The loader's aliases: the host's packages (`packagesFrom`, see
 * `PACKAGES_FROM_ENV`), then `PROVIDED_PACKAGES` as this gesetz's own core,
 * which no host replaces.
 */
export function providedModules(
  resolve: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
  packagesFrom?: string | undefined,
): Record<string, string> {
  const core = fileURLToPath(resolve('@gesetz/core'));
  return {
    ...(packagesFrom === undefined || packagesFrom === '' ? {} : hostModules(packagesFrom)),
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
 * A failed import that is a package the config or one of the project's own
 * modules imports and nobody provides, as the error that says so: under a host
 * (`packagesFrom`), a gesetz package is the host's to provide; any other is the
 * project's to install, and the error says how. Anything else (a syntax error, a
 * package's own broken install) is undefined.
 */
export function missingModuleOf(
  error: unknown,
  configPath: string,
  packagesFrom?: string | undefined,
): ConfigModuleMissingError | ConfigModuleNotProvidedError | undefined {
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
  const packageName = packageNameOf(specifier);
  if (packagesFrom !== undefined && packagesFrom !== '' && isGesetzPackage(packageName)) {
    return new ConfigModuleNotProvidedError(
      nodePath.relative(base, importer),
      packageName,
      packagesFrom,
    );
  }
  return new ConfigModuleMissingError(
    nodePath.relative(base, importer),
    packageName,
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
): Effect.Effect<
  ResolvedConfig,
  ConfigNotFoundError | ConfigModuleMissingError | ConfigModuleNotProvidedError | PackagesFromError
> {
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
    const packagesFrom = process.env[PACKAGES_FROM_ENV];
    const alias = yield* Effect.try({
      try: () => providedModules(undefined, packagesFrom),
      catch: (e) =>
        e instanceof PackagesFromError
          ? e
          : new PackagesFromError(`${PACKAGES_FROM_ENV}: ${String(e)}`),
    });
    const jiti = createJiti(resolvedConfigPath, {
      // Force jiti to transpile TypeScript itself rather than delegating to
      // Node's native (experimental) TS support. Node 22+ strips types only
      // for files in a `"type": "module"` package or with `.mts`/`.mjs` — a
      // consumer project with a CJS package.json and `gesetz.config.ts`
      // would otherwise fail to load. Disabling `tryNative` gives consistent
      // behavior across Node versions and package configurations.
      tryNative: false,
      // The config, its helpers and the adapters it imports get this gesetz's own
      // core, and a host's adapters (`GESETZ_PACKAGES_FROM`): under a host the
      // project installs nothing of gesetz.
      alias,
    });
    const mod = (yield* Effect.tryPromise({
      try: () => jiti.import(resolvedConfigPath),
      catch: (e) =>
        missingModuleOf(e, resolvedConfigPath, packagesFrom) ??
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
