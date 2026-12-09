/**
 * The offending line's text, attached to every violation of a run that has a line.
 *
 * Baseline identity includes the offending line's text, so an entry covers one
 * occurrence rather than a count of them. The lines are read here, once per run
 * and only for files that actually have violations: cached and freshly computed
 * results then agree, and a file no rule found anything in is never read at all.
 * An unreadable file keeps the position-free identity, so a failed read degrades
 * the match instead of inventing one.
 */
import * as nodeFs from 'node:fs';
import { attachLineTexts } from './baseline';
import type { Violation } from './rule';

export function attachRunLineTexts(
  violationsByRule: Map<string, Violation[]>,
  projectRoot: string,
): void {
  const needLines = new Set<string>();
  for (const violations of violationsByRule.values()) {
    for (const violation of violations) {
      if (violation.line !== undefined && violation.lineText === undefined) {
        needLines.add(violation.path);
      }
    }
  }
  const lineSource = new Map<string, string>();
  for (const path of needLines) {
    try {
      lineSource.set(path, nodeFs.readFileSync(`${projectRoot}/${path}`, 'utf-8'));
    } catch {
      continue;
    }
  }
  for (const [ruleId, violations] of violationsByRule) {
    violationsByRule.set(
      ruleId,
      attachLineTexts(violations, (path) => lineSource.get(path) ?? null),
    );
  }
}
