/**
 * The deterministic rules of a run: project rules (tools, architecture, cycles)
 * and file-system rules (`requireTest` and friends).
 *
 * One cache entry per rule, keyed by the content hashes of the files it covers,
 * so an add, delete or rename recomputes it and an edit does not. The runner
 * starts them all at once, as soon as the per-file scan knows the hashes: each is
 * a tool in its own process or a pass of its own.
 */
import { hashValue } from '../cache';
import type { CacheEntry, CacheStore, FileRef } from '../cache';
import type { CheckServices, Rule, Violation } from './rule';
import type { ResolvedConfig } from './config';
import { ruleFingerprint } from './fingerprint';
import { isMatch } from './matcher';
import { executeFileSystemRule, executeProjectRule, matchesPerFile } from './rule-execution';
import type { StepTracker } from './run-steps';

/** Synthetic cache key for whole-project rule results. */
const PROJECT_KEY = '__project__';

/** What one run's project pass works with, and where it writes its answers. */
export interface ProjectPass {
  readonly config: ResolvedConfig;
  readonly store: CacheStore;
  readonly candidates: readonly FileRef[];
  readonly allPaths: readonly string[];
  readonly requestedPaths: readonly string[] | null;
  readonly requestedSet: ReadonlySet<string> | null;
  readonly services: CheckServices;
  readonly fileFilter: readonly string[] | null;
  readonly throwOnRuleError: boolean;
  readonly violationsByRule: Map<string, Violation[]>;
  readonly failedRules: string[];
  /** Rules already reported as uncacheable, so the notice prints once. */
  readonly warnedUncacheable: Set<string>;
  readonly tracker: StepTracker;
}

/** Runs every rule of the pass at once. */
export async function runProjectPass(
  pass: ProjectPass,
  rules: readonly Rule[],
  hashes: ReadonlyMap<string, string>,
  changedPaths: readonly string[],
): Promise<void> {
  await Promise.all(rules.map((rule) => runProjectRule(pass, rule, hashes, changedPaths)));
}

/** One project or file-system rule: answered from the cache, or run and stored. */
export async function runProjectRule(
  pass: ProjectPass,
  rule: Rule,
  hashes: ReadonlyMap<string, string>,
  changedPaths: readonly string[],
): Promise<void> {
  const {
    config,
    store,
    candidates,
    allPaths,
    requestedPaths,
    requestedSet,
    services,
    fileFilter,
    throwOnRuleError,
    violationsByRule,
    failedRules,
    warnedUncacheable,
    tracker,
  } = pass;
  const perFile = rule.perFile;
  const patterns = perFile?.patterns ?? rule.project?.patterns ?? null;
  const inPatterns =
    perFile !== undefined
      ? candidates.filter((file) => matchesPerFile(file.path, perFile))
      : patterns === null
        ? candidates
        : candidates.filter((file) => isMatch(file.path, patterns, { dot: true }));
  // A scoped run looks at the requested files only; an unscoped run looks at
  // everything the rule covers. Either way the set is deterministic given the
  // request, which is what makes it safe to use as a cache key.
  const relevant =
    requestedSet === null ? inPatterns : inPatterns.filter((file) => requestedSet.has(file.path));
  // A file-system rule's answer depends on which files exist, not only on the
  // contents of the ones it covers: `requireTest` asks whether a test file is
  // *there*, and that file is usually outside the rule's own patterns (they
  // exclude tests). So the path set is part of its key — paths only, so an
  // edit does not recompute it and an add or a delete does.
  //
  // ponytail: a file-system rule that reads the *contents* of files outside its
  // patterns can serve a stale answer, because those contents are not in the
  // key. Core's three (`requireTest`, `requireSibling`, `requireChildren`) only
  // ask existence. A custom rule that reads further should widen its patterns
  // or set an explicit `Rule.fingerprint`.
  //
  // A rule that declares patterns but covers no file in a project that has
  // files cannot be cached. Its key would be a constant, so whatever it found
  // once would be served for ever — including after the violation was fixed.
  // That is not hypothetical: an adapter configured with a `cwd`-relative
  // pattern (`cwd: 'web'`, `pattern: 'src/'`) matches nothing at the project
  // root, and it silently kept a stale result until `--full` re-ran it.
  //
  // It is re-run every scan instead, and named, so the pattern gets fixed. A
  // scoped run whose request the rule does not cover never gets here: the rule
  // was dropped by `rulesForRequest`.
  const uncacheable = patterns !== null && patterns.length > 0 && relevant.length === 0;
  if (uncacheable && !warnedUncacheable.has(rule.id)) {
    warnedUncacheable.add(rule.id);
    process.stderr.write(
      `rule '${rule.id}' declares patterns that match no file in this project (${patterns.join(', ')}), so its result cannot be cached and is re-checked every run. Patterns are relative to the project root, not to the tool's cwd.\n`,
    );
  }

  const projectHash = hashValue([
    ['covered', relevant.map((file) => [file.path, hashes.get(file.path) ?? ''])],
    ...(perFile === undefined ? [] : [['paths', allPaths] as const]),
  ]);
  const fingerprint = hashValue([ruleFingerprint(rule), config.codeFingerprint ?? null]);
  const cached: CacheEntry<Violation[]> | undefined = await store.get<Violation[]>(
    rule.id,
    PROJECT_KEY,
  );

  // A `--files` request is part of the key: a run that looked at three files
  // must never be served for a run that was supposed to look at the project.
  const cacheHash = hashValue([
    ['project', projectHash],
    ['request', requestedPaths === null ? null : [...requestedPaths].sort()],
  ]);

  tracker.started(rule);
  if (
    !uncacheable &&
    cached !== undefined &&
    cached.hash === cacheHash &&
    cached.meta?.['fingerprint'] === fingerprint
  ) {
    violationsByRule.set(rule.id, cached.value);
    tracker.ended(rule, {
      outcome: 'cached',
      violations: cached.value,
      files: relevant.length,
      error: null,
      timed: true,
    });
    return;
  }

  const execution =
    perFile !== undefined
      ? await executeFileSystemRule(rule, relevant, services)
      : await executeProjectRule(
          rule,
          {
            rootDir: config.projectRoot,
            changedFiles: changedPaths,
            requestedPaths,
            progress: (progress) => tracker.progress(rule, progress),
            findings: (found) => tracker.findings(rule, found),
          },
          services,
          fileFilter,
          throwOnRuleError,
        );

  if (execution.failed) {
    failedRules.push(rule.id);
    // Never cache a failed run: the tool may be transiently broken and the
    // next invocation must retry rather than serve a stale error.
    await store.delete(rule.id, PROJECT_KEY);
  } else if (!uncacheable) {
    await store.put(rule.id, PROJECT_KEY, {
      hash: cacheHash,
      value: execution.violations,
      meta: { fingerprint },
    });
  }
  violationsByRule.set(rule.id, execution.violations);
  tracker.ended(rule, {
    outcome: execution.failed ? 'error' : 'ran',
    violations: execution.violations,
    files: relevant.length,
    error: execution.failed ? (execution.violations[0]?.message ?? 'the rule could not run') : null,
    timed: true,
  });
}
