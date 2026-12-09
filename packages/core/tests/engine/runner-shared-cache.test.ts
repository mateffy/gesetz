import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { runAll, type RunAllOptions } from '../../src/engine/runner';
import { defineConfig, type ResolvedConfig } from '../../src/engine/config';
import { createFileRuleRunner } from '../../src/engine/file-rules';
import type { FileRulePool, FileRulePoolFactory } from '../../src/engine/file-rules';
import { select } from '../../src/primitives/select';
import type { Check, Rule, Violation } from '../../src/engine/rule';

let dir: string;
let db: string;

beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-shared-cache-'));
  await mkdir(nodePath.join(dir, 'src'), { recursive: true });
  // The cache lives under .gesetz/, which the file walk skips.
  await mkdir(nodePath.join(dir, '.gesetz'), { recursive: true });
  db = nodePath.join(dir, '.gesetz', 'cache.db');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const write = async (relative: string, content: string) => {
  const absolute = nodePath.join(dir, relative);
  await mkdir(nodePath.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, 'utf8');
};

const config = (rules: ResolvedConfig['rules'], codeFingerprint?: string): ResolvedConfig => ({
  ...defineConfig({ projectRoot: dir, adapters: [], rules, storage: { kind: 'sqlite', path: db } }),
  codeFingerprint,
});

const run = (cfg: ResolvedConfig, options: RunAllOptions = {}) =>
  Effect.runPromise(runAll(cfg, options));

/** A check that records the files it saw and flags the given word. */
const recording =
  (seen: string[], word: string): Check =>
  async (file) => {
    seen.push(file.path);
    return file.content.includes(word)
      ? [{ message: word, path: file.path, severity: 'error' as const, source: 'core' as const }]
      : [];
  };

const ruleA = (seen: string[]): Rule =>
  select('src/**/*.ts').label('Rule A').category('cleanup').check(recording(seen, 'AAA'));
const ruleB = (seen: string[]): Rule =>
  select('src/**/*.ts').label('Rule B').category('cleanup').check(recording(seen, 'BBB'));

const violationsFor = (
  result: { byRule: readonly { ruleId: string; violations: readonly Violation[] }[] },
  ruleId: string,
): string[] =>
  (result.byRule.find((r) => r.ruleId === ruleId)?.violations ?? []).map((v) => v.path).sort();

const writeProject = async () => {
  await write('src/a.ts', 'AAA BBB\n');
  await write('src/b.ts', 'AAA\n');
  await write('src/c.ts', 'clean\n');
};

