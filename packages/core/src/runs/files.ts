/**
 * The run store's file primitives: whole-file writes (temp file, rename),
 * one-line appends, tolerant line reads (plain or gzipped), and the store's lock.
 */
import { randomBytes } from 'node:crypto';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { gunzipSync } from 'node:zlib';

/** A lock older than this is a crashed holder's, and is taken over. */
const STALE_LOCK_MS = 30_000;
/** How long a writer waits for the lock before it gives up. */
const LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 15;
/** Random bytes in a temp file's name. */
const TEMP_SUFFIX_BYTES = 4;
/** `yyyy-mm`, the length of a month key. */
const MONTH_LENGTH = 7;

/** The month (`yyyy-mm`) of an ISO time or of a month-named file. */
export function monthOf(isoOrName: string): string {
  return isoOrName.slice(0, MONTH_LENGTH);
}

export function writeWhole(path: string, content: string | Buffer): void {
  nodeFs.mkdirSync(nodePath.dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(TEMP_SUFFIX_BYTES).toString('hex')}.tmp`;
  nodeFs.writeFileSync(temp, content);
  nodeFs.renameSync(temp, path);
}

export function appendLine(path: string, value: unknown): void {
  nodeFs.mkdirSync(nodePath.dirname(path), { recursive: true });
  nodeFs.appendFileSync(path, `${JSON.stringify(value)}\n`);
}

export function readLines<T>(path: string): T[] {
  let text: string;
  try {
    text = path.endsWith('.gz')
      ? gunzipSync(nodeFs.readFileSync(path)).toString('utf8')
      : nodeFs.readFileSync(path, 'utf8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A torn last line from a crash mid-append: it never finished, so it never counted.
      continue;
    }
  }
  return out;
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn` holding the store's lock: a directory, made atomically. */
export function withStoreLock<T>(storeDir: string, fn: () => T): T {
  nodeFs.mkdirSync(storeDir, { recursive: true });
  const lock = nodePath.join(storeDir, 'lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      nodeFs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
      let age = 0;
      try {
        age = Date.now() - nodeFs.statSync(lock).mtimeMs;
      } catch {
        continue; // released between the two calls
      }
      if (age > STALE_LOCK_MS) {
        nodeFs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`the run store at ${storeDir} stayed locked for ${LOCK_WAIT_MS} ms`, {
          cause: error,
        });
      }
      sleep(LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    nodeFs.rmSync(lock, { recursive: true, force: true });
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 'EPERM';
  }
}
