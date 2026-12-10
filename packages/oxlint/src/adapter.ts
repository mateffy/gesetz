import * as nodePath from 'node:path';
import { Effect } from 'effect';
import type { Rule, ToolReplacement, Violation } from '@gesetz/core';
import { FileFilter, ProjectRoot, execToolResult, resolveToolBin, resolveToolCwd, toolScope, toolWatchPatterns } from '@gesetz/core';

export interface OxlintOptions {
  pattern?: string | string[];
  cwd?: string;
  bin?: string;
  configFile?: string;
  label?: string;
  id?: string;
  category?: string;
}

interface OxlintSpan {
  line?: number;
  column?: number;
}

interface OxlintLabel {
  span?: OxlintSpan;
}

interface OxlintDiagnostic {
  message: string;
  code?: string;
  filename: string;
  severity?: 'error' | 'warning' | 'advice';
  labels?: OxlintLabel[];
}

interface OxlintJsonOutput {
  diagnostics?: OxlintDiagnostic[];
}

/**
 * Creates a Rule that runs oxlint and maps output to Violations.
 * Requires `oxlint` to be available on PATH or as a local binary.
 *
 * @example
 * oxlint({ pattern: 'src/**\/*.ts', label: 'oxlint' })
 */
async function executeOxlint(
  opts: OxlintOptions,
  id: string,
  bin: string,
  cwd: string,
  patterns: readonly string[],
): Promise<Violation[]> {
  const args = ['--format=json', ...patterns];
  if (opts.configFile) args.push('--config', opts.configFile);

  const { stdout, stderr, status } = await Effect.runPromise(execToolResult(bin, args, cwd, 'oxlint'));

  if (!stdout.trim()) {
    if (status === 0) return [];
    // oxlint stopped before it linted (a config it cannot read, a crash): no report on
    // stdout, a non-zero exit. That is a failed check, never a clean one. (A process
    // killed by a signal never gets here: `execToolResult` throws for it.)
    const said = stderr.trim().split('\n').slice(0, 5).map((line) => line.trim()).join(' ');
    return [
      {
        rule: id,
        message: `oxlint exited with status ${String(status)} without a JSON report, so nothing was checked${said ? `: ${said}` : ''}. Fix the tool or its config, then re-run.`,
        path: '.',
        severity: 'error',
        source: 'custom',
      },
    ];
  }

  let output: OxlintJsonOutput;
  try {
    // With no lintable file among its paths, oxlint prints a notice line before the
    // JSON report on stdout. The report is the part from its first brace.
    const report = stdout.indexOf('{');
    output = JSON.parse(report === -1 ? stdout : stdout.slice(report)) as OxlintJsonOutput;
  } catch (cause) {
    // Nothing was linted. Returning no violations here would read as "clean",
    // which is the one thing a gate must never do.
    return [
      {
        rule: id,
        message: `oxlint produced output that is not a JSON report, so nothing was checked: ${String(cause)}. Fix the tool, then re-run.`,
        path: '.',
        severity: 'error',
        source: 'custom',
      },
    ];
  }

  const diagnostics = output.diagnostics ?? [];

  return diagnostics.map((diag): Violation => {
    const span = diag.labels?.[0]?.span;
    const severity: Violation['severity'] =
      diag.severity === 'warning' ? 'warn' : 'error';

    const ruleCode = diag.code ?? 'oxlint';

    // oxlint reports filenames relative to cwd — resolve to absolute first.
    const absFilename = nodePath.isAbsolute(diag.filename)
      ? diag.filename
      : nodePath.resolve(cwd, diag.filename);

    return {
      rule: id,
      message: `${ruleCode}: ${diag.message}`,
      path: nodePath.relative(cwd, absFilename),
      line: span?.line,
      column: span?.column,
      ...(diag.code === undefined ? {} : { code: diag.code }),
      severity,
      source: 'oxlint',
    };
  });
}

/** The files oxlint lints. */
const LINTABLE = '**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts,vue,svelte,astro}';

/** Files whose change changes oxlint's answer without touching a linted file. */
const CONFIG_FILES = ['**/.oxlintrc*', '**/oxlint.config.*', '**/tsconfig*.json'];

export function oxlint(opts: OxlintOptions = {}): Rule {
  const id = opts.id ?? 'oxlint';

  /**
   * What an agent would otherwise run. `gesetz skill` prints this, generated from
   * the project's configuration so nothing has to be maintained by hand.
   */
  const replaces: ToolReplacement[] = [
    { instead: 'oxlint', use: 'gesetz check --rule oxlint' },
  ];
  const description = opts.label ?? 'oxlint';
  const defaultPatterns: string[] = opts.pattern
    ? Array.isArray(opts.pattern)
      ? [...opts.pattern]
      : [opts.pattern]
    : ['.'];

  // Prefer a tool installed beside the tool's working directory, then fall back
  // to PATH. Resolved at run time, not at config-evaluation time.
  const locate = (projectRoot: string): { bin: string; cwd: string } => {
    const cwd = resolveToolCwd(opts.cwd, projectRoot);
    return {
      bin: resolveToolBin(
        opts.bin,
        cwd,
        [nodePath.join('node_modules', '.bin', 'oxlint')],
        'oxlint',
      ),
      cwd,
    };
  };

  const run: Rule['run'] = Effect.gen(function* () {
    const fileFilter = yield* FileFilter;
    const { bin, cwd } = locate(yield* ProjectRoot);

    const patterns: string[] = fileFilter.patterns !== null && fileFilter.patterns.length > 0
      ? [...fileFilter.patterns]
      : defaultPatterns;

    return yield* Effect.promise(() => executeOxlint(opts, id, bin, cwd, patterns));
  });

  return {
    id,
    replaces,
    description,
    run,
    tool: 'oxlint',
    category: opts.category,
    project: {
      // The engine matches these against file paths, so a directory has to become a
      // glob: a raw `immoui/src/` matches nothing, and a rule that covers nothing
      // cannot be cached at all.
      //
      // The configuration and the tsconfigs (type-aware rules read them) are in the
      // key too, so editing them re-runs the linter.
      patterns: [
        ...(opts.pattern !== undefined ? toolWatchPatterns(defaultPatterns) : [LINTABLE]),
        ...CONFIG_FILES,
      ],
      run: (ctx) => {
        const { bin, cwd } = locate(ctx.rootDir);
        // A `--files` request narrows what the tool looks at to the requested files it
        // lints; without one it runs over its own patterns, which is what its cached
        // result is keyed by.
        const scope = toolScope(ctx.requestedPaths, defaultPatterns, {
          rootDir: ctx.rootDir,
          cwd,
          only: [LINTABLE],
        });
        if (scope === null) return Promise.resolve([]);
        return executeOxlint(opts, id, bin, cwd, scope);
      },
    },
  };
}
