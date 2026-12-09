import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listRuns, runStoreDir, showRun, type RunResult } from '@gesetz/core';
import { capFindings, formatResult } from '../src/result-format';
import { gitState, startRecording, stepHeadsOf } from '../src/run-record';
import { formatRunLine, formatShownRun } from '../src/runs';

const DIST_MAIN = nodePath.resolve(__dirname, '../dist/main.js');

let dir: string;
let runs: string;

beforeEach(() => {
  dir = mkdtempSync(nodePath.join(tmpdir(), 'gesetz-record-'));
  runs = mkdtempSync(nodePath.join(tmpdir(), 'gesetz-record-runs-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(runs, { recursive: true, force: true });
});

const engineResult = (): RunResult => ({
  byRule: [
    {
      ruleId: 'r',
      description: 'R',
      category: 'cleanup',
      violations: [
        { message: 'bad', path: 'a.ts', line: 1, lineText: 'x', severity: 'error', source: 'core' },
      ],
    },
  ],
  byCategory: [
    {
      category: 'cleanup',
      score: 9,
      errors: 1,
      warnings: 0,
      infos: 0,
      totalViolations: 1,
      ruleIds: ['r'],
      passing: false,
    },
  ],
  totalViolations: 1,
  passing: false,
  steps: [
    {
      id: 'r',
      label: 'R',
      category: 'cleanup',
      kind: 'per-file',
      tool: null,
      outcome: 'ran',
      durationMs: null,
      files: 1,
      error: null,
    },
  ],
  filesChecked: 1,
});

const input = (over: Partial<Parameters<typeof startRecording>[0]> = {}) => ({
  root: dir,
  runId: 'run-1',
  startedBy: 'test',
  request: { files: null, rules: null, since: null, shard: null },
  codeFingerprint: 'fp',
  rules: [],
  events: undefined,
  env: { GESETZ_RUNS: runs },
  ...over,
});

describe('recording a check', () => {
  it('writes the events and stores the run, its finding body with its line text', () => {
    const events = nodePath.join(dir, 'events.ndjson');
    const recorder = startRecording(input({ events }));
    recorder.emit({ type: 'scan.progress', done: 1, total: 1 });
    const report = recorder.finish(engineResult(), { cleanup: 10 });
    expect(report.status).toBe('failed');
    expect(report.run).toMatchObject({
      id: 'run-1',
      startedBy: 'test',
      codeFingerprint: 'fp',
      root: dir,
    });
    expect(report.categories[0]?.threshold).toBe(10);

    const lines = readFileSync(events, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string });
    expect(lines.map((line) => line.type)).toEqual(['run.started', 'scan.progress', 'run.ended']);

    const store = runStoreDir(runs, dir);
    expect(listRuns(store).map((entry) => [entry.id, entry.startedBy])).toEqual([
      ['run-1', 'test'],
    ]);
    expect(showRun(store, 'run-1')?.findings).toHaveLength(1);
    expect(
      readFileSync(
        nodePath.join(store, 'findings', `${report.run.startedAt.slice(0, 7)}.ndjson`),
        'utf8',
      ),
    ).toContain('"lineText":"x"');
  });

  it('records nothing with GESETZ_RUNS=off, and still answers', () => {
    const recorder = startRecording(input({ env: { GESETZ_RUNS: 'off' } }));
    expect(recorder.storeDir).toBeNull();
    expect(recorder.finish(engineResult(), {}).status).toBe('failed');
    expect(existsSync(nodePath.join(runs, 'a'))).toBe(false);
  });

  it('warns once and goes on when it cannot write', () => {
    const warnings: string[] = [];
    writeFileSync(nodePath.join(dir, 'blocker'), '');
    const recorder = startRecording(
      input({
        env: { GESETZ_RUNS: nodePath.join(dir, 'blocker', 'runs') },
        events: nodePath.join(dir, 'blocker', 'events.ndjson'),
        warn: (message) => warnings.push(message),
      }),
    );
    recorder.emit({ type: 'scan.progress', done: 1, total: 1 });
    recorder.finish(engineResult(), {});
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/the check goes on without its record/);
  });

  it('reads the git state, and says nothing outside git', () => {
    expect(gitState(dir)).toEqual({ head: null, dirty: false });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        'x',
      ],
      { cwd: dir },
    );
    const state = gitState(dir);
    expect(state.head).toMatch(/^[0-9a-f]{40}$/);
    expect(state.dirty).toBe(false);
  });

  it('describes the steps a run is about to take', () => {
    expect(
      stepHeadsOf([
        {
          id: 'x',
          description: 'X',
          category: 'lint',
          tool: 'oxlint',
          run: undefined as never,
          project: { patterns: [], run: async () => [] },
        },
      ]),
    ).toEqual([{ id: 'x', label: 'X', category: 'lint', kind: 'tool', tool: 'oxlint' }]);
  });
});

