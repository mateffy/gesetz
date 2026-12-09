import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Effect } from 'effect';
import { runAll } from '../../src/engine/runner';
import { defineConfig } from '../../src/engine/config';
import { select } from '../../src/primitives/select';
import type { Rule, Violation } from '../../src/engine/rule';
import type { EngineEvent } from '../../src/runs/format';
import { execToolResult } from '../../src/engine/exec';
import { createStepTracker, stepKindOf } from '../../src/engine/run-steps';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(nodePath.join(tmpdir(), 'gesetz-events-'));
  await mkdir(nodePath.join(dir, 'src'), { recursive: true });
  await mkdir(nodePath.join(dir, 'app'), { recursive: true });
  await writeFile(nodePath.join(dir, 'src', 'a.ts'), 'export const a = "BAD";\n');
  await writeFile(nodePath.join(dir, 'src', 'b.ts'), 'export const b = 1;\n');
  await writeFile(nodePath.join(dir, 'app', 'c.php'), '<?php\n');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const bad = (path: string): Violation => ({
  message: 'bad',
  path,
  line: 1,
  severity: 'error',
  source: 'core',
});

const perFile = select('src/**/*.ts')
  .label('Flag bad')
  .category('cleanup')
  .check(async (file) => (file.content.includes('BAD') ? [bad(file.path)] : []));

const tool: Rule = {
  id: 'fake-tool',
  description: 'A tool',
  category: 'lint',
  tool: 'fakelint',
  run: Effect.succeed([]),
  project: {
    patterns: ['src/**/*.ts'],
    run: async (ctx) => {
      ctx.progress?.({ done: 1, total: 2, unit: 'files', current: 'src/a.ts' });
      ctx.findings?.([bad('src/b.ts')]);
      return [bad('src/b.ts')];
    },
  },
};

const php = select('app/**/*.php')
  .label('PHP')
  .category('cleanup')
  .check(async () => []);

const config = () =>
  defineConfig({
    projectRoot: dir,
    adapters: [],
    rules: [perFile, tool, php],
    storage: { kind: 'memory' },
  });

describe('the run reports its steps as they go', () => {
  it('emits each step start and end, the scan, a tool progress and its findings', async () => {
    const events: EngineEvent[] = [];
    const result = await Effect.runPromise(
      runAll(config(), { onEvent: (event) => events.push(event) }),
    );
    const types = events.map((event) => `${event.type}:${'step' in event ? event.step : ''}`);
    expect(types).toContain('step.started:flag-bad');
    expect(types).toContain('step.started:fake-tool');
    expect(types).toContain('step.progress:fake-tool');
    expect(types).toContain('step.findings:fake-tool');
    expect(types).toContain('step.ended:fake-tool');
    expect(types).toContain('step.ended:flag-bad');
    expect(events.some((event) => event.type === 'scan.progress')).toBe(true);
    const ended = events.find((event) => event.type === 'step.ended' && event.step === 'fake-tool');
    expect(ended).toMatchObject({ status: 'failed', counts: { errors: 1, warnings: 0, infos: 0 } });

    expect(result.steps?.map((step) => [step.id, step.kind, step.tool, step.outcome])).toEqual([
      ['flag-bad', 'per-file', null, 'ran'],
      ['fake-tool', 'tool', 'fakelint', 'ran'],
      ['php', 'per-file', null, 'ran'],
    ]);
    expect(result.steps?.[0]?.files).toBe(2);
    expect(result.steps?.[0]?.durationMs).toBeNull();
    expect(typeof result.steps?.[1]?.durationMs).toBe('number');
    expect(result.filesChecked).toBe(3);
  });

  it('marks a rule a scope leaves out as skipped, and keeps going when a listener throws', async () => {
    const result = await Effect.runPromise(
      runAll(config(), {
        fileFilter: ['src/a.ts'],
        onEvent: () => {
          throw new Error('listener broke');
        },
      }),
    );
    expect(result.steps?.find((step) => step.id === 'php')?.outcome).toBe('skipped');
    expect(result.filesChecked).toBe(1);
  });

  it('reports a cached step on a warm run', async () => {
    await mkdir(nodePath.join(dir, '.gesetz'), { recursive: true });
    const storage = { kind: 'sqlite' as const, path: nodePath.join(dir, '.gesetz', 'cache.db') };
    const warm = defineConfig({ projectRoot: dir, adapters: [], rules: [perFile, tool], storage });
    await Effect.runPromise(runAll(warm));
    const second = await Effect.runPromise(runAll(warm));
    expect(second.steps?.map((step) => [step.id, step.outcome])).toEqual([
      ['flag-bad', 'cached'],
      ['fake-tool', 'cached'],
    ]);
  });
});

describe('the step tracker', () => {
  it('names a step kind, and skips a scan update that comes too soon', () => {
    expect(stepKindOf(perFile)).toBe('per-file');
    expect(stepKindOf(tool)).toBe('tool');
    expect(stepKindOf({ ...tool, tool: undefined })).toBe('project');
    const events: EngineEvent[] = [];
    const tracker = createStepTracker([perFile], (event) => events.push(event));
    tracker.scan(0, 10);
    tracker.scan(1, 10);
    tracker.scan(10, 10);
    expect(events.map((event) => (event.type === 'scan.progress' ? event.done : -1))).toEqual([
      0, 10,
    ]);
    tracker.findings(perFile, []);
    expect(events).toHaveLength(2);
    expect(tracker.records()[0]?.outcome).toBe('skipped');
  });

  it('records a step that could not run as an error', () => {
    const tracker = createStepTracker([tool], undefined);
    tracker.started(tool);
    tracker.ended(tool, {
      outcome: 'error',
      violations: [],
      files: 0,
      error: 'broke',
      timed: true,
    });
    expect(tracker.records()[0]).toMatchObject({ outcome: 'error', error: 'broke' });
  });
});

describe('a tool followed as it runs', () => {
  it('hands its stdout to a listener while it runs', async () => {
    const chunks: string[] = [];
    const run = await Effect.runPromise(
      execToolResult(
        process.execPath,
        ['-e', 'console.log("one"); console.log("two")'],
        dir,
        'node',
        (chunk) => chunks.push(chunk),
      ),
    );
    expect(run.status).toBe(0);
    expect(chunks.join('')).toBe('one\ntwo\n');
  });

  it('ignores a listener that throws', async () => {
    const run = await Effect.runPromise(
      execToolResult(process.execPath, ['-e', 'console.log("x")'], dir, 'node', () => {
        throw new Error('listener broke');
      }),
    );
    expect(run.stdout).toBe('x\n');
  });
});
