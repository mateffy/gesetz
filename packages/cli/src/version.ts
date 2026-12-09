import * as nodeFs from 'node:fs';

/** This gesetz's version, from the CLI's package.json; `unknown` when it cannot be read. */
export function gesetzVersion(): string {
  try {
    const text = nodeFs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8');
    const parsed: unknown = JSON.parse(text) as unknown;
    if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
      const version = (parsed as { version: unknown }).version;
      if (typeof version === 'string') return version;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
