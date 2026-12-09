import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as childProcess from 'node:child_process';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import { Effect, Layer } from 'effect';
import { phpunit } from '../src/adapter';
import { MemoryFileSystem, ProjectRootLive, FileFilterLive, SyntaxTreeStub, ImportResolverDefault, fakeExecFile } from '@gesetz/core';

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

const PHPUNIT_JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="Tests\\Unit\\ExampleTest" tests="2" assertions="2" failures="1" errors="0" time="0.05">
    <testcase name="it passes" classname="Tests\\Unit\\ExampleTest" file="/project/tests/Unit/ExampleTest.php" line="12" assertions="1" time="0.01"/>
    <testcase name="it fails" classname="Tests\\Unit\\ExampleTest" file="/project/tests/Unit/ExampleTest.php" line="20" assertions="1" time="0.02">
      <failure type="AssertionError" message="Failed asserting that false is true.">Failed asserting that false is true.
at /project/tests/Unit/ExampleTest.php:20</failure>
    </testcase>
  </testsuite>
</testsuites>`;

describe('phpunit', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('maps failed tests to violations from JUnit XML', async () => {
    const tmpFile = nodePath.join(nodeOs.tmpdir(), 'gesetz-phpunit-test-junit.xml');
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(nodePath.dirname(tmpFile));
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(PHPUNIT_JUNIT);
    execFileMock().mockImplementation(fakeExecFile(() => {
      throw Object.assign(new Error('phpunit exited 1'), { status: 1, stdout: '' });
    }));

    const rule = phpunit({ cwd: '/project', label: 'PHPUnit' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe('phpunit');
    expect(violations[0]?.severity).toBe('error');
    expect(violations[0]?.path).toBe('tests/Unit/ExampleTest.php');
    expect(violations[0]?.line).toBe(20);
    expect(violations[0]?.message).toContain('it fails');
    expect(violations[0]?.message).toContain('Failed asserting');
  });

  it('passes the config file when provided', async () => {
    const tmpFile = nodePath.join(nodeOs.tmpdir(), 'gesetz-phpunit-test-junit2.xml');
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(nodePath.dirname(tmpFile));
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('');
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => ''));

    const rule = phpunit({ cwd: '/project', configFile: 'phpunit.xml' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      'vendor/bin/phpunit',
      expect.arrayContaining(['--configuration', 'phpunit.xml']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('returns empty array when JUnit file is empty', async () => {
    const tmpFile = nodePath.join(nodeOs.tmpdir(), 'gesetz-phpunit-test-junit3.xml');
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(nodePath.dirname(tmpFile));
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('');
    execFileMock().mockImplementation(fakeExecFile(() => {
      throw Object.assign(new Error('exit 1'), { status: 1, stdout: '' });
    }));

    const rule = phpunit({ cwd: '/project' });
    const violations = await Effect.runPromise(Effect.provide(rule.run, TestLayer));
    expect(violations).toEqual([]);
  });

  it('passes the filter option as --filter', async () => {
    const tmpFile = nodePath.join(nodeOs.tmpdir(), 'gesetz-phpunit-test-junit4.xml');
    (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(nodePath.dirname(tmpFile));
    (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('');
    const spy = execFileMock();
    spy.mockImplementation(fakeExecFile(() => ''));

    const rule = phpunit({ cwd: '/project', filter: 'testOnlyFeature' });
    await Effect.runPromise(Effect.provide(rule.run, TestLayer));

    expect(spy).toHaveBeenCalledWith(
      'vendor/bin/phpunit',
      expect.arrayContaining(['--filter', 'testOnlyFeature']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  describe('FileFilter integration', () => {
    it('passes FileFilter patterns to phpunit when --files is active', async () => {
      const tmpDir = '/tmp/gesetz-phpunit-filefilter-1';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue(
        '<?xml version="1.0"?><testsuites><testsuite tests="0" failures="0"/></testsuites>',
      );
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = phpunit({ cwd: '/project' });
      await Effect.runPromise(Effect.provide(rule.run,
        Layer.mergeAll(
          MemoryFileSystem({}), SyntaxTreeStub, ImportResolverDefault,
          ProjectRootLive('/project'), FileFilterLive(['tests/Unit/**']),
        ),
      ));

      expect(spy).toHaveBeenCalledWith(
        'vendor/bin/phpunit',
        expect.arrayContaining(['tests/Unit/**']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('uses adapter pattern when FileFilter is null', async () => {
      const tmpDir = '/tmp/gesetz-phpunit-filefilter-2';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('');
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = phpunit({ cwd: '/project', pattern: 'tests/Custom' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      expect(spy).toHaveBeenCalledWith(
        'vendor/bin/phpunit',
        expect.arrayContaining(['tests/Custom']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('FileFilter patterns override adapter pattern', async () => {
      const tmpDir = '/tmp/gesetz-phpunit-filefilter-3';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('');
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = phpunit({ cwd: '/project', pattern: 'tests/Everything' });
      await Effect.runPromise(Effect.provide(rule.run,
        Layer.mergeAll(
          MemoryFileSystem({}), SyntaxTreeStub, ImportResolverDefault,
          ProjectRootLive('/project'), FileFilterLive(['tests/Subset']),
        ),
      ));

      const callArgs = spy.mock.calls[spy.mock.calls.length - 1]?.[1] as string[];
      expect(callArgs).toContain('tests/Subset');
      expect(callArgs).not.toContain('tests/Everything');
    });

    it('runs full suite when no pattern and no FileFilter', async () => {
      const tmpDir = '/tmp/gesetz-phpunit-filefilter-4';
      (nodeFs.mkdtempSync as ReturnType<typeof vi.fn>).mockReturnValue(tmpDir);
      (nodeFs.readFileSync as ReturnType<typeof vi.fn>).mockReturnValue('');
      const spy = execFileMock();
      spy.mockImplementation(fakeExecFile(() => ''));

      const rule = phpunit({ cwd: '/project' });
      await Effect.runPromise(Effect.provide(rule.run, TestLayer));

      // Without patterns, phpunit runs its configured suite
      const callArgs = spy.mock.calls[spy.mock.calls.length - 1]?.[1] as string[];
      const positionalAfterOpts = callArgs.indexOf('--no-progress') + 1;
      const remaining = callArgs.slice(positionalAfterOpts);
      // All remaining args should be config options, not file patterns
      const nonOptArgs = remaining.filter((a) => !a.startsWith('--') && !a.includes('junit.xml'));
      expect(nonOptArgs.length).toBe(0);
    });
  });
});

describe('replaces', () => {
  it('names the command it makes unnecessary, so the recipe is generated, not guessed', () => {
    // `gesetz skill` prints this. A declaration that drifts from what the adapter
    // really runs is a small lie told to every agent that reads the skill.
    const entries = phpunit({}).replaces ?? [];
    expect(entries.map((entry) => entry.use)).toEqual(['gesetz check --rule phpunit']);
    expect(entries.every((entry) => entry.instead.length > 0)).toBe(true);
  });
});
