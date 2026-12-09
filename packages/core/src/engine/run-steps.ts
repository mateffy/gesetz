/**
 * What each rule of a run did, as it happens: the steps of `gesetz.result/2` and
 * the step events of `gesetz.event/1`.
 *
 * Kept out of `runner.ts` so the runner stays about what to run and cache; this
 * is about reporting it.
 */
import type { EngineEvent } from '../runs/format';
import { countsOf, findingOf } from '../runs/result';
import type { StepRecord } from './result';
import type { Rule, StepProgress, Violation } from './rule';

/** At most one `scan.progress` per this many milliseconds, besides the first and the last. */
const SCAN_PROGRESS_INTERVAL_MS = 100;

export type StepKindOf = StepRecord['kind'];

/** A rule's kind of step: per-file rules, tools, other project rules. */
export function stepKindOf(rule: Rule): StepKindOf {
  if (rule.perFile !== undefined) return 'per-file';
  return rule.tool !== undefined ? 'tool' : 'project';
}

interface Running {
  readonly startedAt: number;
}

export interface StepTracker {
  /** A step begins. */
  started(rule: Rule): void;
  /** A step reports progress in its own unit. */
  progress(rule: Rule, progress: StepProgress): void;
  /** A step reports findings before it ends (live only). */
  findings(rule: Rule, violations: readonly Violation[]): void;
  /** A step ends, with its own raw findings (before exemptions and the baseline). */
  ended(
    rule: Rule,
    end: {
      readonly outcome: StepRecord['outcome'];
      readonly violations: readonly Violation[];
      readonly files: number;
      readonly error: string | null;
      /** Per-file rules have no time of their own. */
      readonly timed: boolean;
    },
  ): void;
  /** The scan's progress: files computed of those to compute. */
  scan(done: number, total: number): void;
  /** Every step, in config order; a rule that never started is `skipped`. */
  records(): StepRecord[];
}

export function createStepTracker(
  allRules: readonly Rule[],
  emit: ((event: EngineEvent) => void) | undefined,
): StepTracker {
  const running = new Map<string, Running>();
  const done = new Map<string, StepRecord>();
  let lastScanAt = 0;

  const send = (event: EngineEvent): void => {
    if (emit === undefined) return;
    try {
      emit(event);
    } catch {
      // A listener that throws must not fail the run it is watching.
      return;
    }
  };

  return {
    started(rule) {
      running.set(rule.id, { startedAt: Date.now() });
      send({ type: 'step.started', step: rule.id, at: new Date().toISOString() });
    },
    progress(rule, progress) {
      send({
        type: 'step.progress',
        step: rule.id,
        done: progress.done,
        total: progress.total,
        unit: progress.unit,
        ...(progress.current === undefined ? {} : { current: progress.current }),
      });
    },
    findings(rule, violations) {
      if (violations.length === 0) return;
      send({
        type: 'step.findings',
        step: rule.id,
        findings: violations.map((violation) => findingOf(rule.id, violation)),
      });
    },
    ended(rule, end) {
      const startedAt = running.get(rule.id)?.startedAt ?? Date.now();
      running.delete(rule.id);
      const durationMs = Date.now() - startedAt;
      const findings = end.violations.map((violation) => findingOf(rule.id, violation));
      if (findings.length > 0) send({ type: 'step.findings', step: rule.id, findings });
      const counts = countsOf(findings);
      const status =
        end.outcome === 'error'
          ? 'error'
          : end.outcome === 'skipped'
            ? 'skipped'
            : counts.errors > 0
              ? 'failed'
              : end.outcome === 'cached'
                ? 'cached'
                : 'passed';
      send({ type: 'step.ended', step: rule.id, status, durationMs, counts, error: end.error });
      done.set(rule.id, {
        id: rule.id,
        label: rule.description,
        category: rule.category ?? null,
        kind: stepKindOf(rule),
        tool: rule.tool ?? null,
        outcome: end.outcome,
        durationMs: end.timed ? durationMs : null,
        files: end.files,
        error: end.error,
      });
    },
    scan(computed, total) {
      const now = Date.now();
      if (computed !== 0 && computed !== total && now - lastScanAt < SCAN_PROGRESS_INTERVAL_MS)
        return;
      lastScanAt = now;
      send({ type: 'scan.progress', done: computed, total });
    },
    records() {
      return allRules.map(
        (rule) =>
          done.get(rule.id) ?? {
            id: rule.id,
            label: rule.description,
            category: rule.category ?? null,
            kind: stepKindOf(rule),
            tool: rule.tool ?? null,
            outcome: 'skipped',
            durationMs: null,
            files: 0,
            error: null,
          },
      );
    },
  };
}
