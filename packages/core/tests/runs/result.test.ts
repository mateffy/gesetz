import { describe, expect, it } from 'vitest';
import { buildRunResultV2, findingOf, lineTextsOf, stepStatus } from '../../src/runs/result';
import type { RunResult, StepRecord } from '../../src/engine/result';
import type { Violation } from '../../src/engine/rule';
import type { RunInfo } from '../../src/runs/format';

const run: RunInfo = {
  id: '01TEST',
  root: '/project',
  startedAt: '2026-12-09T10:00:00.000Z',
  endedAt: '2026-12-09T10:00:01.000Z',
  git: { head: 'abc', dirty: false },
  request: { files: null, rules: null, since: null, shard: null },
  gesetz: '3.0.0',
  codeFingerprint: 'fp',
  startedBy: 'direct',
};

const v = (over: Partial<Violation> = {}): Violation => ({
  message: 'bad',
  path: 'src/a.ts',
  line: 3,
  severity: 'error',
  source: 'core',
  ...over,
});

const record = (id: string, over: Partial<StepRecord> = {}): StepRecord => ({
  id,
  label: id,
  category: 'cleanup',
  kind: 'per-file',
  tool: null,
  outcome: 'ran',
  durationMs: null,
  files: 4,
  error: null,
  ...over,
});

function result(over: Partial<RunResult> = {}): RunResult {
  return {
    byRule: [
      {
        ruleId: 'a',
        description: 'A',
        category: 'cleanup',
        violations: [v(), v({ severity: 'warn', line: 9 })],
      },
      { ruleId: 'b', description: 'B', category: 'cleanup', violations: [] },
      { ruleId: 'lint', description: 'Lint', category: 'lint', violations: [] },
    ],
    byCategory: [
      {
        category: 'cleanup',
        score: 8.5,
        errors: 1,
        warnings: 1,
        infos: 0,
        totalViolations: 2,
        ruleIds: ['a', 'b'],
        passing: false,
      },
    ],
    totalViolations: 2,
    passing: false,
    steps: [
      record('a'),
      record('b', { outcome: 'cached' }),
      record('lint', {
        kind: 'tool',
        tool: 'oxlint',
        outcome: 'error',
        error: 'oxlint could not run',
        durationMs: 12,
      }),
      record('skipped-one', { outcome: 'skipped', files: 0 }),
    ],
    filesChecked: 10,
    failedRules: ['lint'],
    ...over,
  };
}

describe('buildRunResultV2', () => {
  it('reports each step with its status, counts and its own findings', () => {
    const report = buildRunResultV2(result(), run, { thresholds: { cleanup: 10 } });
    expect(report.format).toBe('gesetz.result/2');
    expect(report.run).toEqual(run);
    expect(
      report.steps.map((step) => [step.id, step.status, step.counts.errors, step.counts.warnings]),
    ).toEqual([
      ['a', 'failed', 1, 1],
      ['b', 'cached', 0, 0],
      ['lint', 'error', 0, 0],
      ['skipped-one', 'skipped', 0, 0],
    ]);
    expect(report.steps[2]).toMatchObject({
      kind: 'tool',
      tool: 'oxlint',
      durationMs: 12,
      error: 'oxlint could not run',
    });
    expect(
      report.findings.map((finding) => [finding.step, finding.severity, finding.line]),
    ).toEqual([
      ['a', 'error', 3],
      ['a', 'warn', 9],
    ]);
    expect(report.categories).toEqual([
      {
        name: 'cleanup',
        score: 8.5,
        threshold: 10,
        passed: false,
        errors: 1,
        warnings: 1,
        infos: 0,
      },
    ]);
    expect(report.totals).toEqual({
      steps: 4,
      passed: 0,
      failed: 1,
      errored: 1,
      cached: 1,
      errors: 1,
      warnings: 1,
      infos: 0,
      files: 10,
    });
    // A rule that could not run makes the run an error, not a failure.
    expect(report.status).toBe('error');
  });

  it('passes a passing run, and fails one that is not', () => {
    const clean = result({
      failedRules: undefined,
      passing: true,
      byRule: [],
      steps: [record('a')],
    });
    expect(buildRunResultV2(clean, run).status).toBe('passed');
    const red = result({ failedRules: undefined, steps: [record('a'), record('b')] });
    expect(buildRunResultV2(red, run).status).toBe('failed');
  });

  it('defaults a category threshold to 7', () => {
    expect(buildRunResultV2(result(), run).categories[0]?.threshold).toBe(7);
  });

  it('builds steps from the rules when the engine reported none', () => {
    const report = buildRunResultV2(result({ steps: undefined }), run);
    expect(report.steps.map((step) => [step.id, step.status])).toEqual([
      ['a', 'failed'],
      ['b', 'passed'],
      ['lint', 'error'],
    ]);
  });
});

describe('findings', () => {
  it('gives a finding the same id when only its line number moved', () => {
    const first = findingOf('a', v({ line: 3, lineText: 'const x = 1;' }));
    const moved = findingOf('a', v({ line: 30, lineText: 'const x = 1;' }));
    const other = findingOf('a', v({ line: 3, lineText: 'const y = 2;' }));
    expect(moved.id).toBe(first.id);
    expect(other.id).not.toBe(first.id);
  });

  it('carries the code, the end of the range and the fix', () => {
    const finding = findingOf(
      'a',
      v({ code: 'TS2345', endLine: 4, endColumn: 2, column: 1, fix: 'do this' }),
    );
    expect(finding).toMatchObject({
      code: 'TS2345',
      endLine: 4,
      endColumn: 2,
      column: 1,
      fix: 'do this',
    });
    expect(findingOf('a', v({ severity: 'info' })).severity).toBe('info');
  });

  it('maps each finding id to its line text', () => {
    const texts = lineTextsOf(
      result({
        byRule: [
          {
            ruleId: 'a',
            description: 'A',
            category: undefined,
            violations: [v({ lineText: 'x()' }), v({ line: undefined })],
          },
        ],
      }),
    );
    expect([...texts.values()]).toEqual(['x()', null]);
  });
});

describe('stepStatus', () => {
  it('ranks error, skipped, failed, cached, passed', () => {
    const none = { errors: 0, warnings: 0, infos: 0 };
    expect(stepStatus(record('a', { outcome: 'error' }), { ...none, errors: 2 })).toBe('error');
    expect(stepStatus(record('a', { outcome: 'skipped' }), none)).toBe('skipped');
    expect(stepStatus(record('a', { outcome: 'cached' }), { ...none, errors: 1 })).toBe('failed');
    expect(stepStatus(record('a', { outcome: 'cached' }), { ...none, warnings: 3 })).toBe('cached');
    expect(stepStatus(record('a'), none)).toBe('passed');
  });
});
