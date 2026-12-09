/**
 * Isolates the CLI's tests from the developer's machine: a cache directory of
 * their own (`XDG_CACHE_HOME`, which the cache path reads) and no run recording
 * (`GESETZ_RUNS=off`). Child processes the tests start inherit both. A test of
 * the run store sets `GESETZ_RUNS` to a directory of its own.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as nodePath from 'node:path';

const dir = mkdtempSync(nodePath.join(tmpdir(), 'gesetz-cli-test-cache-'));
process.env['XDG_CACHE_HOME'] = dir;
process.env['GESETZ_RUNS'] = 'off';

process.on('exit', () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A leftover temp directory is not worth failing a run over.
  }
});
