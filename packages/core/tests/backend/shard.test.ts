import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseShard, shardRules } from '../../src/backend/shard';
import type { Rule } from '../../src/engine/rule';
import type { RunResultV2, Step } from '../../src/runs/format';
import { runStoreDir } from '../../src/runs/ids';
import { ruleDurations } from '../../src/runs/read';
import { recordRun } from '../../src/runs/store';

const rule = (id: string): Rule => ({ id, description: id, run: Effect.succeed([]) });
const ids = (rules: readonly Rule[]): string[] => rules.map((r) => r.id);
const RULES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(rule);

const partsOf = (rules: readonly Rule[], count: number, durations = new Map<string, number>()) =>
  Array.from({ length: count }, (_, index) =>
    ids(shardRules(rules, { index: index + 1, count }, durations)),
  );

describe('parseShard', () => {
  it('reads k/n', () => {
    expect(parseShard('2/4')).toEqual({ index: 2, count: 4 });
    expect(parseShard(' 1/1 ')).toEqual({ index: 1, count: 1 });
  });

  it.each(['0/2', '3/2', '1/0', 'a/b', '1', '1/2/3', '-1/2'])('refuses %s', (text) => {
    expect(() => parseShard(text)).toThrow(/--shard takes <k>\/<n>/);
  });
});

describe('shardRules', () => {
  it('puts every rule in exactly one part', () => {
    for (const count of [1, 2, 3, 7, 9]) {
      const parts = partsOf(
        RULES,
        count,
        new Map([
          ['c', 50],
          ['f', 7],
        ]),
      );
      expect(parts.flat().sort()).toEqual(ids(RULES));
    }
  });

  it('deals the rules out in config order when there is no history', () => {
    expect(partsOf(RULES, 3)).toEqual([
      ['a', 'd', 'g'],
      ['b', 'e'],
      ['c', 'f'],
    ]);
  });

  it('balances the parts by the recorded durations, longest first', () => {
    const durations = new Map([
      ['a', 100],
      ['b', 60],
      ['c', 50],
      ['d', 40],
      ['e', 10],
      ['f', 10],
      ['g', 10],
    ]);
    const parts = partsOf(RULES, 2, durations);
    const cost = (part: string[]) => part.reduce((sum, id) => sum + (durations.get(id) ?? 0), 0);
    expect(parts.map(cost)).toEqual([140, 140]);
    // A part keeps the config's order of its rules.
    expect(parts[1]).toEqual(['b', 'c', 'e', 'f', 'g']);
  });

  it('costs a rule with no recorded duration as the median of the known ones', () => {
    // a=90 and b=10 are known (median 50); c and d cost 50 each.
    const parts = partsOf(
      RULES.slice(0, 4),
      2,
      new Map([
        ['a', 90],
        ['b', 10],
      ]),
    );
    expect(parts).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('is deterministic', () => {
    const durations = new Map([
      ['b', 5],
      ['e', 5],
    ]);
    expect(partsOf(RULES, 4, durations)).toEqual(partsOf(RULES, 4, durations));
  });
});

describe('ruleDurations', () => {
  let base: string;
  let dir: string;

  beforeEach(() => {
    base = mkdtempSync(nodePath.join(tmpdir(), 'gesetz-shard-'));
    dir = runStoreDir(base, '/project');
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const step = (
    id: string,
    durationMs: number | null,
    status: Step['status'] = 'passed',
  ): Step => ({
    id,
    label: id,
    category: null,
    kind: 'project',
    tool: null,
    status,
    durationMs,
    files: 0,
    counts: { errors: 0, warnings: 0, infos: 0 },
    error: null,
  });

  const run = (id: string, startedAt: string, steps: Step[]): RunResultV2 => ({
    format: 'gesetz.result/2',
    run: {
      id,
      root: '/project',
      startedAt,
      endedAt: startedAt,
      git: { head: null, dirty: false },
      request: { files: null, rules: null, since: null, shard: null },
      gesetz: '3.0.0',
      codeFingerprint: 'fp',
      startedBy: 'direct',
    },
    status: 'passed',
    steps,
    categories: [],
    findings: [],
    totals: {
      steps: steps.length,
      passed: steps.length,
      failed: 0,
      errored: 0,
      cached: 0,
      errors: 0,
      warnings: 0,
      infos: 0,
      files: 0,
    },
  });

  it("takes each rule's newest real duration, skipping cached steps and per-file ones", () => {
    recordRun(dir, run('r1', '2026-12-09T10:00:00.000Z', [step('oxlint', 900), step('tsc', 400)]));
    recordRun(
      dir,
      run('r2', '2026-12-09T11:00:00.000Z', [
        step('oxlint', 1200),
        step('tsc', 1, 'cached'),
        step('no-console', null),
      ]),
    );
    expect(ruleDurations(dir)).toEqual(
      new Map([
        ['oxlint', 1200],
        ['tsc', 400],
      ]),
    );
  });

  it('reads at most the newest runs it is told to', () => {
    recordRun(dir, run('r1', '2026-12-09T10:00:00.000Z', [step('tsc', 400)]));
    recordRun(dir, run('r2', '2026-12-09T11:00:00.000Z', [step('oxlint', 900)]));
    expect(ruleDurations(dir, 1)).toEqual(new Map([['oxlint', 900]]));
  });

  it('answers nothing for a store with no runs', () => {
    expect(ruleDurations(dir).size).toBe(0);
  });
});
