/**
 * The run store (`gesetz.runs/1`): every run of `gesetz check`, kept for good.
 *
 * ```
 * ${GESETZ_RUNS:-${XDG_CACHE_HOME:-~/.cache}/gesetz/runs}/<sha256(root)[0..16]>/
 *   root.json                    { root, format }
 *   index.ndjson                 one RunIndexEntry per finished run
 *   live/<runId>.events.ndjson   gesetz.event/1 while the run goes; removed when it ends
 *   runs/<yyyy-mm>/<runId>.json  StoredRun: the result without finding bodies
 *   runs/<yyyy-mm>.ndjson.gz     an older month, compacted: one StoredRun per line
 *   findings/<yyyy-mm>.ndjson    FindingBody, appended the first time an identity is seen
 *   findings/<yyyy-mm>.ndjson.gz an older month, compacted
 * ```
 *
 * A finding's body is written once per store; a run keeps references to it
 * (`ids`) and its positions (`at`), or, when its occurrences equal the previous
 * finished run's with the same request, only `sameAs`. Files are written whole
 * (temp file, then rename) or appended one line at a time, always under the
 * store's lock, so a reader never sees half a line and a crash loses at most the
 * run it interrupted — which the next run marks `abandoned`.
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import {
  RUNS_FORMAT,
  type FindingBody,
  type GesetzEvent,
  type Occurrence,
  type RunIndexEntry,
  type RunInfo,
  type RunResultV2,
  type RunTotals,
  type Step,
  type StepHead,
  type StoredRun,
} from './format';
import { appendLine, monthOf, processAlive, readLines, withStoreLock, writeWhole } from './files';
import { listRuns, readFindingBodies, readStoredRun, type ShownRun } from './read';

/** A run whose live file saw no line for this long, and whose process is gone, was abandoned. */
export const ABANDONED_AFTER_MS = 60_000;

// ─── Writing ──────────────────────────────────────────────────────────────────

function sameRequest(a: RunIndexEntry['request'], b: RunIndexEntry['request']): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameOccurrences(
  a: Pick<StoredRun, 'ids' | 'at'>,
  b: Pick<StoredRun, 'ids' | 'at'>,
): boolean {
  return JSON.stringify([a.ids, a.at]) === JSON.stringify([b.ids, b.at]);
}

/** The occurrences of a run: an id table and positions into it. */
export function occurrencesOf(result: Pick<RunResultV2, 'findings'>): {
  ids: string[];
  at: Occurrence[];
} {
  const ids: string[] = [];
  const index = new Map<string, number>();
  const at: Occurrence[] = [];
  for (const finding of result.findings) {
    let position = index.get(finding.id);
    if (position === undefined) {
      position = ids.length;
      ids.push(finding.id);
      index.set(finding.id, position);
    }
    at.push([position, finding.line, finding.column, finding.endLine, finding.endColumn]);
  }
  return { ids, at };
}

function indexEntryOf(stored: StoredRun, file: string): RunIndexEntry {
  return {
    id: stored.run.id,
    startedAt: stored.run.startedAt,
    endedAt: stored.run.endedAt,
    status: stored.status,
    totals: stored.totals,
    request: stored.run.request,
    head: stored.run.git.head,
    dirty: stored.run.git.dirty,
    startedBy: stored.run.startedBy,
    file,
    sameAs: stored.sameAs,
  };
}

/**
 * Stores a finished run: its finding bodies not yet in the store, its run file,
 * its index line; then removes its live file. Holds the lock throughout.
 *
 * `lineTexts` maps a finding id to its offending line's text, kept in the body.
 */
export function recordRun(
  storeDir: string,
  result: RunResultV2 | ShownRun,
  lineTexts: ReadonlyMap<string, string | null> = new Map(),
): RunIndexEntry {
  return withStoreLock(storeDir, () => {
    ensureRoot(storeDir, result.run.root);
    const { ids, at } = occurrencesOf(result);
    const entries = listRuns(storeDir);
    const previous = entries
      .toReversed()
      .find(
        (entry) => entry.status !== 'abandoned' && sameRequest(entry.request, result.run.request),
      );
    let sameAs: string | null = null;
    if (previous !== undefined) {
      const stored = readStoredRun(storeDir, previous);
      if (stored !== null) {
        const resolved =
          stored.sameAs === null
            ? stored
            : (() => {
                const target = entries.find((entry) => entry.id === stored.sameAs);
                return target === undefined ? null : readStoredRun(storeDir, target);
              })();
        if (resolved !== null && sameOccurrences(resolved, { ids, at })) {
          sameAs = resolved.run.id;
        }
      }
    }

    if (sameAs === null && result.findings.length > 0) {
      const known = readFindingBodies(storeDir);
      const month = monthOf(result.run.startedAt);
      const findingsFile = nodePath.join(storeDir, 'findings', `${month}.ndjson`);
      for (const finding of result.findings) {
        if (known.has(finding.id)) continue;
        const body: FindingBody = {
          id: finding.id,
          step: finding.step,
          severity: finding.severity,
          path: finding.path,
          message: finding.message,
          code: finding.code,
          fix: finding.fix,
          source: finding.source,
          lineText: lineTexts.get(finding.id) ?? null,
        };
        appendLine(findingsFile, body);
        known.set(finding.id, body);
      }
    }

    const stored: StoredRun = {
      format: RUNS_FORMAT,
      run: result.run,
      status: result.status,
      steps: result.steps,
      categories: result.categories,
      totals: result.totals,
      sameAs,
      ids: sameAs === null ? ids : [],
      at: sameAs === null ? at : [],
    };
    const file = nodePath.posix.join(
      'runs',
      monthOf(result.run.startedAt),
      `${result.run.id}.json`,
    );
    writeWhole(nodePath.join(storeDir, file), JSON.stringify(stored));
    const entry = indexEntryOf(stored, file);
    appendLine(nodePath.join(storeDir, 'index.ndjson'), entry);
    nodeFs.rmSync(liveFileOf(storeDir, result.run.id), { force: true });
    return entry;
  });
}

