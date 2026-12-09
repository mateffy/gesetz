/** Reading the run store: the index, a run, the finding bodies, a run resolved. */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import type { FindingBody, RunIndexEntry, RunResultV2, StoredRun, StoredRunStatus } from './format';
import { monthOf, readLines } from './files';

/** Every finished run, oldest first; with `since`, only the runs after that one. */
export function listRuns(storeDir: string, since?: string): RunIndexEntry[] {
  const entries = readLines<RunIndexEntry>(nodePath.join(storeDir, 'index.ndjson'));
  if (since === undefined) return entries;
  const at = entries.findIndex((entry) => entry.id === since);
  return at === -1 ? entries.filter((entry) => entry.id > since) : entries.slice(at + 1);
}

/** A stored run, from its month folder or its month's compacted pack. */
export function readStoredRun(storeDir: string, entry: RunIndexEntry): StoredRun | null {
  const loose = nodePath.join(storeDir, entry.file);
  try {
    return JSON.parse(nodeFs.readFileSync(loose, 'utf8')) as StoredRun;
  } catch {
    const pack = nodePath.join(storeDir, 'runs', `${monthOf(entry.startedAt)}.ndjson.gz`);
    return readLines<StoredRun>(pack).find((run) => run.run.id === entry.id) ?? null;
  }
}

/**
 * Each rule's last recorded duration, in milliseconds, from the newest runs back:
 * what `--shard` splits by. A cached step took no time worth counting, and a step
 * without a duration (a per-file rule shares the scan) has none, so both are
 * skipped. At most `maxRuns` runs are read.
 */
export function ruleDurations(storeDir: string, maxRuns = 20): Map<string, number> {
  const durations = new Map<string, number>();
  const entries = listRuns(storeDir).filter((entry) => entry.status !== 'abandoned');
  const oldest = Math.max(0, entries.length - maxRuns);
  for (let index = entries.length - 1; index >= oldest; index -= 1) {
    const run = readStoredRun(storeDir, entries[index] as (typeof entries)[number]);
    for (const step of run?.steps ?? []) {
      if (durations.has(step.id) || step.status === 'cached' || step.durationMs === null) continue;
      durations.set(step.id, step.durationMs);
    }
  }
  return durations;
}

/** Every finding body in the store, by id. */
export function readFindingBodies(storeDir: string): Map<string, FindingBody> {
  const dir = nodePath.join(storeDir, 'findings');
  const bodies = new Map<string, FindingBody>();
  let names: string[];
  try {
    names = nodeFs.readdirSync(dir).sort();
  } catch {
    return bodies;
  }
  for (const name of names) {
    if (!name.endsWith('.ndjson') && !name.endsWith('.ndjson.gz')) continue;
    for (const body of readLines<FindingBody>(nodePath.join(dir, name))) bodies.set(body.id, body);
  }
  return bodies;
}

/** A finished run as `gesetz.result/2`, its findings resolved (through `sameAs` too). */
export type ShownRun = Omit<RunResultV2, 'status'> & { readonly status: StoredRunStatus };

export function showRun(storeDir: string, id: string): ShownRun | null {
  const entries = listRuns(storeDir);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const entry = byId.get(id);
  if (entry === undefined) return null;
  const stored = readStoredRun(storeDir, entry);
  if (stored === null) return null;
  let source: StoredRun | null = stored;
  const seen = new Set<string>();
  while (source !== null && source.sameAs !== null && !seen.has(source.run.id)) {
    seen.add(source.run.id);
    const next = byId.get(source.sameAs);
    source = next === undefined ? null : readStoredRun(storeDir, next);
  }
  const bodies = readFindingBodies(storeDir);
  const findings = (source?.at ?? []).flatMap(([index, line, column, endLine, endColumn]) => {
    const body = bodies.get(source?.ids[index] ?? '');
    if (body === undefined) return [];
    return [
      {
        id: body.id,
        step: body.step,
        severity: body.severity,
        path: body.path,
        line,
        column,
        endLine,
        endColumn,
        message: body.message,
        code: body.code,
        fix: body.fix,
        source: body.source,
      },
    ];
  });
  return {
    format: 'gesetz.result/2',
    run: stored.run,
    status: stored.status,
    steps: stored.steps,
    categories: stored.categories,
    findings,
    totals: stored.totals,
  };
}
