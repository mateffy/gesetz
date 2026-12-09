import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MIN_FILES_FOR_WORKERS,
  filePoolFactory,
  openPool,
  resolveWorkerCount,
  type FileWorkerData,
} from '../src/file-pool';

/**
 * A stand-in for `file-worker.js`: answers each file with an empty result per
 * rule, plus a `meta` entry naming its thread and when it worked on the file, and
 * fails the rule id `boom`. It sleeps a little per file so overlapping work shows.
 */
const FIXTURE = `
import { parentPort, threadId, workerData } from 'node:worker_threads';
parentPort.on('message', (task) => {
  const start = Date.now();
  setTimeout(() => {
    if (task.ruleIds.includes('boom')) {
      parentPort.postMessage({ id: task.id, error: 'boom went off in ' + task.file.path });
      return;
    }
    const results = {};
    for (const id of task.ruleIds) results[id] = [];
    results.meta = [{
      message: JSON.stringify({ thread: threadId, start, end: Date.now(), root: workerData.projectRoot, content: task.content }),
    }];
    parentPort.postMessage({ id: task.id, results });
  }, 80);
});
`;

let dir: string;
let script: URL;

beforeAll(async () => {
  dir = await mkdtemp(nodePath.join(nodeOs.tmpdir(), 'gesetz-file-pool-'));
  const path = nodePath.join(dir, 'worker.mjs');
  await writeFile(path, FIXTURE, 'utf8');
  script = pathToFileURL(path);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const data: FileWorkerData = {
  projectRoot: '/project',
  configPath: undefined,
  projectRootOverride: false,
  allPaths: ['a.ts', 'b.ts'],
};

const file = (path: string) => ({ path, absolutePath: `/project/${path}` });

interface Meta {
  readonly thread: number;
  readonly start: number;
  readonly end: number;
  readonly root: string;
  readonly content: string;
}

const metaOf = (results: Readonly<Record<string, readonly { message: string }[]>>): Meta => {
  const first = results['meta']?.[0];
  if (first === undefined) throw new Error('no meta in the answer');
  return JSON.parse(first.message) as Meta;
};

describe('resolveWorkerCount', () => {
  it('the flag wins over the environment', () => {
    expect(resolveWorkerCount(5, { GESETZ_WORKERS: '3' })).toBe(5);
    expect(resolveWorkerCount(0, { GESETZ_WORKERS: '3' })).toBe(0);
  });

  it('reads GESETZ_WORKERS without a flag', () => {
    expect(resolveWorkerCount(undefined, { GESETZ_WORKERS: '3' })).toBe(3);
    expect(resolveWorkerCount(undefined, { GESETZ_WORKERS: '0' })).toBe(0);
    expect(resolveWorkerCount(undefined, { GESETZ_WORKERS: ' 4 ' })).toBe(4);
  });

  it('refuses values that are not whole numbers of 0 or more', () => {
    expect(() => resolveWorkerCount(-1, {})).toThrow(/whole number/);
    expect(() => resolveWorkerCount(1.5, {})).toThrow(/whole number/);
    expect(() => resolveWorkerCount(undefined, { GESETZ_WORKERS: 'many' })).toThrow(
      /whole number.*many|NaN/,
    );
    expect(() => resolveWorkerCount(undefined, { GESETZ_WORKERS: '-2' })).toThrow(/whole number/);
  });

  it('defaults to two, or none on a machine with fewer than three cores', () => {
    const expected = nodeOs.availableParallelism() < 3 ? 0 : 2;
    expect(resolveWorkerCount(undefined, {})).toBe(expected);
    // An empty variable is no setting.
    expect(resolveWorkerCount(undefined, { GESETZ_WORKERS: '  ' })).toBe(expected);
  });
});

describe('filePoolFactory', () => {
  const options = {
    projectRoot: '/project',
    configPath: undefined,
    projectRootOverride: false,
    };

  it('answers null below the minimum of pending files', () => {
    const factory = filePoolFactory({ ...options, workers: 4, script });
    expect(factory({ pending: MIN_FILES_FOR_WORKERS - 1, allPaths: [] })).toBeNull();
    expect(MIN_FILES_FOR_WORKERS).toBe(200);
  });

  it('answers null with fewer than two workers', () => {
    expect(
      filePoolFactory({ ...options, workers: 1, script })({ pending: 10_000, allPaths: [] }),
    ).toBeNull();
    expect(
      filePoolFactory({ ...options, workers: 0, script })({ pending: 10_000, allPaths: [] }),
    ).toBeNull();
  });

  it('opens no more workers than the pending files pay for', async () => {
    // 200 files are four workers' worth (50 each): asked for eight, it opens four.
    const pool = filePoolFactory({ ...options, workers: 8, script })({
      pending: 200,
      allPaths: ['a.ts'],
    });
    expect(pool).not.toBeNull();
    try {
      expect(pool?.size).toBe(4);
    } finally {
      await pool?.close();
    }
  });

  it('honours minFiles, and hands the workers the run and the options', async () => {
    const pool = filePoolFactory({ ...options, workers: 2, script, minFiles: 2 })({
      pending: 120,
      allPaths: ['a.ts'],
    });
    expect(pool).not.toBeNull();
    try {
      expect(pool?.size).toBe(2);
      const results = await pool!.compute(file('a.ts'), 'content-a', ['r']);
      expect(results['r']).toEqual([]);
      expect(metaOf(results).root).toBe('/project');
    } finally {
      await pool?.close();
    }
  });
});

describe('openPool', () => {
  it('computes files in parallel over its workers', async () => {
    const pool = openPool(2, script, data);
    try {
      expect(pool.size).toBe(2);
      const answers = await Promise.all(
        ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map((path) =>
          pool.compute(file(path), `content of ${path}`, ['rule-a', 'rule-b']),
        ),
      );
      for (const results of answers) {
        expect(results['rule-a']).toEqual([]);
        expect(results['rule-b']).toEqual([]);
      }
      const metas = answers.map(metaOf);
      expect(metas.map((meta) => meta.content)).toEqual([
        'content of a.ts',
        'content of b.ts',
        'content of c.ts',
        'content of d.ts',
      ]);
      // Least-busy assignment: four files over two workers is two each.
      const byThread = new Map<number, Meta[]>();
      for (const meta of metas)
        byThread.set(meta.thread, [...(byThread.get(meta.thread) ?? []), meta]);
      expect(byThread.size).toBe(2);
      for (const list of byThread.values()) expect(list).toHaveLength(2);
      // And the two workers worked at the same time.
      const [one, two] = [...byThread.values()].map((list) => list[0]!);
      expect(one!.start < two!.end && two!.start < one!.end).toBe(true);
    } finally {
      await pool.close();
    }
  });

  it('rejects with the worker error, and keeps serving other files', async () => {
    const pool = openPool(2, script, data);
    try {
      await expect(pool.compute(file('x.ts'), '', ['ok', 'boom'])).rejects.toThrow(
        'a check worker failed: boom went off in x.ts',
      );
      const results = await pool.compute(file('y.ts'), '', ['ok']);
      expect(results['ok']).toEqual([]);
    } finally {
      await pool.close();
    }
  });

  it('close() terminates the threads', async () => {
    const pool = openPool(2, script, data);
    await pool.compute(file('a.ts'), '', ['r']);
    const workersBefore = process
      .getActiveResourcesInfo()
      .filter((resource) => resource === 'MessagePort' || resource === 'Worker').length;
    await pool.close();
    const workersAfter = process
      .getActiveResourcesInfo()
      .filter((resource) => resource === 'MessagePort' || resource === 'Worker').length;
    expect(workersAfter).toBeLessThan(workersBefore);
    await expect(pool.compute(file('b.ts'), '', ['r'])).rejects.toThrow(
      'no check worker is running',
    );
  });

  it('a worker that cannot start fails its files', async () => {
    const broken = nodePath.join(dir, 'broken.mjs');
    await writeFile(broken, "throw new Error('cannot start');\n", 'utf8');
    const pool = openPool(2, pathToFileURL(broken), data);
    try {
      await expect(pool.compute(file('a.ts'), '', ['r'])).rejects.toThrow(/cannot start|exited/);
      // Once failed, every later file is refused at once.
      await expect(pool.compute(file('b.ts'), '', ['r'])).rejects.toThrow();
    } finally {
      await pool.close();
    }
  });
});
