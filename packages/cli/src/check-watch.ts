/**
 * `gesetz check --watch`: re-run on every change, debounced. Each re-run is a
 * fresh run, made cheap by the cache. Events under the cache, VCS and
 * dependency folders are ignored so the watcher cannot trigger itself.
 */
import * as nodeFs from 'node:fs';
import { Console, Effect } from 'effect';

/** Debounce for watch-mode re-runs, in milliseconds. */
const WATCH_DEBOUNCE_MS = 150;

const IGNORED = /(\/|^)(\.gesetz|\.git|node_modules)(\/|$)/;

export const watchAndRerun = (root: string, rerun: Effect.Effect<unknown>): Effect.Effect<never> =>
  Effect.async<never>(() => {
    let timer: NodeJS.Timeout | undefined;
    const watcher = nodeFs.watch(root, { recursive: true }, (_event, filename) => {
      if (filename === null || IGNORED.test(filename)) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        Effect.runFork(
          rerun.pipe(
            Effect.catchAllCause((cause) => Console.error(`watch run failed: ${String(cause)}`)),
          ),
        );
      }, WATCH_DEBOUNCE_MS);
    });
    process.on('SIGINT', () => {
      watcher.close();
      process.exit(process.exitCode ?? 0);
    });
  });