describe('one per-file cache shared by every rule set', () => {
  it('a whole run after a run of one rule computes only the missing rule', async () => {
    await writeProject();
    const seenA1: string[] = [];
    const partial = await run(config([ruleA(seenA1)]));
    expect(seenA1.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(violationsFor(partial, 'rule-a')).toEqual(['src/a.ts', 'src/b.ts']);

    const seenA2: string[] = [];
    const seenB: string[] = [];
    const whole = await run(config([ruleA(seenA2), ruleB(seenB)]));
    // Rule A's results are served from the entries the first run stored.
    expect(seenA2).toEqual([]);
    expect(seenB.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(violationsFor(whole, 'rule-a')).toEqual(['src/a.ts', 'src/b.ts']);
    expect(violationsFor(whole, 'rule-b')).toEqual(['src/a.ts']);

    // And now both are stored: nothing runs.
    const seenA3: string[] = [];
    const seenB3: string[] = [];
    const again = await run(config([ruleA(seenA3), ruleB(seenB3)]));
    expect(seenA3).toEqual([]);
    expect(seenB3).toEqual([]);
    expect(violationsFor(again, 'rule-b')).toEqual(['src/a.ts']);
  });

  it('a run of fewer rules does not throw away the other rules results', async () => {
    await writeProject();
    await run(config([ruleA([]), ruleB([])]));
    await run(config([ruleB([])]));

    const seenA: string[] = [];
    const seenB: string[] = [];
    const whole = await run(config([ruleA(seenA), ruleB(seenB)]));
    expect(seenA).toEqual([]);
    expect(seenB).toEqual([]);
    expect(violationsFor(whole, 'rule-a')).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('a changed rule definition recomputes that rule only', async () => {
    await writeProject();
    await run(config([ruleA([]), ruleB([])]));

    const seenA: string[] = [];
    const seenB: string[] = [];
    const changedB = select('src/**/*.ts')
      .label('Rule B')
      .category('cleanup')
      .check(async (file) => {
        seenB.push(file.path);
        return file.content.includes('clean')
          ? [{ message: 'x', path: file.path, severity: 'error' as const, source: 'core' as const }]
          : [];
      });
    const result = await run(config([ruleA(seenA), changedB]));
    expect(seenA).toEqual([]);
    expect(seenB.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(violationsFor(result, 'rule-b')).toEqual(['src/c.ts']);
  });
});

describe('explicit rule fingerprints', () => {
  it('fingerprints sharing a long prefix are still told apart', async () => {
    // The stored fingerprint is shortened; a raw prefix of these two would be equal.
    await writeProject();
    const prefix = `layers/1 ${'a'.repeat(40)}`;
    const withFingerprint = (seen: string[], fingerprint: string): Rule => ({
      ...ruleA(seen),
      fingerprint,
    });
    await run(config([withFingerprint([], `${prefix}1`)]));

    const same: string[] = [];
    await run(config([withFingerprint(same, `${prefix}1`)]));
    expect(same).toEqual([]);

    const changed: string[] = [];
    await run(config([withFingerprint(changed, `${prefix}2`)]));
    expect(changed.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });
});

describe('codeFingerprint', () => {
  it('a different code fingerprint recomputes everything', async () => {
    await writeProject();
    await run(config([ruleA([]), ruleB([])], 'code-1'));

    const seenA: string[] = [];
    const seenB: string[] = [];
    await run(config([ruleA(seenA), ruleB(seenB)], 'code-2'));
    expect(seenA.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(seenB.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('the same code fingerprint reuses everything', async () => {
    await writeProject();
    await run(config([ruleA([]), ruleB([])], 'code-1'));

    const seenA: string[] = [];
    const seenB: string[] = [];
    const result = await run(config([ruleA(seenA), ruleB(seenB)], 'code-1'));
    expect(seenA).toEqual([]);
    expect(seenB).toEqual([]);
    expect(violationsFor(result, 'rule-a')).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('a different code fingerprint re-runs a project rule', async () => {
    await writeProject();
    let runs = 0;
    const project: Rule = {
      id: 'project-probe',
      description: 'probe',
      run: Effect.succeed([]),
      project: {
        patterns: ['src/**/*.ts'],
        run: async () => {
          runs += 1;
          return [];
        },
      },
    };
    await run(config([project], 'code-1'));
    await run(config([project], 'code-1'));
    expect(runs).toBe(1);
    await run(config([project], 'code-2'));
    expect(runs).toBe(2);
  });
});

describe('project rules run beside the per-file pass', () => {
  it('a project rule starts before the per-file pass ends', async () => {
    await writeProject();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // The per-file check cannot finish until the project rule has started. If the
    // project pass waited for the per-file pass, this run would never end.
    const waiting = select('src/**/*.ts')
      .label('Waits')
      .category('cleanup')
      .check(async () => {
        await gate;
        return [];
      });
    const project: Rule = {
      id: 'releaser',
      description: 'releases the gate',
      run: Effect.succeed([]),
      project: {
        patterns: ['src/**/*.ts'],
        run: async () => {
          release();
          return [];
        },
      },
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadlock = new Promise<'deadlock'>((resolve) => {
      timer = setTimeout(() => resolve('deadlock'), 3000);
    });
    const outcome = await Promise.race([
      run(config([waiting, project])).then(() => 'done' as const),
      deadlock,
    ]);
    clearTimeout(timer);
    expect(outcome).toBe('done');
  });
});

describe('the filePool option', () => {
  const recordingPool = (cfg: () => ResolvedConfig) => {
    const requests: { pending: number; allPaths: readonly string[] }[] = [];
    const computed: { path: string; ruleIds: readonly string[] }[] = [];
    let closed = 0;
    const factory: FileRulePoolFactory = ({ pending, allPaths }) => {
      requests.push({ pending, allPaths: [...allPaths] });
      const runner = createFileRuleRunner(cfg(), allPaths);
      const pool: FileRulePool = {
        size: 2,
        compute: async (file, content, ruleIds) => {
          computed.push({ path: file.path, ruleIds: [...ruleIds] });
          return runner(file, content, ruleIds);
        },
        close: async () => {
          closed += 1;
        },
      };
      return pool;
    };
    return { factory, requests, computed, closed: () => closed };
  };

  it('computes through the pool it returns, and closes it once', async () => {
    await writeProject();
    const seen: string[] = [];
    const rules = [ruleA(seen)];
    const cfg = config(rules);
    const pool = recordingPool(() => cfg);

    const result = await run(cfg, { filePool: pool.factory });

    expect(pool.requests).toHaveLength(1);
    expect(pool.requests[0]?.pending).toBe(3);
    expect([...(pool.requests[0]?.allPaths ?? [])].sort()).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    expect(pool.computed.map((call) => call.path).sort()).toEqual([
      'src/a.ts',
      'src/b.ts',
      'src/c.ts',
    ]);
    for (const call of pool.computed) expect(call.ruleIds).toEqual(['rule-a']);
    expect(pool.closed()).toBe(1);
    expect(violationsFor(result, 'rule-a')).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('is not asked for a pool when nothing is pending', async () => {
    await writeProject();
    const cfg = config([ruleA([])]);
    await run(cfg);
    const pool = recordingPool(() => cfg);
    await run(cfg, { filePool: pool.factory });
    expect(pool.requests).toEqual([]);
    expect(pool.closed()).toBe(0);
  });

  it('runs everything in this process when the factory answers null', async () => {
    await writeProject();
    const seen: string[] = [];
    const asked: number[] = [];
    const result = await run(config([ruleA(seen)]), {
      filePool: ({ pending }) => {
        asked.push(pending);
        return null;
      },
    });
    expect(asked).toEqual([3]);
    expect(seen.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(violationsFor(result, 'rule-a')).toEqual(['src/a.ts', 'src/b.ts']);
  });
});
