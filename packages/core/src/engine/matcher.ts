/**
 * Compiled glob matchers, built once per pattern list and reused.
 *
 * `micromatch.isMatch(path, patterns)` compiles every pattern into a regular
 * expression on every call. The engine asks that question for every file times
 * every rule, so on a repository of 7,000 files most of a scan went to compiling
 * the same few dozen globs again (69 CPU seconds in a profile), and much of the
 * garbage collection after it went to throwing those expressions away.
 *
 * `matcherFor` compiles a list once and keeps it. The semantics are exactly
 * micromatch's: `micromatch.isMatch(str, list, options)` is
 * `picomatch(list, options)(str)`, which is "any pattern of the list matches",
 * and `micromatch.some([str], list, options)` is the same question.
 */
import micromatch from 'micromatch';

/** The options the engine passes to micromatch. Only `dot` is used. */
export interface MatcherOptions {
  readonly dot?: boolean | undefined;
}

export type PathMatcher = (path: string) => boolean;

/** Bound on the cache: pattern lists come from configuration, so this is never reached in practice. */
const MAX_MATCHERS = 4096;

const matchers = new Map<string, PathMatcher>();

function keyOf(patterns: readonly string[], options: MatcherOptions | undefined): string {
  return `${options?.dot === true ? '1' : '0'}\u0000${patterns.join('\u0000')}`;
}

function compile(patterns: readonly string[], options: MatcherOptions | undefined): PathMatcher {
  const compiled = patterns.map((pattern) =>
    micromatch.matcher(pattern, options?.dot === true ? { dot: true } : undefined),
  );
  if (compiled.length === 1) {
    const only = compiled[0] as PathMatcher;
    return (path) => only(path);
  }
  return (path) => {
    for (const test of compiled) {
      if (test(path)) return true;
    }
    return false;
  };
}

/** A function answering whether a path matches any of `patterns`, compiled once. */
export function matcherFor(
  patterns: string | readonly string[],
  options?: MatcherOptions,
): PathMatcher {
  const list = typeof patterns === 'string' ? [patterns] : patterns;
  const key = keyOf(list, options);
  const cached = matchers.get(key);
  if (cached !== undefined) return cached;
  if (matchers.size >= MAX_MATCHERS) matchers.clear();
  const matcher = compile(list, options);
  matchers.set(key, matcher);
  return matcher;
}

/** `micromatch.isMatch(path, patterns, options)`, with the compiled matcher cached. */
export function isMatch(
  path: string,
  patterns: string | readonly string[],
  options?: MatcherOptions,
): boolean {
  return matcherFor(patterns, options)(path);
}
