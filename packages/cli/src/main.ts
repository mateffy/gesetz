/**
 * gesetz CLI entry point: the commands, wired.
 *
 *   gesetz check     — run the rules, show category scores (`check-command.ts`)
 *   gesetz baseline  — record the current findings as accepted
 *   gesetz list      — the rule catalog with guidance
 *   gesetz skill     — the agent skill for this project
 *   gesetz init      — write a config
 *   gesetz daemon    — a project daemon
 *   gesetz runs      — the recorded runs
 */
import { pathToFileURL } from 'node:url';
import * as nodeFs from 'node:fs';
import { Command } from '@effect/cli';
import { NodeContext, NodeRuntime } from '@effect/platform-node';
import { Console, Effect } from 'effect';
import { baselineCommand } from './baseline';
import { checkCommand } from './check-command';
import { daemonCommand } from './daemon';
import { initCommand } from './init';
import { listCommand } from './list-command';
import { runsCommand } from './runs';
import { skillCommand } from './skill-command';

// ─── Root command ─────────────────────────────────────────────────────────────

const gesetzCommand = Command.make('gesetz', {}, () =>
  Console.log('Run `gesetz --help` to see available commands.'),
).pipe(
  Command.withDescription('Unified code quality gate \u2014 Gesetz v0.1.0'),
  Command.withSubcommands([
    checkCommand,
    baselineCommand,
    listCommand,
    skillCommand,
    initCommand,
    daemonCommand,
    runsCommand,
  ]),
);

// ─── Entry point ─────────────────────────────────────────────────────────────

const cli = Command.run(gesetzCommand, {
  name: 'Gesetz',
  version: 'v0.1.0',
});

export function runGesetz(): void {
  NodeRuntime.runMain(cli(process.argv).pipe(Effect.provide(NodeContext.layer)));
}

// Detect whether this module is the process entry point. We must resolve
// symlinks (npm/pnpm install the bin as a symlink in node_modules/.bin/
// pointing at dist/main.js), otherwise process.argv[1] is the symlink path
// while import.meta.url is the real file URL and the comparison fails —
// silently making the CLI produce no output and exit 0.
const entryArg = process.argv[1] ?? '';
const isEntryPoint =
  entryArg.length > 0 && import.meta.url === pathToFileURL(nodeFs.realpathSync(entryArg)).href;
if (isEntryPoint) {
  runGesetz();
}
