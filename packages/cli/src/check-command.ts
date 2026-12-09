/**
 * `gesetz check`: resolve the request, run it (directly, coordinated with other
 * checks in the worktree, or answered by a daemon), record it, and report it.
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { Command } from '@effect/cli';
import { Console, Effect, Option } from 'effect';
import {
  parseShard,
  ruleDurations,
  runStoreDir,
  runsBaseDir,
  shardRules,
  baselinePathFor,
  coordinateRun,
  isValidRunId,
  newRunId,
  runAll,
  socketPathFor,
  type BaselineFile,
  type CoordinationOutcome,
  type RunResult,
} from '@gesetz/core';
import { loadConfig } from './load-config';
import { RUNTIME, resolveStorage } from './storage';
import { loadBaseline } from './baseline';
import { requestKeyFor, resolveCoordinationKnobs } from './check-coordination';
import { parseFileRequest, resolveCheckScope } from './check';
import { checkOptions } from './check-options';
import { reportOutcome } from './check-report';
import { watchAndRerun } from './check-watch';
import { askDaemonForCheck } from './daemon-ask';
import { resolveDaemonMode } from './daemon-mode';
import { detectFormat, type OutputFormat } from './format';
import { startRecording } from './run-record';
import { filePoolFactory, resolveWorkerCount } from './file-pool';

/** How long a check waits on a daemon before running the work itself. */
const DAEMON_WAIT_MS = 120_000;

/**
 * Findings `--format=json` prints unless told otherwise: an agent reading the
 * output gets a preview, and the totals say how many there are.
 */
const DEFAULT_PRINTED_FINDINGS = 50;

