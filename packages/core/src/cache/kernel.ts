import { readFile, stat } from 'node:fs/promises';
import { hashBytes } from './hash';
import type { CacheEntry, CacheStore, FileRef } from './types';

/** The bytes + hash handed to `compute` for a file that needs (re)computing. */
export interface FileSource {
  readonly content: string;
  readonly hash: string;
}

export interface SyncProgress {
  readonly done: number;
  readonly total: number;
  readonly current: string;
}

export interface SyncOptions<Value> {
  /** Cache namespace. Use one scope per rule, parser, or extension. */
  readonly scope: string;
  readonly store: CacheStore;
  /** The files to consider. Discovery is the caller's job. */
  readonly files: readonly FileRef[];
  /** Recompute everything, ignoring stored entries and the fingerprint. */
  readonly force?: boolean | undefined;
  /**
   * Validity material for the whole scope. When it differs from the stored
   * fingerprint, every entry in the scope is recomputed. Typical value: the
   * combined fingerprint of the producers whose output is cached here.
   */
  readonly fingerprint?: string | undefined;
  /** Reads a file into `{ content, hash }`. Default: read bytes, sha1, utf8. */
  readonly read?: ((file: FileRef) => Promise<FileSource>) | undefined;
  /**
   * Computes the cached value for an added or changed file.
   *
   * `previous` is the stored value when the file's content is unchanged but
   * `accept` refused it (it answers a different question, e.g. fewer rules), so
   * `compute` can keep the parts that still hold and add the rest.
   */
  readonly compute: (
    file: FileRef,
    source: FileSource,
    previous: Value | undefined,
  ) => Promise<ComputeResult<Value>>;
  /**
   * Whether a stored value, for unchanged content, answers this run. Default:
   * always. A value it refuses is recomputed with the stored value as `previous`.
   */
  readonly accept?: ((value: Value, file: FileRef) => boolean) | undefined;
  /**
   * Drop the entries of files not in `files`. Default true. A run that looks at
   * part of the project (`--files`) passes false: the other files' entries are
   * still valid, and dropping them would make the next whole run cold.
   */
  readonly prune?: boolean | undefined;
  /**
   * How many files are read and computed at once. Default 1. A function is asked
   * once, after `onHashes`, so a caller can size its work to what is pending.
   */
  readonly concurrency?: number | (() => number) | undefined;
  /**
   * Called once, before anything is computed, with the content hash of every file
   * and which files are new or changed. Passing it makes the kernel hash the
   * pending files first (reading them twice), so work that depends only on the
   * hashes, such as a project rule's cache key, can start beside the computing.
   */
  readonly onHashes?: ((state: HashState) => void) | undefined;
  readonly onProgress?: ((event: SyncProgress) => void) | undefined;
}

/** What `onHashes` is told: the tree's hashes before any value is computed. */
export interface HashState {
  readonly hashes: ReadonlyMap<string, string>;
  readonly added: readonly string[];
  readonly changed: readonly string[];
  /** Files that will be computed: added, changed, or refused by `accept`. */
  readonly pending: number;
}

/**
 * Returned by `compute` to mean "I did not compute a value for this file; leave
 * whatever is stored for it alone".
 *
 * `sync` prunes a scope to the files it is given, so a caller that narrows the list
 * — a `--files` run — would otherwise delete the entries of every file it skipped,
 * and store an empty result for the ones it looked at. Neither is acceptable: a
 * skipped file's entry is still valid (its content did not change), and an empty
 * result is indistinguishable from a clean file.
 */
export const KEEP_STORED: unique symbol = Symbol('gesetz.cache.keep-stored');

export type ComputeResult<Value> = Value | typeof KEEP_STORED;

export interface SyncResult<Value> {
  readonly values: ReadonlyMap<string, Value>;
  readonly hashes: ReadonlyMap<string, string>;
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
  readonly reused: readonly string[];
  readonly durationMs: number;
}

const READ_CONCURRENCY = 8;

