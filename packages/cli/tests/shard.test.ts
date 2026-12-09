import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import * as nodeFs from 'node:fs';

const REPO_ROOT = nodePath.resolve(__dirname, '../../..');
const DIST_MAIN = nodePath.join(REPO_ROOT, 'packages/cli/dist/main.js');
const CORE_DIST = nodePath.join(REPO_ROOT, 'packages/core/dist/index.js');

/** Five rules, each reporting one finding naming itself. */
const writeProject = async (dir: string): Promise<void> => {
  await mkdir(nodePath.join(dir, 'src'), { recursive: true });
  await writeFile(nodePath.join(dir, 'src/a.ts'), 'export const a = 1;\n');
  const rules = ['one', 'two', 'three', 'four', 'five'].map(
    (name) =>
      `    select('src/**/*.ts').label('Rule ${name}').category('cleanup').check(async (file) => [{ severity: 'error', source: 'core', message: '${name}', path: file.path }]),`,
  );
  await writeFile(
    nodePath.join(dir, 'gesetz.config.ts'),
    [
      `import { defineConfig, select } from ${JSON.stringify(CORE_DIST)};`,
      'export default defineConfig({',
      `  projectRoot: ${JSON.stringify(dir)},`,
      '  rules: [',
      ...rules,
      '  ],',
      '});',
      '',
    ].join('\n'),
  );
};

const run = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) =>
  spawnSync(process.execPath, [DIST_MAIN, 'check', '--format=json', '--all', ...args], {
    cwd,
    encoding: 'utf8',
    env,
  });

interface Printed {
  readonly run: { readonly request: { readonly shard: string | null } };
  readonly steps: ReadonlyArray<{ readonly id: string }>;
}

describe('--shard', () => {
  it('splits the rules into parts that together are every rule once', async () => {
    if (!nodeFs.existsSync(DIST_MAIN) || !nodeFs.existsSync(CORE_DIST)) {
      console.warn(`skipping: ${DIST_MAIN} not built`);
      return;
    }
    const dir = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-shard-'));
    try {
      await writeProject(dir);
      const parts = ['1/2', '2/2'].map((shard) => {
        const result = run(dir, ['--shard', shard]);
        const printed = JSON.parse(result.stdout) as Printed;
        expect(printed.run.request.shard).toBe(shard);
        expect(result.stderr).toContain(`shard ${shard}:`);
        return printed.steps.map((step) => step.id);
      });
      // No history in an isolated run store: the rules are dealt out in config order.
      expect(parts).toEqual([
        ['rule-one', 'rule-three', 'rule-five'],
        ['rule-two', 'rule-four'],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('refuses a shard that is not a part of a split', async () => {
    if (!nodeFs.existsSync(DIST_MAIN)) return;
    const dir = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-shard-'));
    try {
      await writeProject(dir);
      const result = run(dir, ['--shard', '3/2']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--shard takes <k>/<n>');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