function ensureRoot(storeDir: string, root: string): void {
  const path = nodePath.join(storeDir, 'root.json');
  if (nodeFs.existsSync(path)) return;
  writeWhole(path, JSON.stringify({ root, format: RUNS_FORMAT }));
}

export function liveFileOf(storeDir: string, runId: string): string {
  return nodePath.join(storeDir, 'live', `${runId}.events.ndjson`);
}

/** A run being recorded: its live events file. */
export interface LiveRun {
  readonly storeDir: string;
  readonly id: string;
  /** Appends one event line. Never throws: recording must not fail a check. */
  append(event: GesetzEvent): void;
}

/** Starts recording a run: writes `root.json` and the live file's `run.started` line. */
export function beginRun(
  storeDir: string,
  run: Omit<RunInfo, 'endedAt'>,
  steps: readonly StepHead[],
): LiveRun {
  nodeFs.mkdirSync(nodePath.join(storeDir, 'live'), { recursive: true });
  ensureRoot(storeDir, run.root);
  const path = liveFileOf(storeDir, run.id);
  const started: GesetzEvent = {
    type: 'run.started',
    format: 'gesetz.event/1',
    pid: process.pid,
    run,
    steps,
  };
  nodeFs.writeFileSync(path, `${JSON.stringify(started)}\n`);
  return {
    storeDir,
    id: run.id,
    append(event) {
      try {
        nodeFs.appendFileSync(path, `${JSON.stringify(event)}\n`);
      } catch {
        // A full disk or a removed store: the check goes on without its record.
        return;
      }
    },
  };
}

// ─── Abandoned runs ───────────────────────────────────────────────────────────

const ZERO_TOTALS: RunTotals = {
  steps: 0,
  passed: 0,
  failed: 0,
  errored: 0,
  cached: 0,
  errors: 0,
  warnings: 0,
  infos: 0,
  files: 0,
};

/**
 * Marks the runs whose process died mid-run as `abandoned`: a live file with no
 * new line for `ABANDONED_AFTER_MS` whose pid is gone. What its events said is
 * kept: each step's end where it got that far, `error` for the rest.
 */
export function sweepAbandoned(storeDir: string, now: number = Date.now()): string[] {
  const liveDir = nodePath.join(storeDir, 'live');
  let names: string[];
  try {
    names = nodeFs.readdirSync(liveDir);
  } catch {
    return [];
  }
  const swept: string[] = [];
  for (const name of names) {
    if (!name.endsWith('.events.ndjson')) continue;
    const path = nodePath.join(liveDir, name);
    let mtime: number;
    try {
      mtime = nodeFs.statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtime < ABANDONED_AFTER_MS) continue;
    const events = readLines<GesetzEvent>(path);
    const head = events[0];
    if (head === undefined || head.type !== 'run.started') {
      nodeFs.rmSync(path, { force: true });
      continue;
    }
    if (processAlive(head.pid)) continue;
    const ended = new Map<string, Extract<GesetzEvent, { type: 'step.ended' }>>();
    for (const event of events) if (event.type === 'step.ended') ended.set(event.step, event);
    const steps: Step[] = head.steps.map((step) => {
      const end = ended.get(step.id);
      return {
        ...step,
        status: end?.status ?? 'error',
        durationMs: end?.durationMs ?? null,
        files: 0,
        counts: end?.counts ?? { errors: 0, warnings: 0, infos: 0 },
        error: end === undefined ? 'the run ended before this step did' : end.error,
      };
    });
    const abandoned: ShownRun = {
      format: 'gesetz.result/2',
      run: { ...head.run, endedAt: new Date(mtime).toISOString() },
      status: 'abandoned',
      steps,
      categories: [],
      findings: [],
      totals: { ...ZERO_TOTALS, steps: steps.length },
    };
    recordRun(storeDir, abandoned);
    swept.push(head.run.id);
  }
  return swept;
}
