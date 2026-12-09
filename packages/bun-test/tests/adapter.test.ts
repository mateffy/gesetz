import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as childProcess from 'node:child_process';
import * as nodeFs from 'node:fs';

import { Effect, Layer } from 'effect';
import { bunTest } from '../src/adapter';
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

vi.mock('node:fs', async () => {
  const actual = await vi.importActual('node:fs');
  return {
    ...actual,
    mkdtempSync: vi.fn(),
    readFileSync: vi.fn(),
    rmSync: vi.fn(),
  };
});

const JUNIT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="math.test" tests="2" failures="1" errors="0">
    <testcase name="adds numbers" classname="math.test" file="/project/src/math.test.ts" line="10" assertions="1"/>
    <testcase name="subtracts numbers" classname="math.test" file="/project/src/math.test.ts" line="20" assertions="1">
      <failure message="expected 3 to be 5">expected 3 to be 5\nat /project/src/math.ts:25:10</failure>
    </testcase>
  </testsuite>
</testsuites>`;

describe('bun-test adapter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('parses failed tests from JUnit XML', async () => {
    const tmpDir = '/tmp/gesetz-bun-test-1';
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(JUNIT_XML);
    execFileMock().mockImplementation(fakeExecFile(() => ''));

    const rule = bunTest({ cwd: '/project', label: 'bun:test' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe('bun-test');
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.message).toContain('subtracts numbers');
    expect(violations[0]?.path).toBe('src/math.test.ts');
    expect(violations[0]?.line).toBe(20);
  });

  it('returns empty array when all tests pass', async () => {
    const tmpDir = '/tmp/gesetz-bun-test-2';
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      '<?xml version="1.0"?><testsuites><testsuite tests="1" failures="0"/></testsuites>',
    );
    execFileMock().mockImplementation(fakeExecFile(() => ''));

    const rule = bunTest({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toEqual([]);
  });

  it('passes pattern as positional args', async () => {
    const tmpDir = '/tmp/gesetz-bun-test-3';
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
      '<?xml version="1.0"?><testsuites><testsuite tests="0" failures="0"/></testsuites>',
    );
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => ''));

    const rule = bunTest({ cwd: '/project', pattern: 'src/utils' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      'bun',
      expect.arrayContaining([
        'test',
        '--reporter=junit',
        'src/utils',
        expect.stringContaining('--reporter-outfile='),
      ]),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('reports a violation when the JUnit file is unreadable', async () => {
    const tmpDir = '/tmp/gesetz-bun-test-4';
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('ENOENT');
    });
    execFileMock().mockImplementation(fakeExecFile(() => ''));

    const rule = bunTest({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toHaveLength(1);
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.message).toContain('nothing was checked');
  });

  describe('FileFilter integration', () => {
    it('passes FileFilter patterns to bun when --files is active', async () => {
      const tmpDir = '/tmp/gesetz-bun-filefilter-1';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
        '<?xml version="1.0"?><testsuites><testsuite tests="0" failures="0"/></testsuites>',
      );
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = bunTest({ cwd: '/project' });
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
        'bun',
        expect.arrayContaining(['src/app/**', 'src/lib/**']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('uses adapter pattern when FileFilter is null', async () => {
      const tmpDir = '/tmp/gesetz-bun-filefilter-2';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
        '<?xml version="1.0"?><testsuites><testsuite tests="0" failures="0"/></testsuites>',
      );
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = bunTest({ cwd: '/project', pattern: 'src/custom' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(spy).toHaveBeenCalledWith(
        'bun',
        expect.arrayContaining(['src/custom']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('runs default matching when no pattern and no FileFilter', async () => {
      const tmpDir = '/tmp/gesetz-bun-filefilter-3';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
        '<?xml version="1.0"?><testsuites><testsuite tests="0" failures="0"/></testsuites>',
      );
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = bunTest({ cwd: '/project' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      // Without patterns, bun test runs its default matching
      const callArgs = spy.mock.calls[spy.mock.calls.length - 1]?.[1] as string[];
      const positionalArgs = callArgs.filter(
        (a) => !a.startsWith('--') && a !== 'bun' && a !== 'test' && !a.includes('junit.xml'),
      );
      expect(positionalArgs.length).toBe(0);
    });

    it('FileFilter patterns override adapter pattern', async () => {
      const tmpDir = '/tmp/gesetz-bun-filefilter-4';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
        '<?xml version="1.0"?><testsuites><testsuite tests="0" failures="0"/></testsuites>',
      );
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = bunTest({ cwd: '/project', pattern: 'src/everything' });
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
