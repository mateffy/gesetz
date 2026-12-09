import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import * as nodeFs from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { Effect } from 'effect';
import type { ProjectRuleContext, StepProgress, Violation } from '@gesetz/core';
import { defineConfig, runAll } from '@gesetz/core';
import { command, parseUnixOutput } from '../src/adapter';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-command-'));
  await mkdir(nodePath.join(root, 'web/src'), { recursive: true });
  await writeFile(nodePath.join(root, 'web/src/a.ts'), 'export const a = 1;\n');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const context = (
  progress: StepProgress[] = [],
  findings: Violation[][] = [],
): ProjectRuleContext => ({
  rootDir: root,
  changedFiles: [],
  requestedPaths: null,
  progress: (step) => progress.push(step),
  findings: (found) => findings.push([...found]),
});

const runRule = async (
  options: Parameters<typeof command>[0],
  ctx: ProjectRuleContext = context(),
): Promise<readonly Violation[]> => {
  const rule = command(options);
  const outcome = await rule.project?.run(ctx);
  if (outcome === undefined) throw new Error('no project run');
  return 'violations' in outcome ? outcome.violations : outcome;
};

describe('command: the exit status decides with parse none', () => {
  it('passes a command that exits 0', async () => {
    expect(await runRule({ id: 'ok', run: 'echo fine' })).toEqual([]);
  });

  it('fails a command that exits non-zero, quoting the end of its output', async () => {
    const found = await runRule({ id: 'build', run: 'echo one; echo broke >&2; exit 2' });
    expect(found).toHaveLength(1);
    expect(found[0]?.message).toContain('exited with status 2');
    expect(found[0]?.message).toContain('broke');
    expect(found[0]?.rule).toBe('build');
    expect(found[0]?.path).toBe('.');
  });

  it('treats a command the shell cannot find as an error, never a pass', async () => {
    await expect(runRule({ id: 'missing', run: 'gesetz-no-such-tool-xyz --x' })).rejects.toThrow(
      /could not run \(exit 127\)/,
    );
  });

  it('reports an error step through the engine when the command cannot run', async () => {
    const config = defineConfig({
      projectRoot: root,
      storage: { kind: 'memory' },
      rules: [command({ id: 'missing', run: 'gesetz-no-such-tool-xyz', category: 'build' })],
    });
    const result = await Effect.runPromise(runAll(config));
    expect(result.failedRules).toEqual(['missing']);
    expect(result.passing).toBe(false);
  });

  it('runs in its cwd, relative to the project root', async () => {
    const found = await runRule({ id: 'where', run: 'pwd; exit 1', cwd: 'web' });
    expect(found[0]?.message).toContain(nodePath.join(root, 'web'));
  });
});

