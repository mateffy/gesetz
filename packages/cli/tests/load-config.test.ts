import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import {
  ConfigModuleMissingError,
  ConfigModuleNotProvidedError,
  ConfigNotFoundError,
  PACKAGES_FROM_ENV,
  PROVIDED_PACKAGES,
  PackagesFromError,
  codeFingerprintOf,
  hostModules,
  isGesetzPackage,
  loadConfig,
  missingModuleOf,
  providedModules,
} from '../src/load-config';

/**
 * Config fixtures live inside this package so `@gesetz/core` resolves from
 * `packages/cli/node_modules` when jiti imports them.
 */
const HERE = import.meta.dirname;
const written: string[] = [];

async function writeConfig(name: string, body: string): Promise<string> {
  const path = nodePath.join(HERE, name);
  await writeFile(path, body, 'utf8');
  written.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(written.splice(0).map((path) => rm(path, { force: true })));
});

describe('loadConfig projectRoot handling', () => {
  it('keeps the projectRoot the config computed when no override is requested', async () => {
    const configPath = await writeConfig(
      '.tmp-config-default.ts',
      `import { defineConfig } from '@gesetz/core';\nexport default defineConfig({ rules: [] });\n`,
    );

    const config = await Effect.runPromise(loadConfig('/ignored/root', { configPath }));

    // The fixture omits projectRoot, so defineConfig falls back to process.cwd().
    expect(config.projectRoot).toBe(process.cwd());
  });

  it('lets an explicit --project-root win over the config', async () => {
    const configPath = await writeConfig(
      '.tmp-config-override.ts',
      `import { defineConfig } from '@gesetz/core';\nexport default defineConfig({ rules: [] });\n`,
    );

    const config = await Effect.runPromise(
      loadConfig('/project/that/was/requested', { configPath, projectRootOverride: true }),
    );

    expect(config.projectRoot).toBe('/project/that/was/requested');
  });

  it('still applies changedSince alongside the override', async () => {
    const configPath = await writeConfig(
      '.tmp-config-since.ts',
      `import { defineConfig } from '@gesetz/core';\nexport default defineConfig({ rules: [] });\n`,
    );

    const config = await Effect.runPromise(
      loadConfig('/other/root', {
        configPath,
        projectRootOverride: true,
        changedSince: 'origin/main',
      }),
    );

    expect(config.projectRoot).toBe('/other/root');
    expect(config.changedSince).toBe('origin/main');
  });
});

