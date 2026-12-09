/**
 * `@gesetz/command`: any shell command as a gesetz rule.
 *
 * A project's `pnpm test`, `pnpm build` or `make lint` becomes a step like any
 * other: it runs beside the scan, its result is cached by the files it covers, and
 * what it reports is a finding with a file and a line when its output says one. The
 * output is read by one of the parsers gesetz already has (tsc's, vitest's JSON
 * report, JUnit XML) or by the plain `file:line[:column]: message` form.
 *
 * Three outcomes, kept apart: the command passed (exit 0, nothing found), the
 * command found something (findings, or a non-zero exit with `parse: 'none'`), and
 * the command could not run (it could not start, the shell could not find it, or a
 * signal killed it) — an error step, never a pass.
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { Effect } from 'effect';
import type { ProjectRuleContext, Rule, ToolReplacement, Violation } from '@gesetz/core';
import { execToolResult, resolveToolCwd, toolWatchPatterns } from '@gesetz/core';
import { junitToViolations, parseJUnitXml } from '@gesetz/junit';
import { parseTscOutput } from '@gesetz/tsc';
import { parseVitestJson } from '@gesetz/vitest';

/** How a command's output becomes findings. */
export type CommandParser = 'tsc' | 'vitest-json' | 'junit' | 'unix' | 'none';

export interface CommandOptions {
  /** The rule's id, also its step's name: `build`, `test`. */
  readonly id: string;
  /** The command line, run by `/bin/sh -c`. */
  readonly run: string;
  /** Where it runs, relative to the project root. Default: the root. */
  readonly cwd?: string | undefined;
  /** How to read its output. Default `none`: the exit status alone decides. */
  readonly parse?: CommandParser | undefined;
  /** For `junit`: the report file the command writes, relative to `cwd`. */
  readonly report?: string | undefined;
  /** The files whose change makes its cached answer stale. Default: every file. */
  readonly patterns?: readonly string[] | undefined;
  readonly category?: string | undefined;
  /** A human label. Default: the command line. */
  readonly label?: string | undefined;
}

/** The exit codes a shell uses for "could not run it": not executable, not found. */
const SHELL_CANNOT_RUN = new Set([126, 127]);

/** Lines of output quoted when a command fails without saying where. */
const QUOTED_LINES = 5;

/** `path:line[:column]: [severity:] message`, the form compilers and linters share. */
const UNIX_LINE =
  /^(?<path>[^\s:][^:]*):(?<line>\d+)(?::(?<column>\d+))?:\s*(?:(?<severity>error|warning|warn|info|note)\s*:?\s*)?(?<message>.+)$/i;

function severityOf(word: string | undefined): Violation['severity'] {
  const lower = word?.toLowerCase();
  if (lower === 'warning' || lower === 'warn') return 'warn';
  if (lower === 'info' || lower === 'note') return 'info';
  return 'error';
}

/** A path the command printed, relative to the project root. */
function projectPath(path: string, cwd: string, rootDir: string): string {
  const absolute = nodePath.isAbsolute(path) ? path : nodePath.resolve(cwd, path);
  return nodePath.relative(rootDir, absolute).split(nodePath.sep).join('/');
}

/** Findings in the `file:line[:column]: message` form, one per matching line of output. */
export function parseUnixOutput(
  output: string,
  context: { readonly cwd: string; readonly rootDir: string; readonly ruleId: string },
): Violation[] {
  const found: Violation[] = [];
  for (const raw of output.split('\n')) {
    const groups = UNIX_LINE.exec(raw.trim())?.groups;
    if (groups === undefined) continue;
    const { path, line, column, severity, message } = groups;
    if (path === undefined || line === undefined || message === undefined) continue;
    found.push({
      rule: context.ruleId,
      path: projectPath(path, context.cwd, context.rootDir),
      line: Number(line),
      ...(column === undefined ? {} : { column: Number(column) }),
      message: message.trim(),
      severity: severityOf(severity),
      source: 'custom',
    });
  }
  return found;
}

