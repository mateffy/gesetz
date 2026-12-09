/**
 * `gesetz runs`: the run store of a project.
 *
 *   gesetz runs [--json] [--since <runId>]   the finished runs, oldest first
 *   gesetz runs show [--json] <id>           one run, its findings resolved
 *   gesetz runs compact                      pack the months before this one
 */
import * as nodePath from 'node:path';
import { Args, Command, Options } from '@effect/cli';
import { Console, Effect, Option } from 'effect';
import {
  compactRuns,
  listRuns,
  runStoreDir,
  runsBaseDir,
  showRun,
  type RunIndexEntry,
  type ShownRun,
} from '@gesetz/core';

const projectRootOption = Options.text('project-root').pipe(
  Options.withDescription('Project root directory (default: cwd)'),
  Options.optional,
);

/** The store directory for a project root, or null with a reason when recording is off. */
function storeFor(projectRoot: Option.Option<string>): string | null {
  const base = runsBaseDir();
  if (base === null) return null;
  return runStoreDir(base, nodePath.resolve(Option.getOrElse(projectRoot, () => process.cwd())));
}

const OFF = 'Recording is off (GESETZ_RUNS=off): there is no run store to read.';

/** One line per run, for a person. */
export function formatRunLine(entry: RunIndexEntry): string {
  const mark =
    entry.status === 'passed'
      ? 'pass'
      : entry.status === 'failed'
        ? 'FAIL'
        : entry.status.toUpperCase();
  const scope = entry.request.files === null ? '' : ` files: ${entry.request.files.join(',')}`;
  const same = entry.sameAs === null ? '' : ` (same findings as ${entry.sameAs})`;
  return `${entry.id}  ${entry.startedAt}  ${mark}  ${entry.totals.errors} errors, ${entry.totals.warnings} warnings  ${entry.startedBy}${scope}${same}`;
}

/** A run, for a person: its steps, then its findings by file. */
export function formatShownRun(run: ShownRun): string {
  const lines = [`${run.run.id}  ${run.status}  ${run.run.startedAt} → ${run.run.endedAt}`];
  for (const step of run.steps) {
    lines.push(
      `  ${step.status.padEnd(7)} ${step.id}  ${step.counts.errors}e ${step.counts.warnings}w${step.error === null ? '' : `  ${step.error}`}`,
    );
  }
  for (const finding of run.findings) {
    const at = finding.line === null ? finding.path : `${finding.path}:${finding.line}`;
    lines.push(`  ${finding.severity.padEnd(5)} ${at}  ${finding.step}: ${finding.message}`);
  }
  return lines.join('\n');
}

const listOptions = {
  json: Options.boolean('json').pipe(Options.withDefault(false)),
  since: Options.text('since').pipe(
    Options.withDescription('Only the runs after this run id'),
    Options.optional,
  ),
  projectRoot: projectRootOption,
};

/** `gesetz runs` and `gesetz runs list`: the index, as lines or as JSON lines. */
const printRuns = (opts: {
  readonly json: boolean;
  readonly since: Option.Option<string>;
  readonly projectRoot: Option.Option<string>;
}) =>
  Effect.gen(function* () {
    const dir = storeFor(opts.projectRoot);
    if (dir === null) return yield* Console.error(OFF);
    const entries = listRuns(dir, Option.getOrUndefined(opts.since));
    if (opts.json) {
      yield* Console.log(entries.map((entry) => JSON.stringify(entry)).join('\n'));
      return;
    }
    yield* Console.log(
      entries.length === 0 ? 'No runs recorded yet.' : entries.map(formatRunLine).join('\n'),
    );
  });

const listCommand = Command.make('list', listOptions, printRuns).pipe(
  Command.withDescription('List the recorded runs of this project, oldest first'),
);

const showCommand = Command.make(
  'show',
  {
    id: Args.text({ name: 'id' }),
    json: Options.boolean('json').pipe(Options.withDefault(false)),
    projectRoot: projectRootOption,
  },
  (opts) =>
    Effect.gen(function* () {
      const dir = storeFor(opts.projectRoot);
      if (dir === null) return yield* Console.error(OFF);
      const run = showRun(dir, opts.id);
      if (run === null) {
        yield* Console.error(`No recorded run '${opts.id}' in this project.`);
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
        return;
      }
      yield* Console.log(opts.json ? JSON.stringify(run) : formatShownRun(run));
    }),
).pipe(Command.withDescription('Show one recorded run with its findings'));

const compactCommand = Command.make('compact', { projectRoot: projectRootOption }, (opts) =>
  Effect.gen(function* () {
    const dir = storeFor(opts.projectRoot);
    if (dir === null) return yield* Console.error(OFF);
    const packed = compactRuns(dir);
    yield* Console.log(
      packed.length === 0 ? 'Nothing to compact.' : `Packed ${packed.join(', ')}.`,
    );
  }),
).pipe(
  Command.withDescription('Pack the months before this one into .gz files (nothing is dropped)'),
);

export const runsCommand = Command.make('runs', listOptions, printRuns).pipe(
  Command.withDescription('The recorded runs of this project (every gesetz check is recorded)'),
  Command.withSubcommands([listCommand, showCommand, compactCommand]),
);
