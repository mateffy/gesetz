/**
 * The per-file pass on worker threads.
 *
 * A cold scan is mostly per-file rules: parsing and walking each file, one after
 * another, on one core. Those rules are functions of one file's content, so the
 * files can be spread over threads. Each worker loads the configuration itself
 * (rules are closures, they cannot be sent), which costs a second or two, so a
 * pool is opened only when a run has enough files to compute.
 *
 * `--workers <n>` (or `GESETZ_WORKERS`) sets the count; 0 runs everything in the
 * main thread. The default (2) leaves cores for the tools a check runs beside it.
 */
import * as nodeOs from 'node:os';
import { Worker } from 'node:worker_threads';
import type { FileRef, FileRulePool, FileRulePoolFactory, Violation } from '@gesetz/core';

/** What a worker is started with. */
export interface FileWorkerData {
  readonly projectRoot: string;
  readonly configPath: string | undefined;
  readonly projectRootOverride: boolean;
  readonly allPaths: readonly string[];
}

/** One file to compute. */
export interface FileTask {
  readonly id: number;
  readonly file: FileRef;
  readonly content: string;
  readonly ruleIds: readonly string[];
}

/** A worker's answer for one file. */
export type WorkerAnswer =
  | { readonly id: number; readonly results: Readonly<Record<string, Violation[]>> }
  | { readonly id: number; readonly error: string };

/** Below this many files to compute, starting threads costs more than it saves. */
export const MIN_FILES_FOR_WORKERS = 200;

/**
 * Threads opened by default. Measured on a 7,700-file repository under a six-core
 * quota, with oxlint's type-aware pass running beside the scan: two workers took
 * 32 s and 5.9 GB at peak, three 35 s and 6.4 GB, six 40 s and 6.7 GB. The tools
 * want the cores, and every worker holds its own copy of the configuration and
 * its parsers (about 450 MB for a TypeScript project), so more is not faster.
 */
const DEFAULT_WORKERS = 2;

/** Below this many cores, workers would only take them from the main thread and the tools. */
const MIN_CORES_FOR_WORKERS = 3;

/** Files per worker below which another worker is not worth starting. */
const FILES_PER_WORKER = 50;

/**
 * How many workers to use: the flag, else `GESETZ_WORKERS`, else two (none on a
 * machine with fewer than three cores).
 */
export function resolveWorkerCount(flag: number | undefined, env: NodeJS.ProcessEnv): number {
  const fromEnv = env['GESETZ_WORKERS'];
  const wanted =
    flag ?? (fromEnv !== undefined && fromEnv.trim() !== '' ? Number(fromEnv) : undefined);
  if (wanted !== undefined) {
    if (!Number.isInteger(wanted) || wanted < 0) {
      throw new Error(`workers must be a whole number, 0 or more (got ${String(wanted)})`);
    }
    return wanted;
  }
  return nodeOs.availableParallelism() < MIN_CORES_FOR_WORKERS ? 0 : DEFAULT_WORKERS;
}

export interface FilePoolOptions {
  readonly workers: number;
  readonly projectRoot: string;
  readonly configPath: string | undefined;
  readonly projectRootOverride: boolean;
  /** The worker script. Default: `file-worker.js` beside this module (the built CLI). */
  readonly script?: URL | undefined;
  readonly minFiles?: number | undefined;
}

/** A factory the engine calls once per run with what is pending. */
export function filePoolFactory(options: FilePoolOptions): FileRulePoolFactory {
  return ({ pending, allPaths }) => {
    const count = Math.min(options.workers, Math.ceil(pending / FILES_PER_WORKER));
    if (count < 2 || pending < (options.minFiles ?? MIN_FILES_FOR_WORKERS)) return null;
    const data: FileWorkerData = {
      projectRoot: options.projectRoot,
      configPath: options.configPath,
      projectRootOverride: options.projectRootOverride,
      allPaths,
    };
    return openPool(count, options.script ?? new URL('./file-worker.js', import.meta.url), data);
  };
}

interface Pending {
  readonly resolve: (results: Readonly<Record<string, Violation[]>>) => void;
  readonly reject: (error: Error) => void;
}

/** Starts `count` workers and hands each new file to the least busy one. */
export function openPool(count: number, script: URL, data: FileWorkerData): FileRulePool {
  const pending = new Map<number, Pending>();
  const load = new Map<Worker, number>();
  const owner = new Map<number, Worker>();
  let nextId = 0;
  let failure: Error | null = null;

  const fail = (worker: Worker, error: Error): void => {
    failure ??= error;
    for (const [id, task] of pending) {
      if (owner.get(id) !== worker) continue;
      pending.delete(id);
      owner.delete(id);
      task.reject(error);
    }
    load.delete(worker);
  };

  for (let index = 0; index < count; index += 1) {
    const worker = new Worker(script, { workerData: data });
    load.set(worker, 0);
    worker.on('message', (answer: WorkerAnswer) => {
      const task = pending.get(answer.id);
      if (task === undefined) return;
      pending.delete(answer.id);
      owner.delete(answer.id);
      load.set(worker, (load.get(worker) ?? 1) - 1);
      if ('error' in answer) task.reject(new Error(`a check worker failed: ${answer.error}`));
      else task.resolve(answer.results);
    });
    worker.on('error', (error) => fail(worker, error));
    worker.on('exit', (code) => {
      if (load.has(worker)) fail(worker, new Error(`a check worker exited (code ${code})`));
    });
  }

  return {
    size: count,
    compute: (file, content, ruleIds) =>
      new Promise((resolve, reject) => {
        if (failure !== null) {
          reject(failure);
          return;
        }
        let chosen: Worker | undefined;
        for (const [worker, busy] of load) {
          if (chosen === undefined || busy < (load.get(chosen) ?? 0)) chosen = worker;
        }
        if (chosen === undefined) {
          reject(new Error('no check worker is running'));
          return;
        }
        const id = nextId;
        nextId += 1;
        pending.set(id, { resolve, reject });
        owner.set(id, chosen);
        load.set(chosen, (load.get(chosen) ?? 0) + 1);
        const task: FileTask = {
          id,
          file: { path: file.path, absolutePath: file.absolutePath },
          content,
          ruleIds: [...ruleIds],
        };
        chosen.postMessage(task);
      }),
    close: async () => {
      const workers = [...load.keys()];
      load.clear();
      await Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
}
