# Progress events, a result format and a run store (for fabrik, and any consumer)

> **Status:** DRAFT. Part 1 (performance) shipped in 3.0.0-rc.9.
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

### 3 The run store and history

Every `gesetz check` records its run, whoever started it, so fabrik sees runs it did not start:

```
${XDG_CACHE_HOME:-~/.cache}/gesetz/runs/<sha256(projectRoot)[0..16]>/
  <runId>.events.ndjson    written as the run goes (the live state; a reader tails it)
  <runId>.result.json      written once, atomically (temp file + rename), when it ends
  index.ndjson             one line per finished run: id, startedAt, status, totals, request
```

`runId` is a ULID (time-ordered). Retention: the last 200 runs per project root, and results older
than 30 days, swept on start (the same sweep as the cache). `GESETZ_RUNS` overrides the place,
`GESETZ_RUNS=off` turns recording off. A crashed run leaves an events file without a result; a
reader marks it ended when no line was appended for a minute and the pid in `run.started` is gone.

New CLI: `gesetz runs [--json]` (the index), `gesetz runs show <id>`; `--run-id <id>` lets a caller
name the run it starts (fabrik uses it to link a run to its `invocation`).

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

## Open questions

- Record every run by default, or only with `--record` or an env? Default-on is what lets a
  consumer see runs it did not start.
- Keep the v1 JSON envelope beside `gesetz.result/2`, and for how long?
- `--shard`: split by the last run's durations (needs the run store), or by rule order only?