describe('printing a result', () => {
  it('caps the printed findings, and keeps the totals', () => {
    const recorder = startRecording(input({ env: { GESETZ_RUNS: 'off' } }));
    const report = recorder.finish(engineResult(), {});
    expect(capFindings(report, 0).findings).toEqual([]);
    expect(capFindings(report, 0).totals.errors).toBe(1);
    expect(capFindings(report, undefined)).toBe(report);
    expect(JSON.parse(formatResult(report, 5)).format).toBe('gesetz.result/2');
  });

  it('lists and shows runs for a person', () => {
    const recorder = startRecording(input());
    const report = recorder.finish(engineResult(), {});
    const store = runStoreDir(runs, dir);
    const [entry] = listRuns(store);
    expect(formatRunLine(entry!)).toContain('FAIL  1 errors, 0 warnings  test');
    const shown = formatShownRun(showRun(store, report.run.id)!);
    expect(shown).toContain('failed  r  1e 0w');
    expect(shown).toContain('error a.ts:1  r: bad');
  });
});

describe('gesetz check records the run, and gesetz runs reads it', () => {
  it('records a check, names it, and lists and shows it', () => {
    if (!existsSync(DIST_MAIN)) {
      console.warn(`skipping: ${DIST_MAIN} not built`);
      return;
    }
    writeFileSync(
      nodePath.join(dir, 'gesetz.config.ts'),
      "export default { projectRoot: __dirname, rules: [], exemptions: [], baseline: {}, thresholds: [], adapters: [], daemon: false, tsConfigPath: 'tsconfig.json', storage: { kind: 'memory' } };\n",
    );
    const env = { ...process.env, GESETZ_RUNS: runs };
    const check = spawnSync(
      process.execPath,
      [
        DIST_MAIN,
        'check',
        '--format=json',
        '--run-id',
        'named-run',
        '--started-by',
        'tester',
        '--standalone',
      ],
      { cwd: dir, env, encoding: 'utf8' },
    );
    const report = JSON.parse(check.stdout.trim().split('\n').at(-1) ?? '{}') as {
      run: { id: string; startedBy: string };
    };
    expect(report.run).toMatchObject({ id: 'named-run', startedBy: 'tester' });

    const listed = spawnSync(process.execPath, [DIST_MAIN, 'runs', '--json'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    expect(listed.stdout).toContain('"id":"named-run"');
    const shown = spawnSync(process.execPath, [DIST_MAIN, 'runs', 'show', '--json', 'named-run'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    expect((JSON.parse(shown.stdout) as { run: { id: string } }).run.id).toBe('named-run');
    const missing = spawnSync(process.execPath, [DIST_MAIN, 'runs', 'show', 'nope'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    expect(missing.status).toBe(1);

    const bad = spawnSync(process.execPath, [DIST_MAIN, 'check', '--run-id', '../x'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('--run-id must be');
  }, 60_000);
});
