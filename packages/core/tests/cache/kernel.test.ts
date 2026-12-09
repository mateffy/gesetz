import { mkdtemp, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sync } from '../../src/cache/kernel';
import { createMemoryStore } from '../../src/cache/store-memory';
import type { FileRef } from '../../src/cache/types';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-cache-kernel-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function refs(...names: string[]): FileRef[] {
  return names.map((name) => ({ path: name, absolutePath: nodePath.join(dir, name) }));
}

async function write(name: string, content: string): Promise<void> {
  await writeFile(nodePath.join(dir, name), content, 'utf8');
}

describe('cache sync kernel', () => {
  it('computes added files on a cold cache', async () => {
    await write('a.ts', 'a');
    await write('b.ts', 'b');
    const store = createMemoryStore();
    const result = await sync({
      scope: 's',
      store,
      files: refs('a.ts', 'b.ts'),
      compute: async (_file, source) => source.content.toUpperCase(),
    });
    expect([...result.added].sort()).toEqual(['a.ts', 'b.ts']);
    expect(result.changed).toEqual([]);
    expect(result.reused).toEqual([]);
    expect(result.values.get('a.ts')).toBe('A');
    expect(result.hashes.get('b.ts')).toBeDefined();
  });

  it('reuses unchanged files without calling compute', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    let calls = 0;
    const compute = async (): Promise<string> => {
      calls += 1;
      return 'value';
    };
    await sync({ scope: 's', store, files: refs('a.ts'), compute });
    const second = await sync({ scope: 's', store, files: refs('a.ts'), compute });
    expect(calls).toBe(1);
    expect(second.reused).toEqual(['a.ts']);
    expect(second.added).toEqual([]);
    expect(second.values.get('a.ts')).toBe('value');
  });

  it('recomputes changed files and reports them', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    const compute = async (_file: FileRef, source: { content: string }): Promise<string> =>
      source.content;
    await sync({ scope: 's', store, files: refs('a.ts'), compute });
    await write('a.ts', 'a2');
    const second = await sync({ scope: 's', store, files: refs('a.ts'), compute });
    expect(second.changed).toEqual(['a.ts']);
    expect(second.values.get('a.ts')).toBe('a2');
  });

  it('removes entries for files that no longer exist', async () => {
    await write('a.ts', 'a');
    await write('b.ts', 'b');
    const store = createMemoryStore();
    const compute = async (_file: FileRef, source: { content: string }): Promise<string> =>
      source.content;
    await sync({ scope: 's', store, files: refs('a.ts', 'b.ts'), compute });
    await unlink(nodePath.join(dir, 'b.ts'));
    const second = await sync({ scope: 's', store, files: refs('a.ts'), compute });
    expect(second.removed).toEqual(['b.ts']);
    expect((await store.entries('s')).has('b.ts')).toBe(false);
  });

  it('skips files that vanished between discovery and reading', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    const compute = async (_file: FileRef, source: { content: string }): Promise<string> =>
      source.content;
    // Discovered but never written — simulates `git ls-files --cached` listing a
    // file that was deleted from the working tree.
    const files = refs('a.ts', 'gone.ts');
    const second = await sync({ scope: 's', store, files, compute });
    expect(second.removed).toEqual([]);
    expect(second.values.has('gone.ts')).toBe(false);
    expect((await store.entries('s')).has('gone.ts')).toBe(false);
  });

  it('recomputes everything when the fingerprint changes', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    let calls = 0;
    const compute = async (): Promise<string> => {
      calls += 1;
      return 'value';
    };
    await sync({ scope: 's', store, files: refs('a.ts'), fingerprint: 'v1', compute });
    const second = await sync({
      scope: 's',
      store,
      files: refs('a.ts'),
      fingerprint: 'v2',
      compute,
    });
    expect(calls).toBe(2);
    expect(second.changed).toEqual(['a.ts']);
  });

  it('force recomputes despite an unchanged hash', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    let calls = 0;
    const compute = async (): Promise<string> => {
      calls += 1;
      return 'value';
    };
    await sync({ scope: 's', store, files: refs('a.ts'), compute });
    await sync({ scope: 's', store, files: refs('a.ts'), force: true, compute });
    expect(calls).toBe(2);
  });

  it('accepts a custom reader', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    const result = await sync({
      scope: 's',
      store,
      files: refs('a.ts'),
      read: async (file) => ({ content: `custom:${file.path}`, hash: 'fixed' }),
      compute: async (_file, source) => source.content,
    });
    expect(result.values.get('a.ts')).toBe('custom:a.ts');
  });
});