export const checkCommand = Command.make('check', checkOptions, (opts) =>
  Effect.gen(function* () {
    const root = nodePath.resolve(Option.getOrElse(opts.projectRoot, () => process.cwd()));
    const changedSince = Option.getOrUndefined(opts.since);
    const configPath = Option.getOrUndefined(opts.config);
    const fileRequest = parseFileRequest(opts.files);
    const config = yield* loadConfig(root, {
      changedSince,
      configPath,
      // An explicit --project-root both locates the config and names the tree
      // to scan, so it must beat the config's own projectRoot.
      projectRootOverride: Option.isSome(opts.projectRoot),
    }).pipe(
      Effect.catchTag('ConfigNotFoundError', (e) =>
        Effect.gen(function* () {
          yield* Console.error(e.message);
          return yield* Effect.fail(e);
        }),
      ),
    );

    const ruleFilter = parseFileRequest(opts.rule);
    let scope: ReturnType<typeof resolveCheckScope>;
    try {
      scope = resolveCheckScope({
        rules: config.rules,
        configuredThresholds: config.thresholds,
        categoryFilter: Option.getOrUndefined(opts.category),
        ruleFilter,
        thresholdOverride: Option.getOrUndefined(opts.threshold),
      });
    } catch (error) {
      // A filter matching no rule is a mistake worth one clean line, not a stack
      // trace: `filterRules` already names the rules that exist.
      yield* Console.error(error instanceof Error ? error.message : String(error));
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
      return;
    }
    // `--shard k/n`: one part of the selected rules, split by the run store's
    // last durations so the parts take about as long as each other.
    const shardText = Option.getOrUndefined(opts.shard);
    let shardedRules = scope.rules;
    if (shardText !== undefined) {
      try {
        const spec = parseShard(shardText);
        const base = runsBaseDir();
        shardedRules = shardRules(
          scope.rules,
          spec,
          base === null ? new Map() : ruleDurations(runStoreDir(base, root)),
        );
      } catch (error) {
        yield* Console.error(error instanceof Error ? error.message : String(error));
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
        return;
      }
      yield* Console.error(
        `shard ${shardText}: ${shardedRules.length} of ${scope.rules.length} rules (${shardedRules.map((rule) => rule.id).join(', ') || 'none'})`,
      );
    }
    const filteredConfig = { ...config, rules: shardedRules };
    let workers: number;
    try {
      workers = resolveWorkerCount(Option.getOrUndefined(opts.workers), process.env);
    } catch (error) {
      yield* Console.error(error instanceof Error ? error.message : String(error));
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
      return;
    }
    const filePool = filePoolFactory({
      workers,
      projectRoot: root,
      configPath,
      projectRootOverride: Option.isSome(opts.projectRoot),
    });
    const thresholds = scope.thresholds;

    // Resolves the baseline once per command. `--baseline` demands the file;
    // otherwise an existing file is used automatically.
    let baseline: BaselineFile | null = null;
    if (opts.baseline && opts.noBaseline) {
      yield* Console.error('--baseline and --no-baseline are mutually exclusive.');
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
      return;
    }
    if (!opts.noBaseline) {
      const loaded = yield* loadBaseline(root).pipe(Effect.either);
      if (loaded._tag === 'Left') {
        yield* Console.error(loaded.left.message);
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
        return;
      }
      baseline = loaded.right;
      if (baseline === null && opts.baseline) {
        yield* Console.error(
          `No baseline file at ${baselinePathFor(root)}. A maintainer creates it with \`gesetz baseline\`.`,
        );
        yield* Effect.sync(() => {
          process.exitCode = 1;
        });
        return;
      }
    }

    if (opts.full) {
      yield* Console.error('(--full) cache bypassed — running without persistence.');
    }
    const format = detectFormat(Option.getOrUndefined(opts.format) as OutputFormat | undefined);
    const thresholdMap: Record<string, number> = {};
    for (const t of thresholds) thresholdMap[t.category] = t.minScore;

    // Several agents in one worktree each running the full check is several
    // scans and several runs of every external tool for the same tree. One run
    // answers for all of them when their tree states match.
    const storage = yield* Effect.promise(() =>
      resolveStorage(root, opts.full, filteredConfig.storage),
    );
    yield* Console.error(
      `cache: ${storage.kind === 'sqlite' ? storage.path : 'off'} (runtime: ${RUNTIME})`,
    );

    const { jobs, standalone, waitTimeoutMs } = resolveCoordinationKnobs({
      flags: {
        standalone: opts.standalone,
        full: opts.full,
        jobs: opts.jobs,
        waitTimeoutSeconds: Option.getOrUndefined(opts.waitTimeout),
      },
      env: process.env,
    });
    const baselineBytes =
      baseline === null ? null : nodeFs.readFileSync(baselinePathFor(root), 'utf8');
    const requestKeys = requestKeyFor({
      root,
      configPath,
      rules: filteredConfig.rules,
      thresholds,
      fileFilter: fileRequest,
      changedSince,
      baselineBytes,
      storage,
    });

    let lastScan: { added: number; changed: number } | null = null;

    // Ask a daemon when this project opted in and one is running. Every failure —
    // no socket, no answer, an error — falls through to the direct path below, which
    // produces the same answer for more work. `askDaemonForCheck` always returns a
    // line to print, because a silent fallback hides a daemon that is not earning
    // its keep.
    let daemonResult: RunResult | null = null;
    if (
      resolveDaemonMode({
        configDaemon: config.daemon,
        flagDaemon: opts.daemon,
        // A daemon answers whole requests; a shard is not one.
        flagNoDaemon: opts.noDaemon || shardText !== undefined,
        flagStandalone: standalone,
      }) === 'on'
    ) {
      const asked = yield* Effect.promise(() =>
        askDaemonForCheck({
          socketPath: socketPathFor(root),
          spec: {
            instanceKey: requestKeys.instanceKey,
            scope: { files: fileRequest, since: changedSince ?? null },
            rules: ruleFilter,
            categories:
              Option.getOrUndefined(opts.category)
                ?.split(',')
                .map((entry) => entry.trim())
                .filter((entry) => entry !== '') ?? null,
            baseline: baseline === null ? 'ignore' : 'apply',
          },
          waitMs: DAEMON_WAIT_MS,
        }),
      );
      daemonResult = asked.result;
      yield* Console.error(asked.notice);
    }

    /**
     * A daemon answer, wearing the shape the rest of this command already handles.
     * `standalone` is the honest label: nothing coordinated, nothing waited, nothing
     * reused here — the work happened somewhere else.
     */
    const daemonOutcome = (result: RunResult): CoordinationOutcome<RunResult> => ({
      result,
      mode: 'standalone',
      waitedMs: 0,
      runMs: 0,
      runAgeMs: 0,
      listeners: 0,
      recheckedFiles: 0,
      events: [],
    });

    const requestedRunId = Option.getOrUndefined(opts.runId);
    if (requestedRunId !== undefined && !isValidRunId(requestedRunId)) {
      yield* Console.error(`--run-id must be letters, digits, - and _ (got '${requestedRunId}').`);
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
      return;
    }
    let runsStarted = 0;

    const runAndRender: Effect.Effect<CoordinationOutcome<RunResult>> = Effect.gen(function* () {
      // Every run is recorded: its events as it goes, its result when it ends. A
      // `--watch` re-run is a run of its own.
      const recorder = startRecording({
        root,
        runId: runsStarted === 0 && requestedRunId !== undefined ? requestedRunId : newRunId(),
        startedBy: Option.getOrElse(opts.startedBy, () => 'direct'),
        request: {
          files: fileRequest,
          rules: ruleFilter,
          since: changedSince ?? null,
          shard: shardText ?? null,
        },
        codeFingerprint: config.codeFingerprint ?? '',
        rules: filteredConfig.rules,
        events: Option.getOrUndefined(opts.events),
      });
      runsStarted += 1;
      // A daemon answer replaces the *work*, not the reporting. Both paths end in
      // the same `outcome`, which is why the rendering below is written once — and
      // why this is a substitution rather than an early return, which would have
      // silently skipped the output entirely.
      const outcome = yield* daemonResult !== null
        ? Effect.succeed(daemonOutcome(daemonResult))
        : Effect.promise(() =>
            coordinateRun({
              root,
              requestKey: requestKeys.instanceKey,
              scopeKey: requestKeys.scopeKey,
              fullScopeKey: requestKeys.fullScopeKey,
              jobs,
              standalone,
              ...(waitTimeoutMs === undefined ? {} : { waitTimeoutMs }),
              recheckedFiles: () => (lastScan === null ? 0 : lastScan.added + lastScan.changed),
              run: () =>
                Effect.runPromise(
                  runAll(
                    { ...filteredConfig, thresholds, storage },
                    {
                      baseline,
                      fileFilter: fileRequest,
                      throwOnRuleError: opts.throwOnError,
                      filePool,
                      onEvent: recorder.emit,
                      onScan: (scan) => {
                        lastScan = scan;
                        process.stderr.write(
                          `scan: ${scan.filesSeen} files — +${scan.added} ~${scan.changed} -${scan.removed} =${scan.reused} reused (${scan.durationMs}ms)\n`,
                        );
                      },
                    },
                  ),
                ),
            }),
          );

      yield* reportOutcome({
        outcome,
        recorder,
        root,
        fileRequest,
        changedSince,
        thresholds,
        thresholdMap,
        format,
        printed: opts.all ? undefined : Option.getOrElse(opts.max, () => DEFAULT_PRINTED_FINDINGS),
      });

      return outcome;
    });

    const first = yield* runAndRender;
    if (!first.result.passing) {
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
    }

    if (opts.watch) {
      yield* Console.error('watching for changes… (Ctrl+C to stop)');
      yield* watchAndRerun(root, runAndRender);
    }
  }),
).pipe(Command.withDescription('Run all quality rules and show category scores'));
