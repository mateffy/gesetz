/**
 * The formats a run is reported and kept in.
 *
 * - `gesetz.result/2`: one document per run, what `check --format=json` prints.
 * - `gesetz.event/1`: one JSON object per line while a run goes (`--events`, and
 *   the run store's live file).
 * - `gesetz.runs/1`: the run store's files (`runs/store.ts`).
 *
 * These are contracts read by other programs, so they are plain data: no class,
 * no function, nothing a JSON round trip changes.
 */

export const RESULT_FORMAT = 'gesetz.result/2';
export const EVENT_FORMAT = 'gesetz.event/1';
export const RUNS_FORMAT = 'gesetz.runs/1';

/** Who started a run. A run started without `--started-by` is `direct`. */
export type StartedBy = string;

export interface RunRequest {
  readonly files: readonly string[] | null;
  readonly rules: readonly string[] | null;
  readonly since: string | null;
  readonly shard: string | null;
}

/** What a run is: who, where, when, over which tree, with which request. */
export interface RunInfo {
  readonly id: string;
  readonly root: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly git: { readonly head: string | null; readonly dirty: boolean };
  readonly request: RunRequest;
  readonly gesetz: string;
  readonly codeFingerprint: string;
  readonly startedBy: StartedBy;
}

export type StepKind = 'per-file' | 'project' | 'tool';
export type StepStatus = 'passed' | 'failed' | 'error' | 'skipped' | 'cached';
export type FindingSeverity = 'error' | 'warn' | 'info';

export interface StepCounts {
  readonly errors: number;
  readonly warnings: number;
  readonly infos: number;
}

/** One rule of the run. */
export interface Step {
  readonly id: string;
  readonly label: string;
  readonly category: string | null;
  readonly kind: StepKind;
  readonly tool: string | null;
  readonly status: StepStatus;
  readonly durationMs: number | null;
  readonly files: number;
  readonly counts: StepCounts;
  readonly error: string | null;
}

/** One finding of the run. `id` is its identity across runs: rule, path, message, line text. */
export interface Finding {
  readonly id: string;
  readonly step: string;
  readonly severity: FindingSeverity;
  readonly path: string;
  readonly line: number | null;
  readonly column: number | null;
  readonly endLine: number | null;
  readonly endColumn: number | null;
  readonly message: string;
  readonly code: string | null;
  readonly fix: string | null;
  readonly source: string;
}

export interface CategoryResult {
  readonly name: string;
  readonly score: number;
  readonly threshold: number;
  readonly passed: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly infos: number;
}

export interface RunTotals {
  readonly steps: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly cached: number;
  readonly errors: number;
  readonly warnings: number;
  readonly infos: number;
  readonly files: number;
}

export type RunStatus = 'passed' | 'failed' | 'error';

export interface RunResultV2 {
  readonly format: typeof RESULT_FORMAT;
  readonly run: RunInfo;
  readonly status: RunStatus;
  readonly steps: readonly Step[];
  readonly categories: readonly CategoryResult[];
  readonly findings: readonly Finding[];
  readonly totals: RunTotals;
}

/** What a step is, before it has run. */
export type StepHead = Pick<Step, 'id' | 'label' | 'category' | 'kind' | 'tool'>;

/** One line of `gesetz.event/1`. The first line of a stream is `run.started`, which names the run. */
export type GesetzEvent =
  | {
      readonly type: 'run.started';
      readonly format: typeof EVENT_FORMAT;
      readonly pid: number;
      readonly run: Omit<RunInfo, 'endedAt'>;
      readonly steps: readonly StepHead[];
    }
  | { readonly type: 'scan.progress'; readonly done: number; readonly total: number }
  | { readonly type: 'step.started'; readonly step: string; readonly at: string }
  | {
      readonly type: 'step.progress';
      readonly step: string;
      readonly done: number;
      readonly total: number | null;
      readonly unit: string;
      readonly current?: string | undefined;
    }
  | { readonly type: 'step.findings'; readonly step: string; readonly findings: readonly Finding[] }
  | {
      readonly type: 'step.ended';
      readonly step: string;
      readonly status: StepStatus;
      readonly durationMs: number;
      readonly counts: StepCounts;
      readonly error: string | null;
    }
  | {
      readonly type: 'run.ended';
      readonly status: RunStatus | 'abandoned';
      readonly totals: RunTotals;
    };

/** The events the engine itself emits (the CLI adds `run.started` and `run.ended`). */
export type EngineEvent = Exclude<GesetzEvent, { type: 'run.started' } | { type: 'run.ended' }>;

// ─── The run store (`gesetz.runs/1`) ──────────────────────────────────────────

/** A finding's body, kept once per store: everything but its position. */
export interface FindingBody {
  readonly id: string;
  readonly step: string;
  readonly severity: FindingSeverity;
  readonly path: string;
  readonly message: string;
  readonly code: string | null;
  readonly fix: string | null;
  readonly source: string;
  readonly lineText: string | null;
}

/** `[index into ids, line, column, endLine, endColumn]`. */
export type Occurrence = readonly [
  number,
  number | null,
  number | null,
  number | null,
  number | null,
];

export type StoredRunStatus = RunStatus | 'abandoned';

/** `runs/<yyyy-mm>/<runId>.json`: a result without finding bodies. */
export interface StoredRun {
  readonly format: typeof RUNS_FORMAT;
  readonly run: RunInfo;
  readonly status: StoredRunStatus;
  readonly steps: readonly Step[];
  readonly categories: readonly CategoryResult[];
  readonly totals: RunTotals;
  /** The run whose occurrences these are, when they are the same; then `ids`/`at` are empty. */
  readonly sameAs: string | null;
  readonly ids: readonly string[];
  readonly at: readonly Occurrence[];
}

/** One line of `index.ndjson`. */
export interface RunIndexEntry {
  readonly id: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly status: StoredRunStatus;
  readonly totals: RunTotals;
  readonly request: RunRequest;
  readonly head: string | null;
  readonly dirty: boolean;
  readonly startedBy: StartedBy;
  /** The run's file, relative to the store directory: `runs/2026-12/<id>.json`. */
  readonly file: string;
  readonly sameAs: string | null;
}

/** `root.json`. */
export interface StoreRoot {
  readonly root: string;
  readonly format: typeof RUNS_FORMAT;
}