function tail(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line !== '');
  return lines.slice(-QUOTED_LINES).join(' | ');
}

/** One finding for a command that failed and said nothing a parser could place. */
function failedWithoutFindings(
  options: CommandOptions,
  status: number | null,
  output: string,
): Violation {
  const said = tail(output);
  return {
    rule: options.id,
    path: '.',
    message: `\`${options.run}\` exited with status ${String(status)}${said === '' ? '' : `: ${said}`}`,
    severity: 'error',
    source: 'custom',
  };
}

/** Runs the command once and reads its answer. */
async function runCommand(options: CommandOptions, ctx: ProjectRuleContext): Promise<Violation[]> {
  const cwd = resolveToolCwd(options.cwd, ctx.rootDir);
  const parse = options.parse ?? 'none';
  const report = options.report === undefined ? null : nodePath.resolve(cwd, options.report);
  if (parse === 'junit' && report === null) {
    throw new Error(`command '${options.id}' reads a JUnit report but names none: set \`report\``);
  }
  // A report left by an earlier run must not be read as this run's.
  if (report !== null) nodeFs.rmSync(report, { force: true });

  ctx.progress?.({ done: 0, total: 1, unit: 'commands' });
  const run = await Effect.runPromise(
    execToolResult('/bin/sh', ['-c', options.run], cwd, options.id),
  );
  if (run.status !== null && SHELL_CANNOT_RUN.has(run.status)) {
    throw new Error(
      `\`${options.run}\` could not run (exit ${run.status}): ${tail(run.stderr) || 'no output'}`,
    );
  }
  const output = `${run.stdout}\n${run.stderr}`;

  let found: Violation[];
  if (parse === 'tsc') {
    found = parseTscOutput(run, { cwd, projectRoot: ctx.rootDir, ruleId: options.id });
  } else if (parse === 'vitest-json') {
    found = parseVitestJson(run.stdout, cwd, options.id).map((violation) => ({
      ...violation,
      path: violation.path === '.' ? '.' : projectPath(violation.path, cwd, ctx.rootDir),
    }));
  } else if (parse === 'junit') {
    let xml: string;
    try {
      xml = nodeFs.readFileSync(report as string, 'utf8');
    } catch {
      // No report means no tests were read: an error step, not a pass.
      throw new Error(
        `\`${options.run}\` wrote no JUnit report at ${options.report ?? ''} (exit ${String(run.status)}): ${tail(output) || 'no output'}`,
      );
    }
    found = junitToViolations(parseJUnitXml(xml, cwd), options.id).map((violation) => ({
      ...violation,
      path: projectPath(violation.path, cwd, ctx.rootDir),
    }));
  } else if (parse === 'unix') {
    found = parseUnixOutput(output, { cwd, rootDir: ctx.rootDir, ruleId: options.id });
  } else {
    found = [];
  }

  // A non-zero exit that no parser could place is still a failure.
  if (found.length === 0 && run.status !== 0) {
    found = [failedWithoutFindings(options, run.status, output)];
  }
  ctx.progress?.({ done: 1, total: 1, unit: 'commands' });
  if (found.length > 0) ctx.findings?.(found);
  return found;
}

/** A shell command as a rule. */
export function command(options: CommandOptions): Rule {
  const replaces: ToolReplacement[] = [
    { instead: options.run, use: `gesetz check --rule ${options.id}` },
  ];
  const patterns = options.patterns === undefined ? ['**/*'] : toolWatchPatterns(options.patterns);
  const once = (ctx: ProjectRuleContext): Promise<Violation[]> => runCommand(options, ctx);
  return {
    id: options.id,
    description: options.label ?? options.run,
    category: options.category,
    tool: 'command',
    replaces,
    run: Effect.die(
      new Error(`command '${options.id}' runs as a project rule; run it through gesetz check`),
    ),
    project: { patterns, run: once },
  };
}
