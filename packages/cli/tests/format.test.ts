import { describe, it, expect, afterEach } from 'vitest';
import {
  formatViolations,
  formatCi,
  formatStatusBanner,
  formatCategoryTable,
  detectFormat,
} from '../src/format';
import type { RunResult, RuleResult, Violation } from '@gesetz/core';

function v(over: Partial<Violation> = {}): Violation {
  return {
    rule: 'r',
    message: 'msg',
    path: 'a.ts',
    severity: 'info',
    source: 'core',
    ...over,
  };
}

function ruleResult(over: Partial<RuleResult> = {}): RuleResult {
  return { ruleId: 'r', description: 'desc', category: 'c', violations: [], ...over };
}

function passingResult(): RunResult {
  return { byRule: [], byCategory: [], totalViolations: 0, passing: true };
}

function failingResult(violations: Violation[]): RunResult {
  const byRule = [ruleResult({ violations })];
  return {
    byRule,
    byCategory: [
      {
        category: 'c',
        score: 5,
        errors: 0,
        warnings: 0,
        infos: violations.length,
        totalViolations: violations.length,
        ruleIds: ['r'],
        passing: false,
      },
    ],
    totalViolations: violations.length,
    passing: false,
  };
}

describe('formatViolations (pretty, file-grouped)', () => {
  it('groups by file path and sorts lines numerically within a file', () => {
    const result: RunResult = {
      byRule: [
        ruleResult({
          ruleId: 'rule-a',
          violations: [
            v({ path: 'b.ts', line: 50 }),
            v({ path: 'a.ts', line: 30 }),
            v({ path: 'a.ts', line: 10 }),
          ],
        }),
      ],
      byCategory: [],
      totalViolations: 3,
      passing: false,
    };
    const out = formatViolations(result.byRule);
    const aIdx = out.indexOf('a.ts');
    const bIdx = out.indexOf('b.ts');
    expect(aIdx).toBeLessThan(bIdx);
    // line 10 should appear before line 30 within a.ts
    const l10 = out.indexOf('L10');
    const l30 = out.indexOf('L30');
    expect(l10).toBeGreaterThan(aIdx);
    expect(l10).toBeLessThan(l30);
    expect(l30).toBeLessThan(bIdx);
  });

  it('returns empty string when there are no violations', () => {
    expect(formatViolations([ruleResult({ violations: [] })])).toBe('');
  });
});

describe('formatCi', () => {
  it('emits one GitHub Actions line per violation with the rule id', () => {
    const result = failingResult([
      v({ severity: 'error', path: 'a.ts', line: 3, column: 5, message: 'boom' }),
      v({ severity: 'warn', path: 'b.ts', line: 9, message: 'eh' }),
      v({ severity: 'info', path: 'c.ts', line: 1, message: 'note' }),
    ]);
    const out = formatCi(result);
    const lines = out.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('::error file=a.ts,line=3,col=5::boom [r]');
    expect(lines[1]).toBe('::warning file=b.ts,line=9::eh [r]');
    expect(lines[2]).toBe('::notice file=c.ts,line=1::note [r]');
  });

  it('omits line/col when absent', () => {
    const result = failingResult([v({ line: undefined, column: undefined, message: 'm' })]);
    expect(formatCi(result).trim()).toBe('::notice file=a.ts::m [r]');
  });
});

describe('formatStatusBanner', () => {
  it('writes a one-line verdict to stderr format', () => {
    expect(formatStatusBanner({ ...passingResult(), totalViolations: 0 })).toBe(
      'gesetz: pass (0 violations)\n',
    );
    expect(formatStatusBanner({ ...failingResult([v()]), totalViolations: 1 })).toBe(
      'gesetz: fail (1 violation)\n',
    );
    expect(formatStatusBanner({ ...failingResult([v(), v()]), totalViolations: 2 })).toBe(
      'gesetz: fail (2 violations)\n',
    );
  });

  it('names rules that could not run', () => {
    const banner = formatStatusBanner({
      ...passingResult(),
      passing: false,
      failedRules: ['eslint', 'vitest'],
    });
    expect(banner).toContain('2 rule(s) could not run: eslint, vitest');
    expect(banner).toContain('incomplete');
  });
});

describe('detectFormat', () => {
  const origIsTty = process.stdout.isTTY;

  afterEach(() => {
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTty, configurable: true });
  });

  it('honours an explicit format over auto-detection', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    expect(detectFormat('pretty')).toBe('pretty');
    expect(detectFormat('ci')).toBe('ci');
  });

  it('auto-selects json when stdout is not a TTY', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    expect(detectFormat(undefined)).toBe('json');
  });

  it('auto-selects json when an agent env var is set', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    process.env.CLAUDE_CODE = '1';
    try {
      expect(detectFormat(undefined)).toBe('json');
    } finally {
      delete process.env.CLAUDE_CODE;
    }
  });

  it('defaults to pretty when a TTY and no agent env', () => {
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    expect(detectFormat(undefined)).toBe('pretty');
  });
});

describe('baseline reporting', () => {
  function baselinedResult(): RunResult {
    return {
      byRule: [ruleResult({ violations: [] })],
      byCategory: [
        {
          category: 'c',
          score: 10,
          errors: 0,
          warnings: 0,
          infos: 0,
          totalViolations: 0,
          ruleIds: ['r'],
          passing: true,
        },
      ],
      totalViolations: 2,
      passing: false,
      baseline: {
        new: 1,
        baselined: 412,
        stale: 1,
        total: 413,
        byRule: [{ rule: 'r', new: 1, baselined: 412, stale: 1 }],
      },
    };
  }

  it('states the counts and the maintainer boundary in the failure banner', () => {
    const banner = formatStatusBanner(baselinedResult());
    expect(banner).toContain('gesetz: fail (1 new, 412 baselined, 1 stale)');
    expect(banner).toContain('new violations are not in the baseline and must be fixed.');
    expect(banner).toContain('Do not run `gesetz baseline`.');
    expect(banner).toContain('stale baseline entries');
  });

  it('shows the per-category split in the score table', () => {
    const table = formatCategoryTable(baselinedResult());
    expect(table).toContain('(1 new, 412 baselined, 1 stale)');
  });
});
