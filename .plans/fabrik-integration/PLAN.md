# Progress events, a result format and a run store (for fabrik, and any consumer)

> **Status:** Part 1 (performance) shipped in 3.0.0-rc.9; Part 2 (result, events, run store) in progress.
> **Plan:** `./.plans/fabrik-integration/PLAN.md`
> **Last updated:** 2026-12-09
> **Consumer:** fabrik (its plan: `.plans/gesetz/PLAN.md` in the fabrik repository), which makes
> gesetz its one check system and shows every run of it in a worktree's Checks tab.

## Part 1: performance (done, 3.0.0-rc.9)

- Compiled-matcher cache (`engine/matcher.ts`), used by every glob match in the engine.
- One cache scope for whole, `--files` and `--rule` runs: per-file entries hold each rule's
  result beside its fingerprint (`sync`'s `accept` / `previous`); scoped runs do not prune.
- `codeFingerprint`: the config's project modules, the lockfile and gesetz's version key every
  cached result, so an edit to a rule's helper is seen without `--full`.
- `toolScope` matches requested paths against watch patterns and makes them `cwd`-relative: an
  adapter with a directory pattern was skipped by every scoped run.
- Tools run asynchronously (`execFile`, no output cap) beside the per-file pass; the per-file
  rules run on worker threads (`--workers`, default 2).
- Measured on a 7,700-file TypeScript repository: cold 126 s to 32 s; nothing changed 2.2 s;
  two files 28 s to 3.6 s; identical findings. The peak memory of a cold run rose from 4.0 to
  5.9 GB (workers beside tsgolint); `--workers 0` keeps the old shape. See the CHANGELOG.

## What comes next

All of this is gesetz's own API, written for any consumer; fabrik is the first.

### 1 The result format: `gesetz.result/2`

One JSON document per run. It replaces the v1 envelope for machine readers (`--format=json`
prints it); the v1 envelope stays only as long as gesetz itself wants it.

```ts
interface RunResultV2 {
  format: "gesetz.result/2";
  run: { id: string; root: string; startedAt: string; endedAt: string;
         git: { head: string | null; dirty: boolean };
         request: { files: string[] | null; rules: string[] | null; since: string | null; shard: string | null };
         gesetz: string; codeFingerprint: string };
  status: "passed" | "failed" | "error";      // error: a rule or tool could not run
  steps: Step[];                               // one per rule, in config order
  categories: { name: string; score: number; threshold: number; passed: boolean;
                errors: number; warnings: number; infos: number }[];
  findings: Finding[];                         // all of them; `--max <n>` caps the printed copy only
  totals: { steps: number; passed: number; failed: number; errored: number; cached: number;
            errors: number; warnings: number; infos: number; files: number };
}
interface Step {
  id: string;                                  // the rule id ("oxlint", "no-default-exports")
  label: string; category: string | null;
  kind: "per-file" | "project" | "tool";
  tool: string | null;                         // "oxlint", "vitest", …
  status: "passed" | "failed" | "error" | "skipped" | "cached";
  durationMs: number | null; files: number;    // files it looked at
  counts: { errors: number; warnings: number; infos: number };
  error: string | null;                        // why it could not run
}
interface Finding {
  id: string;                                  // stable: hash of rule, path, line text, message (the baseline identity)
  step: string; severity: "error" | "warn" | "info";
  path: string; line: number | null; column: number | null;
  endLine: number | null; endColumn: number | null;
  message: string; code: string | null;        // the tool's own rule code ("typescript(no-floating-promises)")
  fix: string | null; source: string;
}
```

### 2 The progress events: `gesetz.event/1`

`gesetz check --events <path|->` writes one JSON object per line as the run goes. One flexible
step model fits any tool: a step starts, reports progress in its own unit, reports findings, and
ends.

```ts
type Event =
  | { type: "run.started"; run: RunResultV2["run"]; steps: Pick<Step, "id"|"label"|"category"|"kind"|"tool">[] }
  | { type: "scan.progress"; done: number; total: number }                  // files hashed / computed
  | { type: "step.started"; step: string; at: string }
  | { type: "step.progress"; step: string; done: number; total: number | null; unit: string; current?: string }
                                                                            // unit: "files" | "tests" | "suites" | …
  | { type: "step.findings"; step: string; findings: Finding[] }            // as they are known; may repeat
  | { type: "step.ended"; step: string; status: Step["status"]; durationMs: number; counts: Step["counts"]; error: string | null }
  | { type: "run.ended"; status: RunResultV2["status"]; totals: RunResultV2["totals"] };
```

Adapters report through one new seam in the project-rule context, `ctx.progress({ done, total,
unit, current })` and `ctx.findings(list)`. Per-tool progress, where the tool can say it:
vitest (a reporter, per test file), the per-file pass (files), oxlint and tsc (none mid-run: start
and end only), PHPUnit/Pest (JUnit at the end). A per-file rule's step progress is the scan's.

### 3 The run store: every run, kept for good

**Decided:** every `gesetz check` records its run by default, whoever started it, and the history
is never cut: every run and every run's findings are kept. `GESETZ_RUNS=<dir>` moves the store,
`GESETZ_RUNS=off` turns recording off for one process (gesetz's own test suites use it).

A red run of fabrik's repository has ~1,150 findings, and most runs repeat most of the previous
run's findings at the same or shifted lines. So the store keeps a finding's **body once** and each
run's **occurrences** as references, and a run whose occurrences equal its predecessor's stores a
pointer instead of the list. Plain files, append-only, so any reader (fabrik over `Host.fs`) can
read and watch them without a database driver:

```
${XDG_CACHE_HOME:-~/.cache}/gesetz/runs/<sha256(projectRoot)[0..16]>/
  root.json                    { "root": "/abs/path", "format": "gesetz.runs/1" }
  index.ndjson                 one line per run as it ends: id, startedAt, endedAt, status, totals,
                               request, head, dirty, startedBy, occurrences file, sameAs
  live/<runId>.events.ndjson   `gesetz.event/1` lines while the run goes; removed when it ends
  runs/<yyyy-mm>/<runId>.json  the run's `gesetz.result/2` without finding bodies: steps,
                               categories, totals, and `occurrences` (below) or `sameAs: <runId>`
  findings/<yyyy-mm>.ndjson    finding bodies, appended the first time an identity is seen:
                               { id, step, severity, path, message, code, fix, source, lineText }
```

- **Identity.** A finding's `id` is the baseline identity gesetz already has (`violationHash`: rule,
  path, message and the offending line's text, not its number), so a finding that moved lines is
  the same finding. Its body is written once per store, ever.
- **Occurrences.** `[[findingIdIndex, line, column, endLine, endColumn], …]` against a per-run
  `ids` table (`ids: [id…]`): ~20 bytes per finding. ~25 KB for a red run of fabrik's size; a
  passing run's list is empty.
- **Compaction.** `sameAs` when a run's occurrences (ids and positions) equal the previous finished
  run's with the same request; that is most of an agent's repeated runs, and costs one line. A
  run with a different request (`--files`) points at nothing and stores its own list. `gesetz runs
  compact` (run on start at most once a day, under the store's lock) gzips month folders older
  than the current one (`runs/2026-11.tar.gz`, `findings/2026-11.ndjson.gz`); readers read both.
- **Indexes.** `index.ndjson` is the run index (time-ordered: run ids are ULIDs). Finding history
  ("since when is this finding here", "which runs had it") is computed by a reader from the
  occurrences, and kept in the consumer's store (fabrik's indexes below), not in gesetz's files.
- **Writes are crash-safe.** Each file is written as a temp file and renamed, and `index.ndjson`
  and `findings/*.ndjson` take one `appendFile` per line under the store's lock (the same lock file
  scheme as the cache). A run that crashed leaves `live/<runId>.events.ndjson` without an index
  line; the next `gesetz check` (or a reader) marks it `abandoned` when no line was appended for a
  minute and the pid in `run.started` is gone, and appends its index line.

New CLI: `gesetz runs [--json] [--since <runId>]` (the index after a run), `gesetz runs show <id>
[--json]` (a run with its finding bodies resolved), `gesetz runs compact`; `--run-id <id>` names
the run a caller starts, `--started-by <who>` labels it (fabrik passes `fabrik-check`, `gate`,
`check-paths`; a run without it is `direct`).

### 4 One system needs gesetz to run what fabrik's `checks` run

- **`@gesetz/command`**: any shell command as a rule — `command({ id: "build", run: "pnpm build",
  parse: "tsc" | "vitest-json" | "junit" | "unix" | "none" })`; exit status decides when `parse` is
  `none`. This is how a project's `pnpm test` or `pnpm build` becomes a step, so `.fabrik/config.ts`
  `checks` can go.
- **`--shard <k>/<n>`**: splits the rules into n parts by a stable cost estimate (the last run's
  durations from the run store, else rule order); it replaces fabrik's `FABRIK_CHECK_PART` and
  `rulesOf`.
- **Memory, next step**: an option for the oxlint adapter to run its type-aware pass once per
  tsconfig project in sequence (`typeAwareBy: "project"`), so tsgolint holds one program at a
  time; and the per-file pool waits for a running tool above a memory budget
  (`--memory <GB>`). Both measured before they are defaults.
- **Per-file tools on edits**: oxfmt (and oxlint without type-aware rules) answer per file; their
  results can be cached per file like the per-file rules, so a one-file edit reformats-checks one
  file. tsgolint cannot: a type change in one file changes other files' answers.

## Decisions (2026-12-09)

- Every run is recorded by default (`GESETZ_RUNS=off` opts one process out).
- The history is never cut: every run and every run's findings are kept; the store is compact by
  construction (finding bodies once, occurrences per run, `sameAs`) and month folders are gzipped.
- Worker threads stay on by default (2).
- The consumer (fabrik) replaces its own `checks` with gesetz entirely, so `@gesetz/command` and
  `--shard` are needed.
