import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { codeFingerprintOf, loadConfig } from '../src/load-config';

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

    const load = () =>
      Effect.runPromise(loadConfig(project, { projectRootOverride: true }));
    const first = await load();
    expect(first.codeFingerprint).toMatch(/^[0-9a-f]{32}$/);
    expect((await load()).codeFingerprint).toBe(first.codeFingerprint);

    await writeFile(helper, "export const word = 'two';\n");
    const second = await load();
    expect(second.codeFingerprint).not.toBe(first.codeFingerprint);
  });
});
