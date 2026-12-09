/** Compaction: older months packed into gzip files; nothing is dropped. */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { StoredRun } from './format';
import { monthOf, readLines, withStoreLock, writeWhole } from './files';

/** Compaction runs at most this often. */
const COMPACT_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Packs every month before the current one: `runs/<m>/` into `runs/<m>.ndjson.gz`
 * and `findings/<m>.ndjson` into `findings/<m>.ndjson.gz`. Nothing is dropped.
 */
export function compactRuns(storeDir: string, now: Date = new Date()): string[] {
  const current = monthOf(now.toISOString());
  return withStoreLock(storeDir, () => {
    const packed: string[] = [];
    const runsDir = nodePath.join(storeDir, 'runs');
    let months: string[] = [];
    try {
      months = nodeFs
        .readdirSync(runsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name < current)
        .map((entry) => entry.name);
    } catch {
      months = [];
    }
    for (const month of months) {
      const dir = nodePath.join(runsDir, month);
      const pack = nodePath.join(runsDir, `${month}.ndjson.gz`);
      const existing = readLines<StoredRun>(pack);
      const loose = nodeFs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => nodeFs.readFileSync(nodePath.join(dir, name), 'utf8').trim());
      const lines = [...existing.map((run) => JSON.stringify(run)), ...loose];
      writeWhole(pack, gzipSync(`${lines.join('\n')}\n`));
      nodeFs.rmSync(dir, { recursive: true, force: true });
      packed.push(`runs/${month}`);
    }
    const findingsDir = nodePath.join(storeDir, 'findings');
    let findingFiles: string[] = [];
    try {
      findingFiles = nodeFs
        .readdirSync(findingsDir)
        .filter((name) => name.endsWith('.ndjson') && monthOf(name) < current);
    } catch {
      findingFiles = [];
    }
    for (const name of findingFiles) {
      const path = nodePath.join(findingsDir, name);
      const pack = `${path}.gz`;
      const existing = nodeFs.existsSync(pack)
        ? gunzipSync(nodeFs.readFileSync(pack)).toString('utf8')
        : '';
      writeWhole(pack, gzipSync(existing + nodeFs.readFileSync(path, 'utf8')));
      nodeFs.rmSync(path, { force: true });
      packed.push(`findings/${name}`);
    }
    writeWhole(
      nodePath.join(storeDir, 'compacted.json'),
      JSON.stringify({ at: now.toISOString() }),
    );
    return packed;
  });
}

/** Compacts when the last compaction is older than a day. */
export function compactIfDue(storeDir: string, now: Date = new Date()): string[] {
  try {
    const last = JSON.parse(
      nodeFs.readFileSync(nodePath.join(storeDir, 'compacted.json'), 'utf8'),
    ) as { at?: unknown };
    if (typeof last.at === 'string' && now.getTime() - Date.parse(last.at) < COMPACT_EVERY_MS) {
      return [];
    }
  } catch {
    // Never compacted, or an unreadable marker: compact now.
    return compactRuns(storeDir, now);
  }
  return compactRuns(storeDir, now);
}
