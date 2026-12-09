/**
 * Recording a `gesetz check`: its events as it goes (`--events`, and the run
 * store's live file) and its result when it ends (`gesetz.result/2`, kept in the
 * run store for good).
 *
 * Recording never fails a check: a store that cannot be written is reported on
 * stderr once and the check goes on.
 */
import * as childProcess from 'node:child_process';
import * as nodeFs from 'node:fs';
import {
  beginRun,
  buildRunResultV2,
  compactIfDue,
  lineTextsOf,
  recordRun,
  runStoreDir,
  runsBaseDir,
  stepKindOf,
  sweepAbandoned,
  type EngineEvent,
  type GesetzEvent,
  type LiveRun,
  type Rule,
  type RunInfo,
  type RunRequest,
  type RunResult,
  type RunResultV2,
  type StepHead,
} from '@gesetz/core';
import { gesetzVersion } from './version';

const GIT_TIMEOUT_MS = 10_000;

/** The worktree's HEAD and whether tracked files differ from it; nulls outside git. */
export function gitState(root: string): RunInfo['git'] {
  const git = (args: string[]): string | null => {
    try {
      return childProcess
        .execFileSync('git', args, {
          cwd: root,
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: GIT_TIMEOUT_MS,
        })
        .trim();
    } catch {
      return null;
    }
  };
  const head = git(['rev-parse', 'HEAD']);
  if (head === null) return { head: null, dirty: false };
  const status = git(['status', '--porcelain', '--untracked-files=no']);
  return { head, dirty: status !== null && status !== '' };
}

/** The steps a run is about to take, from its rules. */
export function stepHeadsOf(rules: readonly Rule[]): StepHead[] {
  return rules.map((rule) => ({
    id: rule.id,
    label: rule.description,
    category: rule.category ?? null,
    kind: stepKindOf(rule),
    tool: rule.tool ?? null,
  }));
}

export interface RecorderInput {
  readonly root: string;
  readonly runId: string;
  readonly startedBy: string;
  readonly request: RunRequest;
  readonly codeFingerprint: string;
  readonly rules: readonly Rule[];
  /** `--events`: a file path, `-` for stdout, or undefined for none. */
  readonly events: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Where a recording problem is reported. Default: stderr. */
  readonly warn?: ((message: string) => void) | undefined;
}

export interface Recorder {
  readonly runId: string;
  /** The store directory of this project, or null when recording is off. */
  readonly storeDir: string | null;
  emit(event: EngineEvent): void;
  /** Builds the result, writes `run.ended`, and stores the run. */
  finish(result: RunResult, thresholds: Readonly<Record<string, number>>): RunResultV2;
}

export function startRecording(input: RecorderInput): Recorder {
  const warn = input.warn ?? ((message: string): void => void process.stderr.write(`${message}\n`));
  const startedAt = new Date().toISOString();
  const run: Omit<RunInfo, 'endedAt'> = {
    id: input.runId,
    root: input.root,
    startedAt,
    git: gitState(input.root),
    request: input.request,
    gesetz: gesetzVersion(),
    codeFingerprint: input.codeFingerprint,
    startedBy: input.startedBy,
  };
  const steps = stepHeadsOf(input.rules);

  let warned = false;
  const failed = (what: string, error: unknown): void => {
    if (warned) return;
    warned = true;
    warn(
      `runs: could not ${what} (${error instanceof Error ? error.message : String(error)}); the check goes on without its record.`,
    );
  };

  const base = runsBaseDir(input.env ?? process.env);
  const storeDir = base === null ? null : runStoreDir(base, input.root);
  let live: LiveRun | null = null;
  if (storeDir !== null) {
    try {
      sweepAbandoned(storeDir);
      compactIfDue(storeDir);
      live = beginRun(storeDir, run, steps);
    } catch (error) {
      failed('start the run record', error);
    }
  }

  const toEvents = input.events;
  const writeEvent = (event: GesetzEvent): void => {
    live?.append(event);
    if (toEvents === undefined) return;
    const line = `${JSON.stringify(event)}\n`;
    try {
      if (toEvents === '-') process.stdout.write(line);
      else nodeFs.appendFileSync(toEvents, line);
    } catch (error) {
      failed(`write the events to ${toEvents}`, error);
    }
  };
  if (toEvents !== undefined && toEvents !== '-') {
    try {
      nodeFs.writeFileSync(toEvents, '');
    } catch (error) {
      failed(`write the events to ${toEvents}`, error);
    }
  }
  if (toEvents !== undefined) {
    // The store's live file got its own `run.started` from `beginRun`.
    const started: GesetzEvent = {
      type: 'run.started',
      format: 'gesetz.event/1',
      pid: process.pid,
      run,
      steps,
    };
    const line = `${JSON.stringify(started)}\n`;
    try {
      if (toEvents === '-') process.stdout.write(line);
      else nodeFs.appendFileSync(toEvents, line);
    } catch (error) {
      failed(`write the events to ${toEvents}`, error);
    }
  }

  return {
    runId: input.runId,
    storeDir,
    emit: writeEvent,
    finish(result, thresholds) {
      const v2 = buildRunResultV2(
        result,
        { ...run, endedAt: new Date().toISOString() },
        { thresholds },
      );
      writeEvent({ type: 'run.ended', status: v2.status, totals: v2.totals });
      if (storeDir !== null && live !== null) {
        try {
          recordRun(storeDir, v2, lineTextsOf(result));
        } catch (error) {
          failed('store the run', error);
        }
      }
      return v2;
    },
  };
}