describe('command: the parsers', () => {
  it('reads file:line:column findings, with paths relative to the project root', async () => {
    const found = await runRule({
      id: 'lint',
      cwd: 'web',
      parse: 'unix',
      run: 'echo "src/a.ts:3:5: warning: odd"; echo "src/a.ts:7: broken"; echo noise; exit 1',
    });
    expect(found).toEqual([
      expect.objectContaining({
        path: 'web/src/a.ts',
        line: 3,
        column: 5,
        severity: 'warn',
        message: 'odd',
      }),
      expect.objectContaining({
        path: 'web/src/a.ts',
        line: 7,
        severity: 'error',
        message: 'broken',
      }),
    ]);
  });

  it('parseUnixOutput reads the plain form and maps severities', () => {
    expect(
      parseUnixOutput('a.ts:1:2: info: fyi\nb.ts:3: note: hm\nc.ts:4: error: no\nnot a finding', {
        cwd: '/p',
        rootDir: '/p',
        ruleId: 'r',
      }).map((violation) => [violation.path, violation.line, violation.severity]),
    ).toEqual([
      ['a.ts', 1, 'info'],
      ['b.ts', 3, 'info'],
      ['c.ts', 4, 'error'],
    ]);
  });

  it("reads tsc diagnostics through the tsc adapter's parser", async () => {
    const found = await runRule({
      id: 'types',
      parse: 'tsc',
      cwd: 'web',
      run: "echo \"src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\"; exit 2",
    });
    expect(found).toEqual([
      expect.objectContaining({ path: 'web/src/a.ts', line: 1, code: 'TS2322', rule: 'types' }),
    ]);
  });

  it("reads a vitest JSON report through the vitest adapter's parser", async () => {
    const report = JSON.stringify({
      numFailedTests: 1,
      testResults: [
        {
          name: nodePath.join(root, 'web/src/a.test.ts'),
          assertionResults: [
            {
              fullName: 'a adds',
              title: 'adds',
              status: 'failed',
              failureMessages: ['expected 1 to be 2'],
            },
            { fullName: 'a keeps', title: 'keeps', status: 'passed', failureMessages: [] },
          ],
        },
      ],
    });
    await writeFile(nodePath.join(root, 'report.json'), report);
    const found = await runRule({
      id: 'test',
      parse: 'vitest-json',
      cwd: 'web',
      run: `cat ${JSON.stringify(nodePath.join(root, 'report.json'))}; exit 1`,
    });
    expect(found).toEqual([
      expect.objectContaining({ path: 'web/src/a.test.ts', message: 'a adds: expected 1 to be 2' }),
    ]);
  });

  it('reads a JUnit report the command writes, and never a stale one', async () => {
    const xml =
      '<testsuites><testsuite name="s" file="tests/a.test.php">' +
      '<testcase name="adds" file="tests/a.test.php" line="4"><failure message="boom">boom</failure></testcase>' +
      '</testsuite></testsuites>';
    await writeFile(nodePath.join(root, 'junit.src.xml'), xml);
    const found = await runRule({
      id: 'phpunit',
      parse: 'junit',
      report: 'junit.xml',
      run: 'cp junit.src.xml junit.xml; exit 1',
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.rule).toBe('phpunit');

    // The report from that run is still on disk; a run that writes none must not read it.
    expect(nodeFs.existsSync(nodePath.join(root, 'junit.xml'))).toBe(true);
    await expect(
      runRule({ id: 'phpunit', parse: 'junit', report: 'junit.xml', run: 'exit 1' }),
    ).rejects.toThrow(/wrote no JUnit report/);
  });

  it('refuses a JUnit parser without a report path', async () => {
    await expect(runRule({ id: 'j', parse: 'junit', run: 'true' })).rejects.toThrow(/names none/);
  });

  it('fails a non-zero exit that no parser could place', async () => {
    const found = await runRule({ id: 'lint', parse: 'unix', run: 'echo garbled; exit 3' });
    expect(found[0]?.message).toContain('exited with status 3: garbled');
  });
});

describe('command: what it tells the engine', () => {
  it('reports progress and its findings as it ends', async () => {
    const progress: StepProgress[] = [];
    const findings: Violation[][] = [];
    await runRule(
      { id: 'lint', parse: 'unix', run: 'echo "a.ts:1: bad"; exit 1' },
      context(progress, findings),
    );
    expect(progress).toEqual([
      { done: 0, total: 1, unit: 'commands' },
      { done: 1, total: 1, unit: 'commands' },
    ]);
    expect(findings).toHaveLength(1);
  });

  it('names what it replaces, and covers every file unless told otherwise', () => {
    const rule = command({ id: 'test', run: 'pnpm test', category: 'tests' });
    expect(rule.replaces).toEqual([{ instead: 'pnpm test', use: 'gesetz check --rule test' }]);
    expect(rule.project?.patterns).toEqual(['**/*']);
    expect(rule.description).toBe('pnpm test');
    expect(rule.category).toBe('tests');
    expect(
      command({ id: 'b', run: 'x', patterns: ['web'], label: 'Build' }).project?.patterns,
    ).toEqual(['web/**/*']);
  });

  it('cannot run outside a check', async () => {
    const rule = command({ id: 'x', run: 'true' });
    await expect(Effect.runPromise(rule.run as Effect.Effect<unknown>)).rejects.toThrow(
      /runs as a project rule/,
    );
  });
});
