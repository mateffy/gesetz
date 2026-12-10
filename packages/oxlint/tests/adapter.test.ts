import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as childProcess from 'node:child_process';
import * as nodePath from 'node:path';
import { Effect, Layer } from 'effect';
import { oxlint } from '../src/adapter';
import {
  MemoryFileSystem,
  ProjectRootLive,
  FileFilterLive,
  SyntaxTreeStub,
  ImportResolverDefault,
  fakeExecFile,
} from '@gesetz/core';

const TestLayer = Layer.mergeAll(
  MemoryFileSystem({}),
  SyntaxTreeStub,
  ImportResolverDefault,
  ProjectRootLive('/project'),
  FileFilterLive(null),
);

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    execFile: vi.fn(),
  };
});

/** The mocked `execFile`, typed as a plain mock: its overloads do not take `fakeExecFile`'s shape. */
const execFileMock = () => childProcess.execFile as unknown as ReturnType<typeof vi.fn>;

// Realistic oxlint JSON output (v1.63+ format)
const OXLINT_JSON = JSON.stringify({
  diagnostics: [
    {
      message:
        "Parameter 'children' is declared but never used. Unused parameters should start with a '_'.",
      code: 'eslint(no-unused-vars)',
      severity: 'warning',
      filename: 'src/components/ui/Button.tsx',
      labels: [{ span: { line: 42, column: 12 } }],
    },
    {
      message: 'React Hook useCallback has a missing dependency.',
      code: 'react-hooks(exhaustive-deps)',
      severity: 'error',
      filename: 'src/components/ui/Dialog.tsx',
      labels: [{ span: { line: 10, column: 5 } }],
    },
  ],
  number_of_files: 2,
  number_of_rules: 103,
});

