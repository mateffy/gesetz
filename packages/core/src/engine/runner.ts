import * as nodeFs from 'node:fs';
import { Effect } from 'effect';
import { isMatch } from './matcher';
import { hashValue, sync } from '../cache';
import type { CacheEntry, SyncResult } from '../cache';
import { createFileRuleRunner } from './file-rules';
import type { FileRulePool, FileRulePoolFactory, FileRuleRunner } from './file-rules';
import type { Violation, Rule } from './rule';
import type { ResolvedConfig } from './config';
import { createConfiguredStore } from './cache-store';
import { candidateFileRefs, listProjectFiles } from './discovery';
import { backendFingerprint, ruleFingerprint } from './fingerprint';
import { createCheckServices } from '../services/check-services';
import { expandRequest, rulesForRequest } from '../backend/request-scope';
import { aggregateRun } from './aggregate';
import {
  executeFileSystemRule,
  executeProjectRule,
  matchesPerFile,
  ruleReadsFileSystem,
} from './rule-execution';
import { attachLineTexts, type BaselineFile } from './baseline';
import type { RunResult } from './result';
import type { EngineEvent } from '../runs/format';
import { createStepTracker } from './run-steps';

// Re-exported so the public entry point keeps a single source of truth.
export { applyExemptions, applyExemptionsWithCounts } from './result';
export type { CategoryScore, RuleResult, RunResult } from './result';


export interface RunAllOptions {
  /**
   * When set (CLI `--files`), the run is scoped to the files matching these
   * micromatch globs: rules that cannot match any of them are not run at all,
   * files outside the request keep their cached results, and violations for them
   * are suppressed. This reduces work, not just output.
   */
  readonly fileFilter?: readonly string[] | null | undefined;
  /**
   * Violation baseline to check against. When set, violations already in the
   * baseline are counted but not reported, and entries with no violation left
   * are reported as stale. `null`/absent means no baseline.
   */
  readonly baseline?: BaselineFile | null | undefined;
  /** Called with the scan statistics after the run (for CLI reporting). */
  readonly onScan?: ((result: ScanStats) => void) | undefined;
  /**
   * When true, a project-level rule (a tool adapter, architecture rule, or
   * cycle check) that throws fails the whole run instead of being reported as a
   * critical violation. Default: false.
   */
  readonly throwOnRuleError?: boolean | undefined;
  /**
   * Spreads the per-file rules over worker threads when a run has enough files to
   * compute (see `FileRulePoolFactory`). Absent: everything runs in this process.
   */
  readonly filePool?: FileRulePoolFactory | undefined;
  /**
   * Called as the run goes: each step's start, progress, findings and end, and
   * the scan's progress (`gesetz.event/1`, without the run's own start and end,
   * which the caller knows). A listener that throws is ignored.
   */
  readonly onEvent?: ((event: EngineEvent) => void) | undefined;
}

/** Scan statistics for one run. */
export interface ScanStats {
  readonly filesSeen: number;
  readonly added: number;
  readonly changed: number;
  readonly removed: number;
  readonly reused: number;
  readonly durationMs: number;
}

/** Bumped when the rules-scope key's meaning changes, invalidating old entries. */
const CACHE_KEY_VERSION = 4;
/** Cache scope holding one entry per file: `{ [ruleId]: Violation[] }`. */
const RULES_SCOPE = 'rules';
/** Characters of a rule's hashed fingerprint stored beside each of its per-file results. */
const RULE_FINGERPRINT_LENGTH = 16;
/** Synthetic cache key for whole-project rule results. */
const PROJECT_KEY = '__project__';

/** One rule's result for one file, with the (shortened) fingerprint of the rule that produced it. */
interface RuleEntry {
  readonly f: string;
  readonly v: Violation[];
}

/** Per-file results, keyed by rule id. */
type FileRuleResults = Readonly<Record<string, RuleEntry>>;

/**
 * Resolves the git-changed file set for `changedSince`.
 * Returns `null` when not filtering (all files included).
 */
/**
 * Runs all rules in the config and returns a RunResult.
 *
 * Execution is file-major: each file is read once, parsed at most once, and all
 * applicable per-file rules run against that single parse. Results are stored
 * in a content-hash cache (one entry per file, keyed by every per-file rule's
 * fingerprint) so unchanged files are never re-checked. Project-level rules get
 * one cache entry each, keyed by the content hashes of the files they cover.
 *
 * Exemptions, `--files`, and `--since` are aggregation-time filters — they never
 * invalidate the cache.
 */
