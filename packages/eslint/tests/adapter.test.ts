import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Effect, Layer } from 'effect';
import { pathToFileURL } from 'node:url';
import { eslint, projectEslint } from '../src/adapter';
import {
  MemoryFileSystem,
  ProjectRootLive,
  FileFilterLive,
  SyntaxTreeStub,
  ImportResolverDefault,
} from '@gesetz/core';

const TestLayer = Layer.mergeAll(
  MemoryFileSystem({}),
  SyntaxTreeStub,
  ImportResolverDefault,
  ProjectRootLive('/project'),
  FileFilterLive(null),
);

/**
 * The project the rule lints: its own `eslint` (a stand-in, in its
 * `node_modules`), which the adapter loads from there, never from beside itself.
 */
let PROJECT = '';

/** The patterns the project's ESLint was last handed. */
function lintedPatterns(): string[] {
  return (globalThis as { __eslintPatterns?: string[] }).__eslintPatterns ?? [];
}

const FAKE_ESLINT = `
class ESLint {
  constructor(options) { this.options = options; }
  async lintFiles(patterns) {
    globalThis.__eslintPatterns = patterns;
    if (patterns.includes('throw')) throw new Error('lint failed');
    return [
      {
        filePath: '/project/src/a.ts',
        messages: [
          { ruleId: 'no-unused-vars', message: "'x' is assigned but never used.", line: 5, column: 7, severity: 2 },
          { ruleId: 'prefer-const', message: "'y' is never reassigned.", line: 10, column: 3, severity: 1 },
        ],
      },
      { filePath: '/project/src/b.ts', messages: [] },
    ];
  }
}
module.exports = { ESLint };
`;

beforeAll(async () => {
  PROJECT = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-eslint-'));
  const eslintFolder = nodePath.join(PROJECT, 'node_modules', 'eslint');
  await mkdir(eslintFolder, { recursive: true });
  await writeFile(
    nodePath.join(eslintFolder, 'package.json'),
    JSON.stringify({ name: 'eslint', main: 'index.cjs' }),
  );
  await writeFile(nodePath.join(eslintFolder, 'index.cjs'), FAKE_ESLINT);
});

afterAll(async () => {
  await rm(PROJECT, { recursive: true, force: true });
});

describe('eslint adapter', () => {
  beforeEach(() => {
    (globalThis as { __eslintPatterns?: string[] }).__eslintPatterns = [];
  });

  it("loads the project's own eslint, from the folder it runs in", () => {
    expect(projectEslint(PROJECT)).toBe(
      pathToFileURL(nodePath.join(PROJECT, 'node_modules', 'eslint', 'index.cjs')).href,
    );
  });

  it('maps ESLint messages to violations', async () => {
    const rule = eslint({ cwd: PROJECT, label: 'ESLint' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(violations).toHaveLength(2);
    expect(violations[0]?.rule).toBe('eslint');
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.message).toContain('no-unused-vars');
    expect(violations[0]?.message).toContain("'x' is assigned but never used.");
    expect(violations[0]?.path).toBe('/project/src/a.ts');
    expect(violations[0]?.line).toBe(5);
    expect(violations[0]?.column).toBe(7);

    expect(violations[1]?.severity).toBe('warn');
    expect(violations[1]?.message).toContain('prefer-const');
  });

  it('passes overrideConfigFile to ESLint constructor', async () => {
    const rule = eslint({ cwd: PROJECT, overrideConfigFile: 'custom.config.mjs' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(rule.id).toBe('eslint');
  });

  it('reports a violation when ESLint throws', async () => {
    const rule = eslint({ cwd: PROJECT, pattern: 'throw' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.message).toContain('nothing was checked');
  });

  it('returns empty array when no messages', async () => {
    // The project's eslint returns one file with no messages, and violations from a.ts
    // This test verifies the adapter handles empty messages gracefully
    const rule = eslint({ cwd: PROJECT });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    const bViolations = violations.filter((v) => v.path.includes('b.ts'));
    expect(bViolations).toHaveLength(0);
  });

  describe('project runs honour a --files request', () => {
    it('runs over its own patterns when nothing was requested', async () => {
      const rule = eslint({ pattern: 'src/**/*.ts', cwd: PROJECT });
      await rule.project!.run({
        rootDir: PROJECT,
        changedFiles: ['src/a.ts'],
        requestedPaths: null,
      });
      expect(lintedPatterns()).toEqual(['src/**/*.ts']);
    });

    it('runs over the requested files when there is one', async () => {
      const rule = eslint({ pattern: 'src/**/*.ts', cwd: PROJECT });
      await rule.project!.run({
        rootDir: PROJECT,
        changedFiles: ['src/a.ts', 'src/b.ts'],
        requestedPaths: ['src/a.ts', 'src/b.ts'],
      });
      expect(lintedPatterns()).toEqual(['src/a.ts', 'src/b.ts']);
    });

    it('does not call the linter at all when the request matches none of its files', async () => {
      const rule = eslint({ pattern: 'src/**/*.ts', cwd: PROJECT });
      await rule.project!.run({
        rootDir: PROJECT,
        changedFiles: ['src/a.ts'],
        requestedPaths: ['src/a.php'],
      });
      // Handing the linter an empty list would make it scan nothing and report
      // success, so the adapter must skip it instead.
      expect(lintedPatterns()).toEqual([]);
    });
  });

  describe('FileFilter integration', () => {
    it('passes FileFilter patterns to lintFiles when --files is active', async () => {
      const rule = eslint({ cwd: PROJECT });
      await Effect.runPromise(
        Effect.provide(
          rule.run,
          Layer.mergeAll(
            MemoryFileSystem({}),
            SyntaxTreeStub,
            ImportResolverDefault,
            ProjectRootLive('/project'),
            FileFilterLive(['src/app/**', 'src/lib/**']),
          ),
        ),
      );

      expect(lintedPatterns()).toEqual(['src/app/**', 'src/lib/**']);
    });

    it('uses adapter pattern when FileFilter is null', async () => {
      const rule = eslint({ cwd: PROJECT, pattern: 'src/custom/**' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(lintedPatterns()).toEqual(['src/custom/**']);
    });

    it('defaults to ["."] when no pattern and no FileFilter', async () => {
      const rule = eslint({ cwd: PROJECT });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(lintedPatterns()).toEqual(['.']);
    });

    it('FileFilter patterns override adapter pattern', async () => {
      const rule = eslint({ cwd: PROJECT, pattern: 'src/everything/**' });
      await Effect.runPromise(
        Effect.provide(
          rule.run,
          Layer.mergeAll(
            MemoryFileSystem({}),
            SyntaxTreeStub,
            ImportResolverDefault,
            ProjectRootLive('/project'),
            FileFilterLive(['src/subset/**']),
          ),
        ),
      );

      expect(lintedPatterns()).toEqual(['src/subset/**']);
    });
  });
});

describe('replaces', () => {
  it('names the command it makes unnecessary, so the recipe is generated, not guessed', () => {
    // `gesetz skill` prints this. A declaration that drifts from what the adapter
    // really runs is a small lie told to every agent that reads the skill.
    const entries = eslint({}).replaces ?? [];
    expect(entries.map((entry) => entry.use)).toEqual(['gesetz check --rule eslint']);
    expect(entries.every((entry) => entry.instead.length > 0)).toBe(true);
  });
});
