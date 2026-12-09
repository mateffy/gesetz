/**
 * `gesetz.result/2` from an engine result.
 *
 * The engine reports what it did per rule (`RunResult.steps`) and what counts
 * per rule after exemptions and the baseline (`RunResult.byRule`); this joins
 * them into the one document a machine reads.
 */
import { violationHash } from '../engine/baseline';
import type { Violation } from '../engine/rule';
import type { RunResult, StepRecord } from '../engine/result';
import {
  RESULT_FORMAT,
  type CategoryResult,
  type Finding,
  type FindingSeverity,
  type RunInfo,
  type RunResultV2,
  type RunStatus,
  type RunTotals,
  type Step,
  type StepCounts,
} from './format';

/** The default a category is held to when the config names no threshold. */
const DEFAULT_THRESHOLD = 7;

function severityOf(violation: Violation): FindingSeverity {
  return violation.severity === 'warn' ? 'warn' : violation.severity === 'info' ? 'info' : 'error';
}

/** A violation as a finding of step `step`. */
export function findingOf(step: string, violation: Violation): Finding {
  return {
    id: violationHash(step, violation.path, violation.message, 'normalized', violation.lineText),
    step,
    severity: severityOf(violation),
    path: violation.path,
    line: violation.line ?? null,
    column: violation.column ?? null,
    endLine: violation.endLine ?? null,
    endColumn: violation.endColumn ?? null,
    message: violation.message,
    code: violation.code ?? null,
    fix: violation.fix ?? null,
    source: violation.source,
  };
}

export function countsOf(findings: readonly { readonly severity: FindingSeverity }[]): StepCounts {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const finding of findings) {
    if (finding.severity === 'error') errors += 1;
    else if (finding.severity === 'warn') warnings += 1;
    else infos += 1;
  }
  return { errors, warnings, infos };
}

/**
 * A step's status from how it ran and what it found: a rule that could not run
 * is `error`; one with an error-level finding `failed`; otherwise `cached` when
 * its answer came from the cache, `skipped` when it had nothing to look at, and
 * `passed`. Warnings do not fail a step; they are counted.
 */
export function stepStatus(record: StepRecord, counts: StepCounts): Step['status'] {
  if (record.outcome === 'error') return 'error';
  if (record.outcome === 'skipped') return 'skipped';
  if (counts.errors > 0) return 'failed';
  return record.outcome === 'cached' ? 'cached' : 'passed';
}

export interface ResultOptions {
  /** Category → minimum score, as the run applied them. */
  readonly thresholds?: Readonly<Record<string, number>> | undefined;
}

/** Builds `gesetz.result/2` for a finished run. */
export function buildRunResultV2(
  result: RunResult,
  run: RunInfo,
  options: ResultOptions = {},
): RunResultV2 {
  const byRule = new Map(result.byRule.map((rule) => [rule.ruleId, rule]));
  const records: readonly StepRecord[] =
    result.steps ??
    result.byRule.map((rule) => ({
      id: rule.ruleId,
      label: rule.description,
      category: rule.category ?? null,
      kind: 'project' as const,
      tool: null,
      outcome: (result.failedRules ?? []).includes(rule.ruleId)
        ? ('error' as const)
        : ('ran' as const),
      durationMs: null,
      files: 0,
      error: null,
    }));

  const findings: Finding[] = [];
  const steps: Step[] = records.map((record) => {
    const own = (byRule.get(record.id)?.violations ?? []).map((violation) =>
      findingOf(record.id, violation),
    );
    findings.push(...own);
    const counts = countsOf(own);
    return {
      id: record.id,
      label: record.label,
      category: record.category,
      kind: record.kind,
      tool: record.tool,
      status: stepStatus(record, counts),
      durationMs: record.durationMs,
      files: record.files,
      counts,
      error: record.error,
    };
  });

  const categories: CategoryResult[] = result.byCategory.map((category) => ({
    name: category.category,
    score: category.score,
    threshold: options.thresholds?.[category.category] ?? DEFAULT_THRESHOLD,
    passed: category.passing,
    errors: category.errors,
    warnings: category.warnings,
    infos: category.infos,
  }));

  const all = countsOf(findings);
  const totals: RunTotals = {
    steps: steps.length,
    passed: steps.filter((step) => step.status === 'passed').length,
    failed: steps.filter((step) => step.status === 'failed').length,
    errored: steps.filter((step) => step.status === 'error').length,
    cached: steps.filter((step) => step.status === 'cached').length,
    errors: all.errors,
    warnings: all.warnings,
    infos: all.infos,
    files: result.filesChecked ?? 0,
  };

  const status: RunStatus =
    (result.failedRules ?? []).length > 0 || totals.errored > 0
      ? 'error'
      : result.passing
        ? 'passed'
        : 'failed';

  return { format: RESULT_FORMAT, run, status, steps, categories, findings, totals };
}

/** Each finding's offending line text, by finding id, for the run store's bodies. */
export function lineTextsOf(result: RunResult): Map<string, string | null> {
  const texts = new Map<string, string | null>();
  for (const rule of result.byRule) {
    for (const violation of rule.violations) {
      texts.set(findingOf(rule.ruleId, violation).id, violation.lineText ?? null);
    }
  }
  return texts;
}