/**
 * `mtimeMs:size` for a file, or null when there is nothing to stat.
 *
 * Structural cases only, mirroring `readSafely`: `ENOENT` (in the index, deleted
 * from disk) and a path that is a directory (a symlink to one, which git lists as
 * a file). Anything else is raised.
 */
async function statSafely(file: FileRef): Promise<string | null> {
  try {
    const info = await stat(file.absolutePath);
    if (!info.isFile()) return null;
    return `${info.mtimeMs}:${info.size}`;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'EISDIR') return null;
    throw error;
  }
}

async function defaultRead(file: FileRef): Promise<FileSource> {
  const bytes = await readFile(file.absolutePath);
  return { content: bytes.toString('utf8'), hash: hashBytes(bytes) };
}

/**
 * Reads a file, returning null when there is nothing to read.
 *
 * Two structural cases, both of which discovery can hand us because it lists what
 * git has rather than what is on disk:
 *
 * - `ENOENT` — the file is in the index but deleted (a colleague's in-flight
 *   state, or a checkout mid-edit).
 * - `EISDIR` — the path is a symlink to a directory. Laravel's `public/storage`
 *   is the common one, and git stores the symlink as a file.
 *
 * Anything else is a real error and is raised: silently skipping an unreadable
 * file would look exactly like checking it and finding nothing.
 */
async function readSafely(
  read: (file: FileRef) => Promise<FileSource>,
  file: FileRef,
): Promise<FileSource | null> {
  try {
    return await read(file);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ENOENT' || code === 'EISDIR') return null;
    throw error;
  }
}

/** Runs `fn` over `items` with a bounded number of concurrent calls. */
async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Math.min(limit, items.length);
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fn(items[index] as T);
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

/**
 * Diffs `files` against the stored entries for `scope`, recomputes what changed via
 * `compute`, prunes entries for vanished files, and returns the full path -> value
 * map.
 *
 * Reuse is decided in two steps, cheapest first:
 *
 *   1. **Stamp.** `mtimeMs:size` unchanged from the stored entry means the content
 *      almost certainly is too, so the file is not read at all. This is what keeps
 *      a warm run cheap: 13,700 files are ~700 MB, and hashing them every run cost
 *      32 seconds in the repository this was measured on.
 *   2. **Content hash.** A stamp that moved means the file *might* have changed, so
 *      it is read and hashed; a hash that still matches is reused (and the new stamp
 *      stored, so the next run takes the fast path again).
 *
 * `fingerprint` and `force` are the two explicit escape hatches for invalidating the
 * whole scope.
 *
 * ponytail: the stamp is not proof. A file rewritten inside the same millisecond
 * with the same size is not noticed; `--full` re-checks everything. Anything more
 * (verifying every file) is the cost this exists to avoid.
 */