describe('oxlint', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('parses diagnostics from the { diagnostics: [...] } JSON format', async () => {
    execFileMock().mockImplementation(fakeExecFile(() => OXLINT_JSON));

    const rule = oxlint({ cwd: '/project', label: 'oxlint' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(violations).toHaveLength(2);
    expect(violations[0]?.severity).toBe('warn');
    expect(violations[0]?.message).toContain('eslint(no-unused-vars)');
    expect(violations[0]?.path).toBe('src/components/ui/Button.tsx');
    expect(violations[0]?.line).toBe(42);
    expect(violations[1]?.severity).toBe('error');
    expect(violations[1]?.path).toBe('src/components/ui/Dialog.tsx');
    expect(violations[1]?.line).toBe(10);
  });

  it('returns no violations when oxlint finds nothing', async () => {
    execFileMock().mockImplementation(fakeExecFile(() =>
      JSON.stringify({ diagnostics: [], number_of_files: 0 }),
    ));

    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toEqual([]);
  });

  it('handles non-zero exit codes by reading stdout from the error', async () => {
    // oxlint exits 1 on violations but still writes JSON to stdout
    const execError = Object.assign(new Error('Command failed'), {
      stdout: OXLINT_JSON,
      status: 1,
    });
    execFileMock().mockImplementation(fakeExecFile(() => {
      throw execError;
    }));

    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toHaveLength(2);
  });

  it('reports a violation when oxlint exits non-zero without a report (a broken config)', async () => {
    execFileMock().mockImplementation(fakeExecFile(() => {
      throw Object.assign(new Error('Command failed'), {
        status: 1,
        stdout: '',
        stderr: 'Failed to parse configuration\n  unknown field `rulez`\n',
      });
    }));

    const rule = oxlint({ cwd: '/project', configFile: '.oxlintrc.json' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.message).toBe(
      'oxlint exited with status 1 without a JSON report, so nothing was checked: Failed to parse configuration unknown field `rulez`. Fix the tool or its config, then re-run.',
    );
  });

  it('reports a violation without a report and without a word on stderr', async () => {
    execFileMock().mockImplementation(fakeExecFile(() => {
      throw Object.assign(new Error('Command failed'), { status: 2, stdout: '   ' });
    }));

    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations.map((violation) => violation.message)).toEqual([
      'oxlint exited with status 2 without a JSON report, so nothing was checked. Fix the tool or its config, then re-run.',
    ]);
  });

  it('returns no violations for an empty answer with a clean exit', async () => {
    execFileMock().mockImplementation(fakeExecFile(() => ''));

    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toEqual([]);
  });

  it('passes the config file when provided', async () => {
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

    const rule = oxlint({ cwd: '/project', configFile: '.oxlintrc.json' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      'oxlint',
      expect.arrayContaining(['--config', '.oxlintrc.json']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('reports a violation when stdout is not valid JSON', async () => {
    execFileMock().mockImplementation(fakeExecFile(
      () => 'not json at all',
    ));

    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.message).toContain('nothing was checked');
  });

  it('fails loudly when the tool cannot be spawned', async () => {
    execFileMock().mockImplementation(fakeExecFile(() => {
      throw Object.assign(new Error('spawn oxlint ENOENT'), { code: 'ENOENT' });
    }));

    const rule = oxlint({ cwd: '/project' });
    await expect(Effect.runPromise(Effect.provide(rule.run, TestLayer))).rejects.toThrow(
      /oxlint could not run \(command not found: oxlint\)/,
    );
  });

  it('resolves a relative cwd against the project root, not process.cwd()', async () => {
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

    const rule = oxlint({ cwd: 'packages/api' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      'oxlint',
      expect.any(Array),
      expect.objectContaining({ cwd: nodePath.join('/project', 'packages/api') }),
      expect.any(Function),
    );
  });

  it('defaults cwd to the project root when unset', async () => {
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

    await Effect.runPromise(Effect.provide(oxlint().run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      'oxlint',
      expect.any(Array),
      expect.objectContaining({ cwd: '/project' }),
      expect.any(Function),
    );
  });

  it('resolves the project rule cwd from ctx.rootDir', async () => {
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

    const rule = oxlint({ cwd: 'packages/api' });
    await rule.project?.run({ rootDir: '/from-runner', changedFiles: [] });

    expect(spy).toHaveBeenCalledWith(
      'oxlint',
      expect.any(Array),
      expect.objectContaining({ cwd: nodePath.join('/from-runner', 'packages/api') }),
      expect.any(Function),
    );
  });

  describe('FileFilter integration', () => {
    it('passes FileFilter patterns to oxlint when --files is active', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

      const rule = oxlint({ cwd: '/project' });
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

      expect(spy).toHaveBeenCalledWith(
        'oxlint',
        expect.arrayContaining(['src/app/**', 'src/lib/**']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('uses adapter pattern when FileFilter is null', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

      const rule = oxlint({ cwd: '/project', pattern: 'src/custom/**' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(spy).toHaveBeenCalledWith(
        'oxlint',
        expect.arrayContaining(['src/custom/**']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('defaults to ["."] when no pattern and no FileFilter', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

      const rule = oxlint({ cwd: '/project' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(spy).toHaveBeenCalledWith('oxlint', expect.arrayContaining(['.']), expect.any(Object), expect.any(Function));
    });

    it('FileFilter patterns override adapter pattern', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));

      const rule = oxlint({ cwd: '/project', pattern: 'src/everything/**' });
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

      expect(spy).toHaveBeenCalledWith(
        'oxlint',
        expect.arrayContaining(['src/subset/**']),
        expect.any(Object),
        expect.any(Function),
      );
      // Should NOT contain the adapter pattern
      const callArgs = spy.mock.calls[spy.mock.calls.length - 1]?.[1] as string[];
      expect(callArgs).not.toContain('src/everything/**');
    });
  });

  describe('project runs honour a --files request', () => {
    const spy = execFileMock();
    const argsOf = (): string[] =>
      execFileMock().mock.calls.at(-1)?.[1] as string[];

    it('runs over its own patterns when nothing was requested', async () => {
      spy.mockImplementation(fakeExecFile(() => '[]'));
      const rule = oxlint({ pattern: 'src/**/*.ts', cwd: '/project', bin: 'oxlint' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: ['src/a.ts'],
        requestedPaths: null,
      });
      expect(argsOf()).toEqual(['--format=json', 'src/**/*.ts']);
    });

    it('runs over the requested files when there is one', async () => {
      spy.mockImplementation(fakeExecFile(() => '[]'));
      const rule = oxlint({ pattern: 'src/**/*.ts', cwd: '/project', bin: 'oxlint' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: ['src/a.ts', 'src/b.ts'],
        requestedPaths: ['src/a.ts', 'src/b.ts'],
      });
      expect(argsOf()).toEqual(['--format=json', 'src/a.ts', 'src/b.ts']);
    });

    it('does not call the tool at all when the request matches none of its files', async () => {
      spy.mockImplementation(fakeExecFile(() => '[]'));
      const rule = oxlint({ pattern: 'src/**/*.ts', cwd: '/project', bin: 'oxlint' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: ['src/a.ts'],
        requestedPaths: ['src/a.php'],
      });
      // Handing the tool an empty list would make it scan nothing and report
      // success, so the adapter must skip it instead.
      expect(childProcess.execFile).not.toHaveBeenCalled();
    });

    it('hands oxlint only the requested files it lints, inside its pattern', async () => {
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));
      const rule = oxlint({ pattern: ['packages'], cwd: '/project', bin: 'oxlint' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: [],
        requestedPaths: ['packages/a/x.ts', 'packages/a/readme.md', 'other/y.ts'],
      });
      expect(childProcess.execFile).toHaveBeenCalledTimes(1);
      expect(argsOf()).toEqual(['--format=json', 'packages/a/x.ts']);
    });

    it('hands oxlint the requested paths relative to its cwd', async () => {
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));
      const rule = oxlint({ cwd: 'web', bin: 'oxlint' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: [],
        requestedPaths: ['web/src/a.ts', 'api/b.ts'],
      });
      expect(argsOf()).toEqual(['--format=json', 'src/a.ts']);
    });

    it('skips the tool when nothing lintable was requested', async () => {
      spy.mockImplementation(fakeExecFile(() => JSON.stringify({ diagnostics: [] })));
      const rule = oxlint({ pattern: ['packages'], cwd: '/project', bin: 'oxlint' });
      const violations = await rule.project!.run({
        rootDir: '/project',
        changedFiles: [],
        requestedPaths: ['packages/a/readme.md', 'other/y.ts'],
      });
      expect(violations).toEqual([]);
      expect(childProcess.execFile).not.toHaveBeenCalled();
    });
  });

  it('reads a report printed after a notice line as the report', async () => {
    // With no lintable file among its paths, oxlint prints a notice before the JSON.
    execFileMock().mockImplementation(
      fakeExecFile(() => 'No files found to lint. Please check your paths and ignore patterns.\n{"diagnostics":[]}'),
    );
    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toEqual([]);
  });

  it('reads diagnostics printed after a notice line', async () => {
    execFileMock().mockImplementation(fakeExecFile(() => `Some notice\n${OXLINT_JSON}`));
    const rule = oxlint({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toHaveLength(2);
  });

  it('keys its project cache by the oxlint config and the tsconfigs', () => {
    for (const rule of [oxlint(), oxlint({ pattern: ['packages'] })]) {
      const patterns = rule.project?.patterns ?? [];
      expect(patterns).toEqual(
        expect.arrayContaining(['**/.oxlintrc*', '**/oxlint.config.*', '**/tsconfig*.json']),
      );
    }
    expect(oxlint({ pattern: ['packages'] }).project?.patterns).toContain('packages/**/*');
  });
});

describe('replaces', () => {
  it('names the command it makes unnecessary, so the recipe is generated, not guessed', () => {
    // `gesetz skill` prints this. A declaration that drifts from what the adapter
    // really runs is a small lie told to every agent that reads the skill.
    const entries = oxlint({}).replaces ?? [];
    expect(entries.map((entry) => entry.use)).toEqual(['gesetz check --rule oxlint']);
    expect(entries.every((entry) => entry.instead.length > 0)).toBe(true);
  });
});