describe('codeFingerprintOf', () => {
  let root: string;

  afterEach(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  });

  const setUp = async () => {
    root = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-code-fp-'));
    const configPath = nodePath.join(root, 'gesetz.config.ts');
    const helper = nodePath.join(root, 'rules', 'helper.ts');
    const dependency = nodePath.join(root, 'node_modules', 'dep', 'index.js');
    await mkdir(nodePath.dirname(helper), { recursive: true });
    await mkdir(nodePath.dirname(dependency), { recursive: true });
    await writeFile(configPath, 'export default {};\n');
    await writeFile(helper, 'export const a = 1;\n');
    await writeFile(dependency, 'module.exports = 1;\n');
    return { configPath, helper, dependency };
  };

  it('is stable for the same inputs', async () => {
    const { configPath, helper } = await setUp();
    const first = codeFingerprintOf(configPath, [helper], root);
    expect(codeFingerprintOf(configPath, [helper], root)).toBe(first);
    // Order and duplicates of the loaded modules do not matter.
    expect(codeFingerprintOf(configPath, [helper, configPath, helper], root)).toBe(first);
  });

  it('changes when a loaded local module changes', async () => {
    const { configPath, helper } = await setUp();
    const before = codeFingerprintOf(configPath, [helper], root);
    await writeFile(helper, 'export const a = 2;\n');
    expect(codeFingerprintOf(configPath, [helper], root)).not.toBe(before);
  });

  it('changes when the config file changes', async () => {
    const { configPath, helper } = await setUp();
    const before = codeFingerprintOf(configPath, [helper], root);
    await writeFile(configPath, 'export default { rules: [] };\n');
    expect(codeFingerprintOf(configPath, [helper], root)).not.toBe(before);
  });

  it('changes when the lockfile appears or changes', async () => {
    const { configPath, helper } = await setUp();
    const without = codeFingerprintOf(configPath, [helper], root);
    await writeFile(nodePath.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    const withLock = codeFingerprintOf(configPath, [helper], root);
    expect(withLock).not.toBe(without);
    await writeFile(nodePath.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nfoo: 1\n');
    expect(codeFingerprintOf(configPath, [helper], root)).not.toBe(withLock);
  });

  it('ignores modules under node_modules', async () => {
    const { configPath, helper, dependency } = await setUp();
    const before = codeFingerprintOf(configPath, [helper], root);
    expect(codeFingerprintOf(configPath, [helper, dependency], root)).toBe(before);
    await writeFile(dependency, 'module.exports = 2;\n');
    expect(codeFingerprintOf(configPath, [helper, dependency], root)).toBe(before);
  });

  it('ignores relative module ids', async () => {
    const { configPath, helper } = await setUp();
    const before = codeFingerprintOf(configPath, [helper], root);
    expect(codeFingerprintOf(configPath, [helper, 'node:fs', 'relative/x.ts'], root)).toBe(before);
  });

  it('counts a loaded module that is missing, and differs from one that exists', async () => {
    const { configPath, helper } = await setUp();
    const before = codeFingerprintOf(configPath, [helper], root);
    await rm(helper);
    expect(codeFingerprintOf(configPath, [helper], root)).not.toBe(before);
  });
});

describe('loadConfig sets codeFingerprint', () => {
  // Inside this package, so `@gesetz/core` resolves when jiti imports the config.
  let project: string;

  afterEach(async () => {
    if (project !== undefined) await rm(project, { recursive: true, force: true });
  });

  it('covers a local helper the config imports', async () => {
    project = await mkdtemp(nodePath.join(HERE, '.tmp-code-fp-'));
    const helper = nodePath.join(project, 'helper.ts');
    await writeFile(helper, "export const word = 'one';\n");
    await writeFile(
      nodePath.join(project, 'gesetz.config.ts'),
      [
        "import { defineConfig } from '@gesetz/core';",
        "import { word } from './helper';",
        'export default defineConfig({ rules: [], changedSince: word === "never" ? "x" : undefined });',
        '',
      ].join('\n'),
    );

    const load = () => Effect.runPromise(loadConfig(project, { projectRootOverride: true }));
    const first = await load();
    expect(first.codeFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect((await load()).codeFingerprint).toBe(first.codeFingerprint);

    await writeFile(helper, "export const word = 'two';\n");
    const second = await load();
    expect(second.codeFingerprint).not.toBe(first.codeFingerprint);
  });
});

describe('the packages gesetz provides to a config', () => {
  // Outside this repository: no `node_modules` on the way up has gesetz, so a
  // config that loads got it from the loader, not from the project.
  let project: string;

  afterEach(async () => {
    if (project !== undefined) await rm(project, { recursive: true, force: true });
  });

  const load = () =>
    Effect.runPromise(Effect.either(loadConfig(project, { projectRootOverride: true })));

  it('resolves each provided package through the resolver it is given', () => {
    const seen: string[] = [];
    const modules = providedModules((specifier) => {
      seen.push(specifier);
      return `file:///opt/gesetz/${specifier}/index.js`;
    });
    expect(Object.keys(modules)).toEqual([...PROVIDED_PACKAGES]);
    expect(modules).toEqual({
      gesetz: '/opt/gesetz/@gesetz/core/index.js',
      '@gesetz/core': '/opt/gesetz/@gesetz/core/index.js',
      '@gesetz/core/reporters': '/opt/gesetz/@gesetz/core/reporters/index.js',
    });
    expect(seen).toEqual(['@gesetz/core', '@gesetz/core/reporters']);
  });

  it("provides this gesetz's own core by default", () => {
    const modules = providedModules();
    expect(modules['gesetz']).toMatch(/core[\\/]dist[\\/]index\.js$/);
    expect(modules['@gesetz/core/reporters']).toMatch(/reporters[\\/]index\.js$/);
  });

  it('loads a config importing gesetz in a project that has nothing installed', async () => {
    project = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-provided-'));
    await writeFile(
      nodePath.join(project, 'gesetz.config.ts'),
      [
        "import { defineConfig } from 'gesetz';",
        "import { select } from '@gesetz/core';",
        "import * as reporters from '@gesetz/core/reporters';",
        'export default defineConfig({ rules: [], changedSince: typeof select === "function" && typeof reporters === "object" ? undefined : "x" });',
        '',
      ].join('\n'),
    );
    const result = await load();
    expect(result._tag).toBe('Right');
    if (result._tag === 'Right') expect(result.right.changedSince).toBeUndefined();
  });

  it("gives an adapter the project installed this gesetz's core, not one of its own", async () => {
    project = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-adapter-'));
    // An adapter as the project installs it: its own `@gesetz/core` import, and no core beside it.
    const adapter = nodePath.join(project, 'node_modules', '@acme', 'gesetz-hello');
    await mkdir(adapter, { recursive: true });
    await writeFile(
      nodePath.join(adapter, 'package.json'),
      JSON.stringify({ name: '@acme/gesetz-hello', type: 'module', exports: './index.js' }),
    );
    await writeFile(
      nodePath.join(adapter, 'index.js'),
      "import { defineConfig } from '@gesetz/core';\nexport const hello = () => defineConfig({ rules: [] });\n",
    );
    await writeFile(
      nodePath.join(project, 'gesetz.config.ts'),
      "import { hello } from '@acme/gesetz-hello';\nexport default hello();\n",
    );
    const result = await load();
    expect(result._tag).toBe('Right');
  });

  it('names a package the config uses and the project has not installed, and how to add it', async () => {
    project = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-missing-'));
    await writeFile(nodePath.join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    await writeFile(
      nodePath.join(project, 'gesetz.config.ts'),
      [
        "import { defineConfig } from 'gesetz';",
        // Not @gesetz/command: a test run by pnpm has its packages on NODE_PATH.
        "import { acme } from '@gesetz/acme-lint';",
        'export default defineConfig({ rules: [acme()] });',
        '',
      ].join('\n'),
    );
    const result = await load();
    expect(result._tag).toBe('Left');
    if (result._tag === 'Left') {
      expect(result.left).toBeInstanceOf(ConfigModuleMissingError);
      expect(result.left.message).toBe(
        "gesetz.config.ts uses @gesetz/acme-lint, which isn't installed in this project: add it with pnpm add -D @gesetz/acme-lint",
      );
    }
  });

  it('names the project module that imports the missing package', async () => {
    project = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-missing-helper-'));
    await mkdir(nodePath.join(project, 'rules'));
    await writeFile(
      nodePath.join(project, 'rules', 'lint.ts'),
      "import { oxlint } from '@gesetz/acme-oxlint';\nexport const lint = oxlint;\n",
    );
    await writeFile(
      nodePath.join(project, 'gesetz.config.ts'),
      "import { defineConfig } from 'gesetz';\nimport { lint } from './rules/lint';\nexport default defineConfig({ rules: lint ? [] : [] });\n",
    );
    const result = await load();
    expect(result._tag).toBe('Left');
    if (result._tag === 'Left') {
      expect(result.left.message).toBe(
        `${nodePath.join('rules', 'lint.ts')} uses @gesetz/acme-oxlint, which isn't installed in this project: add it with npm add -D @gesetz/acme-oxlint`,
      );
    }
  });

  it('keeps any other failed import a config error', async () => {
    project = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-broken-'));
    await writeFile(
      nodePath.join(project, 'gesetz.config.ts'),
      "import { x } from './nowhere';\nexport default x;\n",
    );
    const result = await load();
    expect(result._tag).toBe('Left');
    if (result._tag === 'Left') expect(result.left).toBeInstanceOf(ConfigNotFoundError);
  });
});

/** Writes `files` (path relative to `root` → text) under `root`. */
async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    const file = nodePath.join(root, path);
    await mkdir(nodePath.dirname(file), { recursive: true });
    await writeFile(file, text, 'utf8');
  }
}

/** An adapter package as it is installed: a manifest and a module answering `word`. */
function adapter(name: string, word: string, exports: unknown = { '.': { import: './index.js' } }) {
  return {
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, type: 'module', exports }),
    [`node_modules/${name}/index.js`]: `import { defineConfig } from '@gesetz/core';\nexport const word = ${JSON.stringify(word)};\nexport const config = () => defineConfig({ rules: [] });\n`,
  };
}

