/**
 * A worker thread of the per-file pass (`file-pool.ts`).
 *
 * It loads the same configuration the main thread loaded, builds the check
 * services over the run's file list, and answers one message per file: the
 * violations of the rules it was asked to run. Everything a rule needs is in
 * the configuration or in the file, which is what makes this sound: a rule that
 * asks the file system runs in the main thread's project pass instead.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { Effect } from 'effect';
import { createFileRuleRunner } from '@gesetz/core';
import type { FileRuleRunner } from '@gesetz/core';
import { loadConfig } from './load-config';
import type { FileTask, FileWorkerData, WorkerAnswer } from './file-pool';

async function start(data: FileWorkerData): Promise<FileRuleRunner> {
  const config = await Effect.runPromise(
    loadConfig(data.projectRoot, {
      configPath: data.configPath,
      projectRootOverride: data.projectRootOverride,
    }),
  );
  // The main thread owns every fingerprint and the cache; a worker only computes.
  // (It does not compare its own `codeFingerprint`: the modules a loader reports
  // differ between threads on some runtimes, Bun among them.)
  return createFileRuleRunner(config, data.allPaths);
}

const port = parentPort;
if (port !== null) {
  const ready = start(workerData as FileWorkerData);
  // An unhandled rejection would kill the thread before it can say why.
  ready.catch(() => undefined);
  port.on('message', (task: FileTask) => {
    void ready
      .then((run) => run(task.file, task.content, task.ruleIds))
      .then(
        (results): WorkerAnswer => ({ id: task.id, results }),
        (error: unknown): WorkerAnswer => ({
          id: task.id,
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        }),
      )
      .then((answer) => port.postMessage(answer));
  });
}
