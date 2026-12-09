/**
 * `--format=json`: the run's `gesetz.result/2`, one JSON document on stdout.
 *
 * `--max <n>` caps the findings printed; the totals still count every finding,
 * and the run store keeps them all (`gesetz runs show <id>`).
 */
import type { RunResultV2 } from '@gesetz/core';

export function capFindings(result: RunResultV2, max: number | undefined): RunResultV2 {
  if (max === undefined || max < 0 || result.findings.length <= max) return result;
  return { ...result, findings: result.findings.slice(0, max) };
}

export function formatResult(result: RunResultV2, max?: number | undefined): string {
  return JSON.stringify(capFindings(result, max));
}
