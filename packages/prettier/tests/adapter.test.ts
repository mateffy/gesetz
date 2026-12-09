import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as childProcess from 'node:child_process';
import { Effect, Layer } from 'effect';
import { prettier } from '../src/adapter';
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

describe('prettier adapter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('maps unformatted files to warning violations', async () => {
    execFileMock().mockImplementation(fakeExecFile(
      () => 'src/a.ts\nsrc/b.tsx\n',
    ));

    const rule = prettier({ cwd: '/project', label: 'Prettier' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(violations).toHaveLength(2);
    expect(violations[0]?.rule).toBe('prettier');
    expect(violations[0]?.severity).toBe('warn');
    expect(violations[0]?.path).toBe('src/a.ts');
    expect(violations[0]?.message).toContain('not formatted');
    expect(violations[1]?.path).toBe('src/b.tsx');
  });

  it('returns empty array when all files are formatted', async () => {
    // A clean --list-different run exits 0 and prints nothing. A non-zero exit
    // with empty stdout is a tool that could not run; execTool dies on it.
    execFileMock().mockImplementation(fakeExecFile(() => ''));

    const rule = prettier({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toEqual([]);
  });

  it('passes config file option', async () => {
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => ''));

    const rule = prettier({ cwd: '/project', configFile: '.prettierrc.json' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['--list-different', '.', '--config', '.prettierrc.json']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('passes pattern instead of default dot', async () => {
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => ''));

    const rule = prettier({ cwd: '/project', pattern: 'src' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['--list-different', 'src']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  describe('project runs honour a --files request', () => {
    const spy = execFileMock();
    const argsOf = (): string[] =>
      execFileMock().mock.calls.at(-1)?.[1] as string[];

    it('runs over its own patterns when nothing was requested', async () => {
      spy.mockImplementation(fakeExecFile(() => ''));
      const rule = prettier({ pattern: 'src/**/*.ts', cwd: '/project', bin: 'prettier' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: ['src/a.ts'],
        requestedPaths: null,
      });
      expect(argsOf()).toEqual(['--list-different', 'src/**/*.ts']);
    });

    it('runs over the requested files when there is one', async () => {
      spy.mockImplementation(fakeExecFile(() => ''));
      const rule = prettier({ pattern: 'src/**/*.ts', cwd: '/project', bin: 'prettier' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: ['src/a.ts', 'src/b.ts'],
        requestedPaths: ['src/a.ts', 'src/b.ts'],
      });
      expect(argsOf()).toEqual(['--list-different', 'src/a.ts', 'src/b.ts']);
    });

    it('does not call the tool at all when the request matches none of its files', async () => {
      spy.mockImplementation(fakeExecFile(() => ''));
      const rule = prettier({ pattern: 'src/**/*.ts', cwd: '/project', bin: 'prettier' });
      await rule.project!.run({
        rootDir: '/project',
        changedFiles: ['src/a.ts'],
        requestedPaths: ['src/a.php'],
      });
      // Handing the tool an empty list would make it scan nothing and report
      // success, so the adapter must skip it instead.
      expect(childProcess.execFile).not.toHaveBeenCalled();
    });
  });

  describe('FileFilter integration', () => {
    it('passes FileFilter patterns when --files is active', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = prettier({ cwd: '/project' });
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
        expect.any(String),
        expect.arrayContaining(['--list-different', 'src/app/**', 'src/lib/**']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('uses adapter pattern when FileFilter is null', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = prettier({ cwd: '/project', pattern: 'src/custom' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(spy).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining(['src/custom']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('defaults to ["."] when no pattern and no FileFilter', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = prettier({ cwd: '/project' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(spy).toHaveBeenCalledWith(
        expect.any(String),
        expect.arrayContaining(['.']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('FileFilter patterns override adapter pattern', async () => {
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = prettier({ cwd: '/project', pattern: 'src/everything' });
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

      const callArgs = spy.mock.calls[spy.mock.calls.length - 1]?.[1] as string[];
      expect(callArgs).toContain('src/subset/**');
      expect(callArgs).not.toContain('src/everything');
    });
  });
});

describe('replaces', () => {
  it('names the command it makes unnecessary, so the recipe is generated, not guessed', () => {
    // `gesetz skill` prints this. A declaration that drifts from what the adapter
    // really runs is a small lie told to every agent that reads the skill.
    const entries = prettier({}).replaces ?? [];
    expect(entries.map((entry) => entry.use)).toEqual(['gesetz check --rule prettier']);
    expect(entries.every((entry) => entry.instead.length > 0)).toBe(true);
  });
});