describe('the stamp fast path', () => {
  /**
   * Counts how many times the kernel actually read a file.
   *
   * The point of the stamp is that a warm run does not read the project at all:
   * hashing 700 MB every run cost 32 seconds in the repository this was measured
   * on.
   */
  const countingReader = (reads: { count: number }) => async (file: FileRef) => {
    reads.count += 1;
    const { readFile } = await import('node:fs/promises');
    const bytes = await readFile(file.absolutePath);
    const { hashBytes } = await import('../../src/cache/hash');
    return { content: bytes.toString('utf8'), hash: hashBytes(bytes) };
  };

  it('does not read a file whose stamp is unchanged', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    const reads = { count: 0 };
    const options = {
      scope: 's',
      store,
      files: refs('a.ts'),
      read: countingReader(reads),
      compute: async (_file: FileRef, source: { content: string }) => source.content,
    };

    await sync(options);
    expect(reads.count).toBe(1);

    const second = await sync(options);
    expect(second.reused).toEqual(['a.ts']);
    expect(reads.count).toBe(1); // no read at all on the warm run
  });

  it('reads but does not recompute when only the mtime moved', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    let computed = 0;
    const options = {
      scope: 's',
      store,
      files: refs('a.ts'),
      compute: async (_file: FileRef, source: { content: string }) => {
        computed += 1;
        return source.content;
      },
    };
    await sync(options);

    // Touch the file: same bytes, new mtime.
    const now = Date.now() / 1000 + 10;
    const { utimes } = await import('node:fs/promises');
    await utimes(nodePath.join(dir, 'a.ts'), now, now);

    const second = await sync(options);
    expect(second.reused).toEqual(['a.ts']);
    expect(computed).toBe(1); // content was re-hashed, the computation was not repeated
  });

  it('recomputes when the content changes, however small', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    const options = {
      scope: 's',
      store,
      files: refs('a.ts'),
      compute: async (_file: FileRef, source: { content: string }) => source.content,
    };
    await sync(options);

    await write('a.ts', 'b');
    // Same size, and possibly the same millisecond: the stamp alone would not see the
    // edit (the documented ceiling). A real edit moves the mtime; make sure it does.
    const later = Date.now() / 1000 + 10;
    const { utimes } = await import('node:fs/promises');
    await utimes(nodePath.join(dir, 'a.ts'), later, later);
    const second = await sync(options);
    expect(second.changed).toEqual(['a.ts']);
    expect(second.values.get('a.ts')).toBe('b');
  });

  it('ignores the stamp when the scope is invalidated', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    let computed = 0;
    const options = (fingerprint: string) => ({
      scope: 's',
      store,
      files: refs('a.ts'),
      fingerprint,
      compute: async (_file: FileRef, source: { content: string }) => {
        computed += 1;
        return source.content;
      },
    });

    await sync(options('v1'));
    await sync(options('v2'));
    expect(computed).toBe(2);
  });
});

