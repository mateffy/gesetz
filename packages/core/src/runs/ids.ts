/** Where a project's runs are kept, and how a run is named. */
import { createHash, randomBytes } from 'node:crypto';
import * as nodePath from 'node:path';
import { defaultCacheDir } from '../engine/cache-path';

const HASH_PREFIX = 16;

/**
 * The directory every project's runs live under, or null when recording is off
 * (`GESETZ_RUNS=off`).
 */
export function runsBaseDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env['GESETZ_RUNS'];
  if (configured === 'off') return null;
  if (configured !== undefined && configured.trim() !== '') return nodePath.resolve(configured);
  return nodePath.join(defaultCacheDir(), 'runs');
}

/** The store directory of one project root. */
export function runStoreDir(baseDir: string, projectRoot: string): string {
  const root = nodePath.resolve(projectRoot);
  return nodePath.join(
    baseDir,
    createHash('sha256').update(root).digest('hex').slice(0, HASH_PREFIX),
  );
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_TIME_CHARS = 10;
const ULID_RANDOM_CHARS = 16;

/** A ULID: 10 characters of time, 16 of randomness; sorts by time. */
export function newRunId(now: number = Date.now()): string {
  let time = '';
  let rest = now;
  for (let index = 0; index < ULID_TIME_CHARS; index += 1) {
    time = CROCKFORD[rest % CROCKFORD.length] + time;
    rest = Math.floor(rest / CROCKFORD.length);
  }
  const bytes = randomBytes(ULID_RANDOM_CHARS);
  let random = '';
  for (let index = 0; index < ULID_RANDOM_CHARS; index += 1) {
    random += CROCKFORD[(bytes[index] ?? 0) % CROCKFORD.length];
  }
  return time + random;
}

const RUN_ID = /^[0-9A-Za-z_-]{1,80}$/;

/** A caller-named run id must be a plain file name. */
export function isValidRunId(id: string): boolean {
  return RUN_ID.test(id);
}