export async function sync<Value>(options: SyncOptions<Value>): Promise<SyncResult<Value>> {
  const startedAt = Date.now();
  const { scope, store, files, compute } = options;
  const read = options.read ?? defaultRead;
  const accept = options.accept ?? ((): boolean => true);

  const stored = await store.entries<Value>(scope);
  const fingerprintChanged =
    options.fingerprint !== undefined &&
    stored.size > 0 &&
    [...stored.values()].some((entry) => entry.meta?.['fingerprint'] !== options.fingerprint);

  // Stamp phase: one `stat` per file, in place of reading all of them. A file that
  // vanished between discovery and here is skipped now and pruned below.
  const stamps = await mapConcurrent(files, READ_CONCURRENCY, (file) => statSafely(file));

  const added: string[] = [];
  const changed: string[] = [];
  const reused: string[] = [];
  const values = new Map<string, Value>();
  const hashes = new Map<string, string>();
  const toCompute: number[] = [];
  const keep = new Set<string>();

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index] as FileRef;
    const stampNow = stamps[index] as string | null;
    if (stampNow === null) continue;
    keep.add(file.path);

    const previous = stored.get(file.path);
    const invalidated = options.force === true || fingerprintChanged;
    if (
      !invalidated &&
      previous !== undefined &&
      previous.stamp === stampNow &&
      accept(previous.value, file)
    ) {
      // Unchanged stamp: reuse without touching the file.
      reused.push(file.path);
      hashes.set(file.path, previous.hash);
      values.set(file.path, previous.value);
      continue;
    }
    toCompute.push(index);
  }

  if (options.onHashes !== undefined) {
    // Hash phase: the pending files' hashes, before anything is computed. Their
    // contents are read again as each is computed, so this never holds the
    // project's contents in memory either.
    const early = await mapConcurrent(toCompute, READ_CONCURRENCY, async (index) => {
      const source = await readSafely(read, files[index] as FileRef);
      return source === null ? null : source.hash;
    });
    const allHashes = new Map(hashes);
    const earlyAdded: string[] = [];
    const earlyChanged: string[] = [];
    toCompute.forEach((index, position) => {
      const hash = early[position];
      if (hash === null || hash === undefined) return;
      const path = (files[index] as FileRef).path;
      allHashes.set(path, hash);
      const previous = stored.get(path);
      if (previous === undefined) earlyAdded.push(path);
      else if (previous.hash !== hash || options.force === true || fingerprintChanged) {
        earlyChanged.push(path);
      }
    });
    options.onHashes({
      hashes: allHashes,
      added: earlyAdded,
      changed: earlyChanged,
      pending: toCompute.length,
    });
  }

  // Read phase: only the files whose stamp moved (or that have no entry), and only
  // as they are computed, so a warm run never holds the project's contents in
  // memory.
  const total = toCompute.length;
  let done = 0;
  const computeOne = async (index: number): Promise<void> => {
    const file = files[index] as FileRef;
    const stampNow = stamps[index] as string | null;
    const source = await readSafely(read, file);
    if (source === null) {
      keep.delete(file.path); // vanished since the stamp; let pruning drop it
      return;
    }
    hashes.set(file.path, source.hash);

    const previous = stored.get(file.path);
    const sameContent =
      previous !== undefined &&
      previous.hash === source.hash &&
      options.force !== true &&
      !fingerprintChanged;
    if (sameContent && accept(previous.value, file)) {
      // The stamp moved but the content did not: reuse the value and refresh the
      // stamp, so the next run takes the fast path again.
      reused.push(file.path);
      values.set(file.path, previous.value);
      if (stampNow !== null) await store.put(scope, file.path, { ...previous, stamp: stampNow });
      return;
    }

    if (previous === undefined) added.push(file.path);
    else if (sameContent) reused.push(file.path);
    else changed.push(file.path);

    const value = await compute(file, source, sameContent ? previous.value : undefined);
    if (value === KEEP_STORED) {
      // Nothing computed for this file this time. Its stored entry stands, and
      // `keep` already holds the path, so pruning leaves it alone too.
      if (previous !== undefined) values.set(file.path, previous.value);
      return;
    }
    values.set(file.path, value);
    const entry: CacheEntry<Value> = {
      hash: source.hash,
      ...(stampNow === null ? {} : { stamp: stampNow }),
      value,
      ...(options.fingerprint !== undefined
        ? { meta: { fingerprint: options.fingerprint } }
        : {}),
    };
    await store.put(scope, file.path, entry);
    done += 1;
    options.onProgress?.({ done, total, current: file.path });
  };
  const concurrency =
    typeof options.concurrency === 'function' ? options.concurrency() : options.concurrency;
  await mapConcurrent(toCompute, Math.max(1, concurrency ?? 1), computeOne);
  added.sort();
  changed.sort();
  reused.sort();

  // Prune phase. `keep` holds only files that were successfully read.
  const removed = options.prune === false ? [] : await store.prune(scope, keep);

  return { values, hashes, added, changed, removed, reused, durationMs: Date.now() - startedAt };
}