export const runAll = (
  config: ResolvedConfig,
  options: RunAllOptions = {},
): Effect.Effect<RunResult, never, never> =>
  Effect.promise(async () => {
    const startedAt = Date.now();
    const store = await createConfiguredStore(config.storage, config.projectRoot);
    const fileFilter = options.fileFilter ?? null;
    const fileFilterActive = fileFilter !== null && fileFilter.length > 0;

    try {
      const allPaths = await listProjectFiles(config.projectRoot);
      const candidates = candidateFileRefs(allPaths, config);

      const services = createCheckServices({
        rootDir: config.projectRoot,
        backends: config.adapters,
        allPaths,
      });

      const requestedPaths = fileFilterActive ? expandRequest(allPaths, fileFilter) : null;
      const activeRules =
        requestedPaths === null ? config.rules : rulesForRequest(config.rules, requestedPaths);

      const perFileRules = activeRules.filter((rule) => rule.perFile !== undefined);
      // A rule whose checks ask the file system cannot be cached against file
      // content: adding the file they are looking for changes the answer without
      // touching the source. They run in the project pass, which is keyed by the
      // set of files the rule covers, so an add or a delete recomputes them and an
      // edit does not — and they parse nothing, so recomputing is cheap.
      const fileSystemRules = perFileRules.filter((rule) => ruleReadsFileSystem(rule));
      const contentRules = perFileRules.filter((rule) => !ruleReadsFileSystem(rule));
      const projectRules = activeRules.filter((rule) => rule.perFile === undefined);
      const rulePasses = [...projectRules, ...fileSystemRules];

      const violationsByRule = new Map<string, Violation[]>();
      const failedRules: string[] = [];
      /** Rules already reported as uncacheable, so the notice prints once. */
      const warnedUncacheable = new Set<string>();
      const requestedSet = requestedPaths === null ? null : new Set(requestedPaths);
      let scanStats: SyncResult<FileRuleResults> | null = null;
      const tracker = createStepTracker(config.rules, options.onEvent);
      /** Per-file rules that computed at least one file this run (the others were all cached). */
      const computedRules = new Set<string>();

      // ── Per-file rules ───────────────────────────────────────────────────
      // One cache scope, one entry per file, holding each rule's result beside the
      // fingerprint of the rule that produced it: `{ [ruleId]: { f, v } }`.
      //
      // The scope's fingerprint covers what every result depends on: the syntax
      // backends and the configuration's own code (`codeFingerprint`). Which rules
      // ran is NOT in it. It used to be, so a run of fewer rules (`--rule`, a
      // category, `--files`) carried a different fingerprint and threw away every
      // stored result, and the next whole run started cold. Now an entry answers a
      // run when every rule that run wants for that file is in it with a matching
      // fingerprint; otherwise only the missing rules are computed and added.
      //
      // The project's path set is deliberately NOT here either: a check asking
      // `fs.exists` runs in the project pass instead (see `fileSystemRules`), which is
      // keyed by the covered path set.
      const scopeFingerprint = hashValue({
        v: CACHE_KEY_VERSION,
        backends: backendFingerprint(config.adapters),
        code: config.codeFingerprint ?? null,
      });
      // Hashed before shortening: a rule's own `fingerprint` can be any string, and two
      // that share a prefix must not share an entry.
      const ruleFingerprints = new Map(
        contentRules.map((rule) => [rule.id, hashValue(ruleFingerprint(rule)).slice(0, RULE_FINGERPRINT_LENGTH)]),
      );
      const rulesFor = (path: string): Rule[] =>
        contentRules.filter(
          (rule) => rule.perFile !== undefined && matchesPerFile(path, rule.perFile),
        );
      const missingRules = (path: string, value: FileRuleResults | undefined): Rule[] =>
        rulesFor(path).filter((rule) => value?.[rule.id]?.f !== ruleFingerprints.get(rule.id));

      const inProcess = createFileRuleRunner(config, allPaths, services);
      let pool: FileRulePool | null = null;
      let projectPass: Promise<void> = Promise.resolve();

      for (const rule of contentRules) tracker.started(rule);
      try {
        const synced = await sync<FileRuleResults>({
          scope: RULES_SCOPE,
          store,
          // A scoped run looks at the requested files only, and leaves every other
          // file's entry where it is: still valid, and needed by the next whole run.
          files:
            requestedSet === null
              ? candidates
              : candidates.filter((file) => requestedSet.has(file.path)),
          prune: requestedSet === null,
          fingerprint: scopeFingerprint,
          accept: (value, file) => missingRules(file.path, value).length === 0,
          onHashes: (state) => {
            // The project rules' cache keys need only the hashes, so they start
            // now and run beside the per-file pass: a linter's minute is spent while
            // the files are being read, not after.
            projectPass = runProjectPass(state.hashes, [...state.added, ...state.changed]);
            pool = state.pending > 0 ? (options.filePool?.({ pending: state.pending, allPaths }) ?? null) : null;
            tracker.scan(0, state.pending);
          },
          onProgress: (progress) => tracker.scan(progress.done, progress.total),
          concurrency: () => (pool === null ? 1 : pool.size * 2),
          compute: async (reference, source, previous) => {
            const wanted = missingRules(reference.path, previous);
            const results: Record<string, RuleEntry> = { ...previous };
            if (wanted.length === 0) return results;
            const ids = wanted.map((rule) => rule.id);
            for (const id of ids) computedRules.add(id);
            const active: FileRuleRunner = pool === null ? inProcess : pool.compute;
            const computed = await active(reference, source.content, ids);
            for (const id of ids) {
              results[id] = { f: ruleFingerprints.get(id) ?? '', v: computed[id] ?? [] };
            }
            return results;
          },
        });
        await projectPass;

        for (const rule of perFileRules) {
          if (!violationsByRule.has(rule.id)) violationsByRule.set(rule.id, []);
        }
        for (const [path, fileResults] of synced.values) {
          for (const rule of rulesFor(path)) {
            const entry = fileResults[rule.id];
            if (entry === undefined || entry.f !== ruleFingerprints.get(rule.id)) continue;
            violationsByRule.get(rule.id)?.push(...entry.v);
          }
        }
        scanStats = synced;
        const filesOf = new Map<string, number>();
        for (const path of synced.values.keys()) {
          for (const rule of rulesFor(path)) filesOf.set(rule.id, (filesOf.get(rule.id) ?? 0) + 1);
        }
        for (const rule of contentRules) {
          tracker.ended(rule, {
            outcome: computedRules.has(rule.id) ? 'ran' : 'cached',
            violations: violationsByRule.get(rule.id) ?? [],
            files: filesOf.get(rule.id) ?? 0,
            error: null,
            timed: false,
          });
        }
      } finally {
        // `pool` is assigned inside a callback, which flow analysis cannot see.
        const opened = pool as FileRulePool | null;
        if (opened !== null) await opened.close();
      }

      /**
       * The deterministic rules: project rules and file-system rules.
       *
       * One cache entry per rule, keyed by the content hashes of the files it
       * covers, so an add, delete or rename recomputes it and an edit does not.
       * They run at once: each is a tool in its own process or a pass of its own.
       */
      async function runProjectPass(
        hashes: ReadonlyMap<string, string>,
        changedPaths: readonly string[],
      ): Promise<void> {
        await Promise.all(rulePasses.map((rule) => runProjectRule(rule, hashes, changedPaths)));
      }

      async function runProjectRule(
        rule: Rule,
        hashes: ReadonlyMap<string, string>,
        changedPaths: readonly string[],
      ): Promise<void> {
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
                options.throwOnRuleError === true,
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

      // ── Aggregation ──────────────────────────────────────────────────────
      // Baseline identity includes the offending line's text, so an entry covers one
      // occurrence rather than a count of them. The lines are read here, once per
      // run and only for files that actually have violations: cached and freshly
      // computed results then agree, and a file no rule found anything in is never
      // read at all. An unreadable file keeps the position-free identity, so a
      // failed read degrades the match instead of inventing one.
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
        // A file that cannot be read is skipped: its violations keep the identity they
        // would have had without a line, so a failed read degrades the match instead of
        // inventing one.
        try {
          lineSource.set(path, nodeFs.readFileSync(`${config.projectRoot}/${path}`, 'utf-8'));
        } catch {
          continue;
        }
      }
      for (const [ruleId, violations] of [...violationsByRule]) {
        violationsByRule.set(
          ruleId,
          attachLineTexts(violations, (path) => lineSource.get(path) ?? null),
        );
      }

      const aggregate = aggregateRun({
        activeRules,
        violationsByRule,
        config,
        baseline: options.baseline,
        fileFilter,
        fileFilterActive,
        requestedPaths,
        failedRules,
      });

      const scan = scanStats as SyncResult<FileRuleResults> | null;
      options.onScan?.({
        filesSeen: allPaths.length,
        added: scan?.added.length ?? 0,
        changed: scan?.changed.length ?? 0,
        removed: scan?.removed.length ?? 0,
        reused: scan?.reused.length ?? 0,
        // The scan's own duration, not how long the run has been going: this line
        // is how a user tells a slow scan from slow rules.
        durationMs: scan?.durationMs ?? 0,
      });

      return {
        byRule: aggregate.results,
        byCategory: aggregate.byCategory,
        totalViolations: aggregate.totalViolations,
        passing: aggregate.passing,
        ...(failedRules.length > 0 ? { failedRules: [...failedRules] } : {}),
        ...(aggregate.baselineStats === undefined ? {} : { baseline: aggregate.baselineStats }),
        ...(aggregate.exemptionSuppressions.length === 0
          ? {}
          : { exemptionSuppressions: aggregate.exemptionSuppressions }),
        steps: tracker.records(),
        filesChecked:
          requestedSet === null
            ? candidates.length
            : candidates.filter((file) => requestedSet.has(file.path)).length,
      };
    } finally {
      await store.close();
    }
  });
