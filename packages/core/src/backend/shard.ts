/**
 * `--shard <k>/<n>`: one of n parts of the selected rules, so n machines (or n
 * processes) can check one project at once.
 *
 * Every rule lands in exactly one part, and the split is a pure function of the
 * rules, their order and the durations it is given: n processes handed the same
 * inputs agree on the parts without talking to each other. The durations are the
 * last recorded ones (`ruleDurations` over the run store), so the parts come out
 * about equally long; a rule with no recorded duration costs the median of the
 * known ones, and with no history at all every rule costs the same, which deals
 * the rules out in config order.
 */
import type { Rule } from '../engine/rule';

export interface ShardSpec {
  /** 1-based. */
  readonly index: number;
  readonly count: number;
}

/** Reads `k/n`, refusing anything that is not a part of a split. */
export function parseShard(text: string): ShardSpec {
  const match = /^(\d+)\/(\d+)$/.exec(text.trim());
  const index = Number(match?.[1] ?? Number.NaN);
  const count = Number(match?.[2] ?? Number.NaN);
  if (match === null || count < 1 || index < 1 || index > count) {
    throw new Error(`--shard takes <k>/<n> with 1 <= k <= n (got '${text}')`);
  }
  return { index, count };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] as number)
    : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

/**
 * The rules of part `spec.index` of `spec.count`.
 *
 * Longest first, each to the part with the least total so far (ties: the lower
 * part); rules of equal cost keep their config order. That is the classic greedy
 * split, within 4/3 of the best one, and deterministic.
 */
export function shardRules(
  rules: readonly Rule[],
  spec: ShardSpec,
  durations: ReadonlyMap<string, number>,
): Rule[] {
  const known = rules
    .map((rule) => durations.get(rule.id))
    .filter((ms): ms is number => ms !== undefined && Number.isFinite(ms) && ms >= 0);
  const fallback = median(known);
  const costed = rules.map((rule, position) => ({
    rule,
    position,
    cost: durations.get(rule.id) ?? fallback,
  }));
  costed.sort((a, b) => b.cost - a.cost || a.position - b.position);

  const totals = Array.from({ length: spec.count }, () => 0);
  const parts: { rule: Rule; position: number }[][] = Array.from({ length: spec.count }, () => []);
  for (const entry of costed) {
    let target = 0;
    for (let part = 1; part < spec.count; part += 1) {
      if ((totals[part] as number) < (totals[target] as number)) target = part;
    }
    totals[target] = (totals[target] as number) + entry.cost;
    parts[target]?.push(entry);
  }
  return (parts[spec.index - 1] ?? [])
    .sort((a, b) => a.position - b.position)
    .map((entry) => entry.rule);
}
