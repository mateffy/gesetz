/**
 * The options of `gesetz check`, one place for the command and anything that
 * needs to name them.
 */
import { Options } from '@effect/cli';

export const checkOptions = {
  since: Options.text('since').pipe(
    Options.withDescription(
      'Only report violations in files changed since this git ref (e.g. HEAD~5, main)',
    ),
    Options.optional,
  ),
  rule: Options.text('rule').pipe(
    Options.withDescription(
      'Only run these rules (comma-separated, globs allowed, repeatable) — e.g. --rule tsc for the type checker alone',
    ),
    Options.repeated,
  ),
  category: Options.text('category').pipe(
    Options.withDescription('Only run rules in this category (comma-separated)'),
    Options.optional,
  ),
  format: Options.text('format').pipe(
    Options.withDescription(
      'Output format: pretty (default in a TTY), json (agents/CI), ci (GitHub Actions annotations)',
    ),
    Options.optional,
  ),
  all: Options.boolean('all').pipe(
    Options.withDescription('Print every finding with --format=json (default: the first 50)'),
    Options.withDefault(false),
  ),
  max: Options.integer('max').pipe(
    Options.withDescription(
      'Print at most this many findings with --format=json (default 50; the totals and the stored run keep all of them)',
    ),
    Options.optional,
  ),
  events: Options.text('events').pipe(
    Options.withDescription(
      'Write gesetz.event/1 lines as the run goes: a file path, or - for stdout',
    ),
    Options.optional,
  ),
  shard: Options.text('shard').pipe(
    Options.withDescription(
      'Run part <k> of <n> of the selected rules (e.g. 2/4), split by their last recorded durations',
    ),
    Options.optional,
  ),
  runId: Options.text('run-id').pipe(
    Options.withDescription('Name the run this check records (letters, digits, - and _)'),
    Options.optional,
  ),
  startedBy: Options.text('started-by').pipe(
    Options.withDescription('Who started this run, for the run store (default: direct)'),
    Options.optional,
  ),
  threshold: Options.integer('threshold').pipe(
    Options.withDescription('Minimum passing score per category (0-10). Default: 7'),
    Options.optional,
  ),
  projectRoot: Options.text('project-root').pipe(
    Options.withDescription('Project root directory (default: cwd)'),
    Options.optional,
  ),
  config: Options.text('config').pipe(
    Options.withDescription('Path to gesetz.config.ts (default: <project-root>/gesetz.config.ts)'),
    Options.optional,
  ),
  files: Options.text('files').pipe(
    Options.withDescription(
      'Only check these globs (e.g. "src/a.ts,src/**"). Repeatable, and comma-separated. Rules that cannot match are not run.',
    ),
    Options.repeated,
  ),
  full: Options.boolean('full').pipe(
    Options.withDescription(
      'Bypass the violation cache and re-check everything (no SQLite persistence)',
    ),
    Options.withDefault(false),
  ),
  watch: Options.boolean('watch').pipe(
    Options.withDescription(
      'Re-run checks when files change (incremental via the violation cache)',
    ),
    Options.withDefault(false),
  ),
  throwOnError: Options.boolean('throw').pipe(
    Options.withDescription(
      'Fail hard when a rule or tool adapter cannot run, instead of reporting a critical violation',
    ),
    Options.withDefault(false),
  ),
  daemon: Options.boolean('daemon').pipe(
    Options.withDescription('Use a running daemon for this check, whatever the config says'),
    Options.withDefault(false),
  ),
  noDaemon: Options.boolean('no-daemon').pipe(
    Options.withDescription('Do not use a daemon, whatever the config says'),
    Options.withDefault(false),
  ),
  standalone: Options.boolean('standalone').pipe(
    Options.withDescription(
      'Run immediately: do not wait for, or reuse, another gesetz check in this worktree',
    ),
    Options.withDefault(false),
  ),
  workers: Options.integer('workers').pipe(
    Options.withDescription(
      'Worker threads for the per-file rules (0: none; default 2). GESETZ_WORKERS overrides the default.',
    ),
    Options.optional,
  ),
  jobs: Options.integer('jobs').pipe(
    Options.withDescription(
      'How many gesetz check runs may proceed at once in this worktree (default 1). GESETZ_JOBS overrides.',
    ),
    Options.withDefault(1),
  ),
  waitTimeout: Options.integer('wait-timeout').pipe(
    Options.withDescription(
      'Seconds to wait for a run in flight before running anyway (default 600)',
    ),
    Options.optional,
  ),
  baseline: Options.boolean('baseline').pipe(
    Options.withDescription(
      'Report against .gesetz-baseline.json (the default when the file exists)',
    ),
    Options.withDefault(false),
  ),
  noBaseline: Options.boolean('no-baseline').pipe(
    Options.withDescription('Ignore .gesetz-baseline.json and report the full inventory'),
    Options.withDefault(false),
  ),
};
