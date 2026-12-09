/**
 * Reporting one run of `gesetz check`: how it was produced (coordination), the
 * status banner on stderr, and the result on stdout in the asked format.
 */
import { Console, Effect } from 'effect';
import {
  narrowRunResult,
  resolveChangedFiles,
  type CategoryThreshold,
  type CoordinationOutcome,
  type RunResult,
} from '@gesetz/core';
import { describeCoordination } from './check-coordination';
import {
  formatCategoryTable,
  formatCi,
  formatExemptionNotices,
  formatStatusBanner,
  formatViolations,
  type OutputFormat,
} from './format';
import { formatResult } from './result-format';
import type { Recorder } from './run-record';

export interface ReportInput {
  readonly outcome: CoordinationOutcome<RunResult>;
  readonly recorder: Recorder;
  readonly root: string;
  readonly fileRequest: readonly string[] | null;
  readonly changedSince: string | undefined;
  readonly thresholds: CategoryThreshold[];
  readonly thresholdMap: Record<string, number>;
  readonly format: OutputFormat;
  /** Findings `--format=json` prints; undefined prints all of them. */
  readonly printed: number | undefined;
}

export const reportOutcome = (input: ReportInput): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { outcome, recorder, root, fileRequest, changedSince, thresholds, thresholdMap, format } =
      input;
    // A record from a whole-tree run examined everything, so it can answer this
    // scoped request — narrowed to what was asked. A record from another narrow
    // scope is never reused: it looked at other files.
    const result =
      outcome.reusedScope === 'full'
        ? narrowRunResult(outcome.result, {
            fileFilter: fileRequest,
            changedPaths:
              changedSince === undefined ? null : resolveChangedFiles(changedSince, root),
            thresholds,
          })
        : outcome.result;
    const waited = outcome.events.find((event) => event.type === 'waited');
    yield* Console.error(
      describeCoordination({
        mode: outcome.mode,
        waitedMs: outcome.waitedMs,
        runMs: outcome.runMs,
        ...(outcome.reusedScope === undefined ? {} : { reusedScope: outcome.reusedScope }),
        runAgeMs: outcome.runAgeMs,
        listeners: outcome.listeners,
        recheckedFiles: outcome.recheckedFiles,
        ...(waited !== undefined && waited.type === 'waited'
          ? { runningPid: waited.runningPid }
          : {}),
      }),
    );

    // Status banner to stderr — stdout stays a clean data contract.
    for (const notice of formatExemptionNotices(result)) {
      yield* Console.error(notice);
    }
    yield* Console.error(formatStatusBanner(result).trimEnd());

    const report = recorder.finish(result, thresholdMap);
    if (format === 'json') {
      yield* Console.log(formatResult(report, input.printed));
    } else if (format === 'ci') {
      yield* Console.log(formatCi(result).trimEnd());
    } else {
      yield* Console.log(formatCategoryTable(result).trimEnd());
      if (result.totalViolations > 0) {
        yield* Console.log(formatViolations(result.byRule).trimEnd());
      }
    }
  });