describe('sync: accept and previous', () => {
  it('recomputes a refused value with the stored one as previous, counting it reused', async () => {
    await write('a.ts', 'a');
    await write('b.ts', 'b');
    const store = createMemoryStore();
    await sync<string[]>({
      scope: 's',
      store,
      files: refs('a.ts', 'b.ts'),
      compute: async () => ['one'],
    });

    const previousSeen: (readonly string[] | undefined)[] = [];
    const second = await sync<string[]>({
      scope: 's',
      store,
      files: refs('a.ts', 'b.ts'),
      // a.ts's stored value lacks 'two'; b.ts is accepted as it is.
      accept: (value, file) => file.path !== 'a.ts' || value.includes('two'),
      compute: async (_file, _source, previous) => {
        previousSeen.push(previous);
        return [...(previous ?? []), 'two'];
      },
    });

    expect(previousSeen).toEqual([['one']]);
    expect(second.values.get('a.ts')).toEqual(['one', 'two']);
    expect(second.values.get('b.ts')).toEqual(['one']);
    expect(second.reused).toEqual(['a.ts', 'b.ts']);
    expect(second.added).toEqual([]);
    expect(second.changed).toEqual([]);
    expect((await store.entries<string[]>('s')).get('a.ts')?.value).toEqual(['one', 'two']);
  });

  it('accept is asked on the slow path too (stamp moved, content same)', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    await sync<string>({ scope: 's', store, files: refs('a.ts'), compute: async () => 'old' });
    const later = Date.now() / 1000 + 10;
    const { utimes } = await import('node:fs/promises');
    await utimes(nodePath.join(dir, 'a.ts'), later, later);

    const previousSeen: (string | undefined)[] = [];
    const second = await sync<string>({
      scope: 's',
      store,
      files: refs('a.ts'),
      accept: (value) => value !== 'old',
      compute: async (_file, _source, previous) => {
        previousSeen.push(previous);
        return 'new';
      },
    });
    expect(previousSeen).toEqual(['old']);
    expect(second.values.get('a.ts')).toBe('new');
    expect(second.reused).toEqual(['a.ts']);
  });

  it('passes no previous for changed content, even when accept refuses', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    await sync<string>({ scope: 's', store, files: refs('a.ts'), compute: async () => 'old' });
    await write('a.ts', 'a-changed');

    const previousSeen: (string | undefined)[] = [];
    const second = await sync<string>({
      scope: 's',
      store,
      files: refs('a.ts'),
      accept: () => false,
      compute: async (_file, _source, previous) => {
        previousSeen.push(previous);
        return 'new';
      },
    });
    expect(previousSeen).toEqual([undefined]);
    expect(second.changed).toEqual(['a.ts']);
    expect(second.reused).toEqual([]);
  });
});

describe('sync: prune', () => {
  it('prune: false keeps the entries of files not passed', async () => {
    await write('a.ts', 'a');
    await write('b.ts', 'b');
    const store = createMemoryStore();
    const compute = async (_file: FileRef, source: { content: string }): Promise<string> =>
      source.content;
    await sync({ scope: 's', store, files: refs('a.ts', 'b.ts'), compute });

    const partial = await sync({ scope: 's', store, files: refs('a.ts'), prune: false, compute });
    expect(partial.removed).toEqual([]);
    expect((await store.entries('s')).has('b.ts')).toBe(true);

    // The default still prunes.
    const pruned = await sync({ scope: 's', store, files: refs('a.ts'), compute });
    expect(pruned.removed).toEqual(['b.ts']);
    expect((await store.entries('s')).has('b.ts')).toBe(false);
  });
});

describe('sync: onHashes', () => {
  it('is called once, before any compute, with every hash and the pending work', async () => {
    await write('kept.ts', 'kept');
    await write('edited.ts', 'edited');
    await write('refused.ts', 'refused');
    const store = createMemoryStore();
    await sync<string>({
      scope: 's',
      store,
      files: refs('kept.ts', 'edited.ts', 'refused.ts'),
      compute: async (_file, source) => source.content,
    });
    await write('edited.ts', 'edited-now');
    await write('new.ts', 'new');

    const events: string[] = [];
    const states: import('../../src/cache/kernel').HashState[] = [];
    const result = await sync<string>({
      scope: 's',
      store,
      files: refs('kept.ts', 'edited.ts', 'refused.ts', 'new.ts'),
      accept: (_value, file) => file.path !== 'refused.ts',
      onHashes: (state) => {
        events.push('hashes');
        states.push(state);
      },
      compute: async (file, source) => {
        events.push(`compute:${file.path}`);
        return source.content;
      },
    });

    expect(states).toHaveLength(1);
    expect(events[0]).toBe('hashes');
    expect(events.filter((event) => event === 'hashes')).toHaveLength(1);
    const state = states[0]!;
    expect(state.added).toEqual(['new.ts']);
    expect(state.changed).toEqual(['edited.ts']);
    // added, changed and the one accept refused.
    expect(state.pending).toBe(3);
    expect([...state.hashes.keys()].sort()).toEqual([
      'edited.ts',
      'kept.ts',
      'new.ts',
      'refused.ts',
    ]);
    // The hashes it was told are the ones the run ends with.
    for (const [path, hash] of state.hashes) {
      expect(result.hashes.get(path), path).toBe(hash);
    }
  });

  it('reports every file as changed when the fingerprint moved', async () => {
    await write('a.ts', 'a');
    const store = createMemoryStore();
    const compute = async (): Promise<string> => 'v';
    await sync({ scope: 's', store, files: refs('a.ts'), fingerprint: 'v1', compute });
    const states: import('../../src/cache/kernel').HashState[] = [];
    await sync({
      scope: 's',
      store,
      files: refs('a.ts'),
      fingerprint: 'v2',
      onHashes: (state) => states.push(state),
      compute,
    });
    expect(states[0]?.changed).toEqual(['a.ts']);
    expect(states[0]?.pending).toBe(1);
  });
});

