/**
 * Running the per-file rules over one file, in this process or in a worker.
 *
 * The per-file pass is most of a cold scan, and its rules are pure functions of
 * one file's content (a rule that asks the file system runs in the project pass
 * instead). So it can be spread over worker threads: each worker loads the same
 * configuration, and the main thread hands it files. `createFileRuleRunner` is
 * the one way a file's rules are run, whichever thread runs it.
 */
import type { FileRef } from '../cache';
import { createCheckServices } from '../services/check-services';
import type { ResolvedConfig } from './config';
import { fileFromRef, runChecks } from './rule-execution';
import type { CheckServices, Violation } from './rule';

/** Runs the named rules over one file and answers their violations, by rule id. */
export type FileRuleRunner = (
  file: FileRef,
  content: string,
  ruleIds: readonly string[],
) => Promise<Readonly<Record<string, Violation[]>>>;

/** Per-file rules spread over several threads. */
export interface FileRulePool {
  /** How many files it computes at once. */
  readonly size: number;
  readonly compute: FileRuleRunner;
  /** Stops the threads. */
  close(): Promise<void>;
}

/**
 * Opens a pool for a run with `pending` files to compute, or answers null to run
 * them in this process (too few files to pay for starting threads, or none wanted).
 */
export type FileRulePoolFactory = (run: {
  /** How many files the run will compute. */
  readonly pending: number;
  /** Every project file, as the run discovered it: a worker builds its services from it. */
  readonly allPaths: readonly string[];
}) => FileRulePool | null;

/** The runner for `config`'s per-file rules, over a project of `allPaths`. */
export function createFileRuleRunner(
  config: ResolvedConfig,
  allPaths: readonly string[],
  services: CheckServices = createCheckServices({
    rootDir: config.projectRoot,
    backends: config.adapters,
    allPaths,
  }),
): FileRuleRunner {
  const byId = new Map(config.rules.map((rule) => [rule.id, rule]));
  return async (reference, content, ruleIds) => {
    const file = fileFromRef(reference, content);
    const results: Record<string, Violation[]> = {};
    for (const id of ruleIds) {
      const rule = byId.get(id);
      if (rule === undefined) {
        throw new Error(`no rule '${id}' in this configuration`);
      }
      results[id] = await runChecks(rule, file, services);
    }
    return results;
  };
}
