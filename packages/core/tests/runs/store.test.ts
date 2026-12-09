import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  existsSync,
  rmSync,
  utimesSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Finding, RunInfo, RunResultV2 } from '../../src/runs/format';
import { isValidRunId, newRunId, runStoreDir, runsBaseDir } from '../../src/runs/ids';
import { listRuns, readFindingBodies, showRun } from '../../src/runs/read';
import {
  beginRun,
  liveFileOf,
  occurrencesOf,
  recordRun,
  sweepAbandoned,
} from '../../src/runs/store';
import { compactIfDue, compactRuns } from '../../src/runs/compact';
import { withStoreLock } from '../../src/runs/files';
import { defaultCacheDir } from '../../src/engine/cache-path';

let base: string;
let dir: string;

beforeEach(() => {
  base = mkdtempSync(nodePath.join(tmpdir(), 'gesetz-runs-'));
  dir = runStoreDir(base, '/project');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const info = (
  id: string,
  startedAt = '2026-12-09T10:00:00.000Z',
  files: string[] | null = null,
): RunInfo => ({
  id,
  root: '/project',
  startedAt,
  endedAt: startedAt,
  git: { head: 'abc', dirty: false },
  request: { files, rules: null, since: null, shard: null },
  gesetz: '3.0.0',
  codeFingerprint: 'fp',
  startedBy: 'direct',
});

const finding = (id: string, line: number): Finding => ({
  id,
  step: 'a',
  severity: 'error',
  path: 'src/a.ts',
  line,
  column: 1,
  endLine: null,
  endColumn: null,
  message: `bad ${id}`,
  code: null,
  fix: null,
  source: 'core',
});

const result = (run: RunInfo, findings: Finding[]): RunResultV2 => ({
  format: 'gesetz.result/2',
  run,
  status: findings.length === 0 ? 'passed' : 'failed',
  steps: [],
  categories: [],
  findings,
  totals: {
    steps: 0,
    passed: 0,
    failed: 0,
    errored: 0,
    cached: 0,
    errors: findings.length,
    warnings: 0,
    infos: 0,
    files: 1,
  },
});

describe('where runs live', () => {
  it('is under the cache directory, moved by GESETZ_RUNS, and off with GESETZ_RUNS=off', () => {
    expect(runsBaseDir({})).toBe(nodePath.join(defaultCacheDir(), 'runs'));
    expect(runsBaseDir({ GESETZ_RUNS: '/r' })).toBe('/r');
    expect(runsBaseDir({ GESETZ_RUNS: 'off' })).toBeNull();
    expect(runStoreDir('/r', '/a')).not.toBe(runStoreDir('/r', '/b'));
    expect(runStoreDir('/r', '/a/')).toBe(runStoreDir('/r', '/a'));
  });

  it('names runs with time-ordered ids and accepts only plain names', () => {
    const first = newRunId(1_000);
    const second = newRunId(2_000);
    expect(first).toHaveLength(26);
    expect(first < second).toBe(true);
    expect(isValidRunId(first)).toBe(true);
    expect(isValidRunId('run_1-a')).toBe(true);
    expect(isValidRunId('../x')).toBe(false);
    expect(isValidRunId('')).toBe(false);
  });
});

describe('recording a run', () => {
  it('keeps the live events while it runs and removes them when it is recorded', () => {
    const live = beginRun(dir, info('r1'), [
      { id: 'a', label: 'A', category: null, kind: 'per-file', tool: null },
    ]);
    live.append({ type: 'scan.progress', done: 1, total: 2 });
    const lines = readFileSync(liveFileOf(dir, 'r1'), 'utf8').trim().split('\n');
    expect(lines.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual([
      'run.started',
      'scan.progress',
    ]);
    expect(JSON.parse(readFileSync(nodePath.join(dir, 'root.json'), 'utf8'))).toEqual({
      root: '/project',
      format: 'gesetz.runs/1',
    });

    recordRun(dir, result(info('r1'), [finding('f1', 3)]));
    expect(existsSync(liveFileOf(dir, 'r1'))).toBe(false);
    expect(
      listRuns(dir).map((entry) => [entry.id, entry.status, entry.file, entry.sameAs]),
    ).toEqual([['r1', 'failed', 'runs/2026-12/r1.json', null]]);
  });

  it('keeps a finding body once, references it from each run, and resolves it on show', () => {
    recordRun(
      dir,
      result(info('r1'), [finding('f1', 3), finding('f2', 4)]),
      new Map([['f1', 'x()']]),
    );
    recordRun(
      dir,
      result(info('r2', '2026-12-09T10:01:00.000Z', ['src/a.ts']), [finding('f1', 7)]),
    );
    const bodies = readFindingBodies(dir);
    expect([...bodies.keys()]).toEqual(['f1', 'f2']);
    expect(bodies.get('f1')?.lineText).toBe('x()');
    expect(bodies.get('f2')?.lineText).toBeNull();
    const lines = readFileSync(nodePath.join(dir, 'findings', '2026-12.ndjson'), 'utf8')
      .trim()
      .split('\n');
    expect(lines).toHaveLength(2);

    const shown = showRun(dir, 'r2');
    expect(shown?.findings.map((item) => [item.id, item.line, item.message])).toEqual([
      ['f1', 7, 'bad f1'],
    ]);
    expect(showRun(dir, 'missing')).toBeNull();
  });

  it('stores a repeat of the previous run with the same request as sameAs, and resolves it', () => {
    recordRun(dir, result(info('r1'), [finding('f1', 3)]));
    const repeat = recordRun(
      dir,
      result(info('r2', '2026-12-09T10:01:00.000Z'), [finding('f1', 3)]),
    );
    const third = recordRun(
      dir,
      result(info('r3', '2026-12-09T10:02:00.000Z'), [finding('f1', 3)]),
    );
    expect(repeat.sameAs).toBe('r1');
    // The chain points at the run that holds the list, not at the previous pointer.
    expect(third.sameAs).toBe('r1');
    const stored = JSON.parse(
      readFileSync(nodePath.join(dir, 'runs', '2026-12', 'r3.json'), 'utf8'),
    ) as { ids: unknown[]; at: unknown[] };
    expect(stored.ids).toEqual([]);
    expect(stored.at).toEqual([]);
    expect(showRun(dir, 'r3')?.findings.map((item) => item.id)).toEqual(['f1']);

    // A moved finding is a different list; a different request never shares.
    expect(
      recordRun(dir, result(info('r4', '2026-12-09T10:03:00.000Z'), [finding('f1', 4)])).sameAs,
    ).toBeNull();
    expect(
      recordRun(dir, result(info('r5', '2026-12-09T10:04:00.000Z', ['x']), [finding('f1', 4)]))
        .sameAs,
    ).toBeNull();
  });

  it('lists the runs after a given one', () => {
    recordRun(dir, result(info('r1'), []));
    recordRun(dir, result(info('r2', '2026-12-09T10:01:00.000Z'), []));
    recordRun(dir, result(info('r3', '2026-12-09T10:02:00.000Z'), []));
    expect(listRuns(dir, 'r1').map((entry) => entry.id)).toEqual(['r2', 'r3']);
    expect(listRuns(dir, 'r0').map((entry) => entry.id)).toEqual(['r1', 'r2', 'r3']);
  });

  it('ignores a torn last line of the index', () => {
    recordRun(dir, result(info('r1'), []));
    writeFileSync(
      nodePath.join(dir, 'index.ndjson'),
      `${readFileSync(nodePath.join(dir, 'index.ndjson'), 'utf8')}{"id":"r2`,
    );
    expect(listRuns(dir).map((entry) => entry.id)).toEqual(['r1']);
  });

  it('encodes occurrences against an id table', () => {
    expect(
      occurrencesOf({ findings: [finding('f1', 1), finding('f2', 2), finding('f1', 9)] }),
    ).toEqual({
      ids: ['f1', 'f2'],
      at: [
        [0, 1, 1, null, null],
        [1, 2, 1, null, null],
        [0, 9, 1, null, null],
      ],
    });
  });
});

describe('abandoned runs', () => {
  it('marks a run whose process is gone and whose file went quiet, keeping its ended steps', () => {
    const live = beginRun(dir, info('dead'), [
      { id: 'a', label: 'A', category: null, kind: 'per-file', tool: null },
      { id: 'b', label: 'B', category: null, kind: 'tool', tool: 'oxlint' },
    ]);
    live.append({
      type: 'step.ended',
      step: 'a',
      status: 'passed',
      durationMs: 5,
      counts: { errors: 0, warnings: 0, infos: 0 },
      error: null,
    });
    // A process that does not exist, and a file untouched for two minutes.
    const path = liveFileOf(dir, 'dead');
    const lines = readFileSync(path, 'utf8').split('\n');
    const head = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    lines[0] = JSON.stringify({ ...head, pid: 2_147_483_646 });
    writeFileSync(path, lines.join('\n'));
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(path, old, old);

    expect(sweepAbandoned(dir)).toEqual(['dead']);
    const shown = showRun(dir, 'dead');
    expect(shown?.status).toBe('abandoned');
    expect(shown?.steps.map((step) => [step.id, step.status, step.error])).toEqual([
      ['a', 'passed', null],
      ['b', 'error', 'the run ended before this step did'],
    ]);
    expect(existsSync(path)).toBe(false);
  });

  it('leaves a run alone while its process lives or its file is fresh', () => {
    beginRun(dir, info('alive'), []);
    expect(sweepAbandoned(dir, Date.now() + 120_000)).toEqual([]);
    expect(sweepAbandoned(dir)).toEqual([]);
  });

  it('drops a live file that never had a start line', () => {
    mkdirSync(nodePath.join(dir, 'live'), { recursive: true });
    const path = liveFileOf(dir, 'junk');
    writeFileSync(path, '');
    const old = (Date.now() - 120_000) / 1000;
    utimesSync(path, old, old);
    expect(sweepAbandoned(dir)).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });
});

describe('compaction', () => {
  it('packs the months before this one, and every run still reads', () => {
    recordRun(dir, result(info('old1', '2026-10-02T10:00:00.000Z'), [finding('f1', 1)]));
    recordRun(dir, result(info('old2', '2026-11-02T10:00:00.000Z'), [finding('f2', 2)]));
    recordRun(dir, result(info('new1', '2026-12-02T10:00:00.000Z'), [finding('f3', 3)]));

    const packed = compactRuns(dir, new Date('2026-12-09T00:00:00.000Z'));
    expect(packed.sort()).toEqual([
      'findings/2026-10.ndjson',
      'findings/2026-11.ndjson',
      'runs/2026-10',
      'runs/2026-11',
    ]);
    expect(readdirSync(nodePath.join(dir, 'runs')).sort()).toEqual([
      '2026-10.ndjson.gz',
      '2026-11.ndjson.gz',
      '2026-12',
    ]);
    const pack = gunzipSync(readFileSync(nodePath.join(dir, 'runs', '2026-10.ndjson.gz'))).toString(
      'utf8',
    );
    expect(pack).toContain('"old1"');

    expect(showRun(dir, 'old1')?.findings.map((item) => item.id)).toEqual(['f1']);
    expect(showRun(dir, 'old2')?.findings.map((item) => item.id)).toEqual(['f2']);
    expect(showRun(dir, 'new1')?.findings.map((item) => item.id)).toEqual(['f3']);
    // A body packed away is still known: it is not written again.
    recordRun(dir, result(info('new2', '2026-12-03T10:00:00.000Z', ['y']), [finding('f1', 5)]));
    expect(readFileSync(nodePath.join(dir, 'findings', '2026-12.ndjson'), 'utf8')).not.toContain(
      '"f1"',
    );
  });

  it('adds to an existing pack instead of replacing it', () => {
    recordRun(dir, result(info('a1', '2026-10-02T10:00:00.000Z'), []));
    compactRuns(dir, new Date('2026-12-09T00:00:00.000Z'));
    mkdirSync(nodePath.join(dir, 'runs', '2026-10'), { recursive: true });
    recordRun(dir, result(info('a2', '2026-10-03T10:00:00.000Z'), []));
    compactRuns(dir, new Date('2026-12-09T00:00:00.000Z'));
    expect(showRun(dir, 'a1')).not.toBeNull();
    expect(showRun(dir, 'a2')).not.toBeNull();
  });

  it('runs at most once a day', () => {
    recordRun(dir, result(info('a1', '2026-10-02T10:00:00.000Z'), []));
    expect(compactIfDue(dir, new Date('2026-12-09T00:00:00.000Z'))).toEqual(['runs/2026-10']);
    recordRun(dir, result(info('a2', '2026-11-02T10:00:00.000Z'), []));
    expect(compactIfDue(dir, new Date('2026-12-09T05:00:00.000Z'))).toEqual([]);
    expect(compactIfDue(dir, new Date('2026-12-10T06:00:00.000Z'))).toEqual(['runs/2026-11']);
  });
});

describe('the lock', () => {
  it('serialises writers and takes over a stale lock', () => {
    mkdirSync(nodePath.join(dir, 'lock'), { recursive: true });
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(nodePath.join(dir, 'lock'), old, old);
    expect(withStoreLock(dir, () => 'ran')).toBe('ran');
    expect(existsSync(nodePath.join(dir, 'lock'))).toBe(false);
  });
});