describe('sync: concurrency', () => {
  const names = Array.from({ length: 12 }, (_, index) => `f${String(index).padStart(2, '0')}.ts`);

  const runWith = async (
    concurrency: number | (() => number),
  ): Promise<{ calls: Map<string, number>; maxInFlight: number; result: Awaited<ReturnType<typeof sync<string>>> }> => {
    const store = createMemoryStore();
    // Half the files first, so the second run has added, changed and reused files.
    for (const name of names) await write(name, name);
    await sync<string>({
      scope: 's',
      store,
      files: refs(...names.slice(0, 8)),
      compute: async (_file, source) => source.content,
    });
    for (const name of names.slice(0, 4)) await write(name, `${name}-edited`);

    const calls = new Map<string, number>();
    let inFlight = 0;
    let maxInFlight = 0;
    // Reverse completion order: earlier files take longer, so unsorted lists would show.
    const result = await sync<string>({
      scope: 's',
      store,
      files: refs(...names),
      concurrency,
      compute: async (file, source) => {
        calls.set(file.path, (calls.get(file.path) ?? 0) + 1);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const index = names.indexOf(file.path);
        await new Promise((resolve) => setTimeout(resolve, (names.length - index) * 2));
        inFlight -= 1;
        return source.content;
      },
    });
    return { calls, maxInFlight, result };
  };

  for (const [label, concurrency] of [
    ['a number', 4],
    ['a function', () => 4],
  ] as const) {
    it(`computes every pending file exactly once with ${label}, lists sorted`, async () => {
      const { calls, maxInFlight, result } = await runWith(concurrency);
      const pending = [...names.slice(0, 4), ...names.slice(8)];
      expect([...calls.keys()].sort()).toEqual(pending);
      for (const count of calls.values()) expect(count).toBe(1);
      expect(maxInFlight).toBeGreaterThan(1);
      expect(maxInFlight).toBeLessThanOrEqual(4);
      expect(result.changed).toEqual(names.slice(0, 4));
      expect(result.added).toEqual(names.slice(8));
      expect(result.reused).toEqual(names.slice(4, 8));
      for (const name of names) expect(result.values.has(name), name).toBe(true);
    });
  }

  it('asks the function form once, after onHashes', async () => {
    await write('a.ts', 'a');
    const events: string[] = [];
    await sync<string>({
      scope: 's',
      store: createMemoryStore(),
      files: refs('a.ts'),
      onHashes: () => events.push('hashes'),
      concurrency: () => {
        events.push('concurrency');
        return 2;
      },
      compute: async () => 'v',
    });
    expect(events).toEqual(['hashes', 'concurrency']);
  });

  it('runs one at a time with concurrency 1', async () => {
    const { maxInFlight } = await runWith(1);
    expect(maxInFlight).toBe(1);
  });

  it('runs one at a time by default', async () => {
    for (const name of ['a.ts', 'b.ts', 'c.ts']) await write(name, name);
    let inFlight = 0;
    let maxInFlight = 0;
    await sync<string>({
      scope: 's',
      store: createMemoryStore(),
      files: refs('a.ts', 'b.ts', 'c.ts'),
      compute: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return 'v';
      },
    });
    expect(maxInFlight).toBe(1);
  });
});