describe('the packages a host provides (GESETZ_PACKAGES_FROM)', () => {
  let host: string;
  let project: string;
  const temporary: string[] = [];

  const temp = async (name: string) => {
    const dir = await mkdtemp(nodePath.join(tmpdir(), name));
    temporary.push(dir);
    return dir;
  };

  afterEach(async () => {
    delete process.env[PACKAGES_FROM_ENV];
    for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const load = () =>
    Effect.runPromise(Effect.either(loadConfig(project, { projectRootOverride: true })));

  /** A host (fabrik) whose package depends on `@gesetz/acme-lint`, installed beside it. */
  const makeHost = async () => {
    host = await temp('gesetz-host-');
    await writeTree(host, {
      'package.json': JSON.stringify({
        name: '@acme/host',
        dependencies: { '@gesetz/acme-lint': '3.0.0', 'left-pad': '1.0.0' },
      }),
      ...adapter('@gesetz/acme-lint', 'host'),
    });
    process.env[PACKAGES_FROM_ENV] = host;
  };

  const writeProjectConfig = (imports: string) =>
    writeTree(project, {
      'gesetz.config.ts': `${imports}\nexport default defineConfig({ rules: [], changedSince: word });\n`,
    });

  it('names gesetz and its scope', () => {
    expect(isGesetzPackage('gesetz')).toBe(true);
    expect(isGesetzPackage('@gesetz/command')).toBe(true);
    expect(isGesetzPackage('gesetz-extra')).toBe(false);
    expect(isGesetzPackage('@acme/gesetz')).toBe(false);
  });

  it('runs a config of host adapters in a project with no node_modules at all', async () => {
    await makeHost();
    project = await temp('gesetz-bare-');
    await writeProjectConfig(
      "import { defineConfig } from 'gesetz';\nimport { word } from '@gesetz/acme-lint';",
    );
    const result = await load();
    expect(result._tag).toBe('Right');
    if (result._tag === 'Right') expect(result.right.changedSince).toBe('host');
  });

  it("uses the host's adapter over an older one the project installed", async () => {
    await makeHost();
    project = await temp('gesetz-own-');
    await writeTree(project, adapter('@gesetz/acme-lint', 'project'));
    await writeProjectConfig(
      "import { defineConfig } from 'gesetz';\nimport { word } from '@gesetz/acme-lint';",
    );
    const result = await load();
    expect(result._tag).toBe('Right');
    if (result._tag === 'Right') expect(result.right.changedSince).toBe('host');
  });

  it("resolves a config's other packages from the project, as without a host", async () => {
    await makeHost();
    project = await temp('gesetz-helper-');
    await writeTree(project, {
      'node_modules/acme-words/package.json': JSON.stringify({
        name: 'acme-words',
        type: 'module',
        exports: './index.js',
      }),
      'node_modules/acme-words/index.js': "export const word = 'project';\n",
    });
    await writeProjectConfig(
      "import { defineConfig } from 'gesetz';\nimport { word } from 'acme-words';",
    );
    const result = await load();
    expect(result._tag).toBe('Right');
    if (result._tag === 'Right') expect(result.right.changedSince).toBe('project');
  });

  it('says a gesetz package the host lacks is not provided, never to install it', async () => {
    await makeHost();
    project = await temp('gesetz-unprovided-');
    await writeProjectConfig(
      "import { defineConfig } from 'gesetz';\nimport { word } from '@gesetz/acme-nope';",
    );
    const result = await load();
    expect(result._tag).toBe('Left');
    if (result._tag === 'Left') {
      expect(result.left).toBeInstanceOf(ConfigModuleNotProvidedError);
      expect(result.left.message).toBe(
        `gesetz.config.ts uses @gesetz/acme-nope, which the gesetz running it (${host}) does not provide`,
      );
    }
  });

  it('fails on a host folder without a manifest', async () => {
    project = await temp('gesetz-nohost-');
    await writeProjectConfig("import { defineConfig } from 'gesetz';\nconst word = undefined;");
    process.env[PACKAGES_FROM_ENV] = nodePath.join(project, 'nowhere');
    const result = await load();
    expect(result._tag).toBe('Left');
    if (result._tag === 'Left') {
      expect(result.left).toBeInstanceOf(PackagesFromError);
      expect(result.left.message).toContain('has no package.json');
    }
  });

  it('fails on a host manifest it cannot read', async () => {
    project = await temp('gesetz-badhost-');
    await writeProjectConfig("import { defineConfig } from 'gesetz';\nconst word = undefined;");
    await writeTree(project, { 'host/package.json': '{' });
    process.env[PACKAGES_FROM_ENV] = nodePath.join(project, 'host');
    const result = await load();
    expect(result._tag).toBe('Left');
    if (result._tag === 'Left') {
      expect(result.left).toBeInstanceOf(PackagesFromError);
      expect(result.left.message).toContain(`${PACKAGES_FROM_ENV}: SyntaxError`);
    }
  });

  it('fails on a host that lists a package it has not installed', async () => {
    host = await temp('gesetz-host-missing-');
    await writeTree(host, {
      'package.json': JSON.stringify({ dependencies: { '@gesetz/acme-gone': '1.0.0' } }),
    });
    expect(() => hostModules(host)).toThrow(
      `${PACKAGES_FROM_ENV} is ${host}, which depends on @gesetz/acme-gone but has it nowhere in its node_modules`,
    );
  });

  it("aliases every entry of each host package's exports, found as Node finds it", async () => {
    const top = await temp('gesetz-host-tree-');
    host = nodePath.join(top, 'packages', 'host');
    await writeTree(top, {
      'packages/host/package.json': JSON.stringify({
        dependencies: {
          '@gesetz/a': '1',
          '@gesetz/b': '1',
          '@gesetz/c': '1',
          '@gesetz/d': '1',
        },
      }),
      // Hoisted to a folder above the host, as npm installs it.
      ...adapter('@gesetz/a', 'a', {
        '.': { types: './index.d.ts', import: './index.js' },
        './main': { default: './main.js' },
        './rules/*': './rules/*.js',
        './types': { types: './types.d.ts' },
      }),
      ...adapter('@gesetz/b', 'b', './b.js'),
      ...adapter('@gesetz/c', 'c', { import: './c.js' }),
      ...adapter('@gesetz/d', 'd', null),
    });
    expect(hostModules(host)).toEqual({
      '@gesetz/a': nodePath.join(top, 'node_modules/@gesetz/a/index.js'),
      '@gesetz/a/main': nodePath.join(top, 'node_modules/@gesetz/a/main.js'),
      '@gesetz/b': nodePath.join(top, 'node_modules/@gesetz/b/b.js'),
      '@gesetz/c': nodePath.join(top, 'node_modules/@gesetz/c/c.js'),
    });
  });

  it('keeps its own core over a host one', async () => {
    host = await temp('gesetz-host-core-');
    await writeTree(host, {
      'package.json': JSON.stringify({ dependencies: { '@gesetz/core': '1' } }),
      ...adapter('@gesetz/core', 'core'),
    });
    const modules = providedModules(
      (specifier) => `file:///opt/gesetz/${specifier}/index.js`,
      host,
    );
    expect(modules['@gesetz/core']).toBe('/opt/gesetz/@gesetz/core/index.js');
  });

  it('reads a host with no dependencies as providing nothing more', async () => {
    host = await temp('gesetz-host-empty-');
    await writeTree(host, { 'package.json': '42' });
    expect(hostModules(host)).toEqual({});
  });
});

describe('missingModuleOf', () => {
  const config = '/srv/acme/gesetz.config.ts';
  const notFound = (specifier: string, requireStack?: unknown) =>
    Object.assign(new Error(`Cannot find module '${specifier}'\nRequire stack:\n- x`), {
      code: 'MODULE_NOT_FOUND',
      ...(requireStack === undefined ? {} : { requireStack }),
    });

  it('leaves out what is not a missing module', () => {
    expect(missingModuleOf('text', config)).toBeUndefined();
    expect(missingModuleOf(null, config)).toBeUndefined();
    expect(missingModuleOf(new Error("Cannot find module 'x'"), config)).toBeUndefined();
    expect(missingModuleOf({ code: 'MODULE_NOT_FOUND', message: 42 }, config)).toBeUndefined();
    expect(
      missingModuleOf({ code: 'MODULE_NOT_FOUND', message: 'something else' }, config),
    ).toBeUndefined();
  });

  it('leaves out a missing file of the project', () => {
    expect(missingModuleOf(notFound('./rules/x'), config)).toBeUndefined();
    expect(missingModuleOf(notFound('/srv/acme/rules/x.ts'), config)).toBeUndefined();
  });

  it('leaves out a package that another package fails to find: that install is broken', () => {
    expect(
      missingModuleOf(
        notFound('effect', ['/srv/acme/node_modules/@gesetz/command/dist/index.js']),
        config,
      ),
    ).toBeUndefined();
  });

  it('under a host, says a gesetz package is not provided, and still how to add any other', () => {
    const scoped = missingModuleOf(notFound('@gesetz/acme'), config, '/opt/host');
    expect(scoped).toBeInstanceOf(ConfigModuleNotProvidedError);
    expect(scoped?.packageName).toBe('@gesetz/acme');
    const other = missingModuleOf(notFound('lodash'), config, '/opt/host');
    expect(other).toBeInstanceOf(ConfigModuleMissingError);
    expect(missingModuleOf(notFound('@gesetz/acme'), config, '')).toBeInstanceOf(
      ConfigModuleMissingError,
    );
  });

  it('names the package of a subpath, and the config when the stack does not say', () => {
    const scoped = missingModuleOf(notFound('@gesetz/core-x/sub/path'), config);
    expect(scoped?.packageName).toBe('@gesetz/core-x');
    expect(scoped?.importer).toBe('gesetz.config.ts');
    const plain = missingModuleOf(notFound('lodash/fp', [42]), config);
    expect(plain?.packageName).toBe('lodash');
    expect(plain?.importer).toBe('gesetz.config.ts');
    expect(plain?._tag).toBe('ConfigModuleMissingError');
  });
});
