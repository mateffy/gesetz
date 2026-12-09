import { describe, expect, it } from 'vitest';
import micromatch from 'micromatch';
import { isMatch, matcherFor } from '../../src/engine/matcher';

const paths = [
  'a.ts',
  'src/a.ts',
  'src/a.tsx',
  'src/a.js',
  'src/deep/nested/b.ts',
  'src/a.test.ts',
  '.env',
  '.github/workflows/ci.yml',
  'src/.hidden/c.ts',
  'src/.dotfile.ts',
  'packages/x/y.php',
  'README.md',
];

const patternTable: (string | string[])[] = [
  '*.ts',
  'src/*.ts',
  'src/**/*.ts',
  '**/*.ts',
  '**/*',
  '**',
  'src/**/*.{ts,tsx}',
  '{src,packages}/**/*',
  ['src/**/*.ts', 'packages/**/*.php'],
  ['**/*.md', '.github/**'],
  ['!src/a.ts'],
  ['src/**/*.ts', '!**/*.test.ts'],
  '!**/*.ts',
  '.*',
  '.github/**/*.yml',
  'src/a.ts',
  [],
];

describe('matcherFor / isMatch agree with micromatch.isMatch', () => {
  for (const patterns of patternTable) {
    for (const dot of [undefined, false, true]) {
      const options = dot === undefined ? undefined : { dot };
      it(`${JSON.stringify(patterns)} with dot=${String(dot)}`, () => {
        const matcher = matcherFor(patterns, options);
        for (const path of paths) {
          const expected = micromatch.isMatch(path, patterns, options);
          expect(matcher(path), `${path}`).toBe(expected);
          expect(isMatch(path, patterns, options), `${path}`).toBe(expected);
        }
      });
    }
  }

  it('dot changes the answer for dotfiles, so the option is honoured', () => {
    // Guards the table above against a matcher that ignores `dot` entirely.
    expect(isMatch('.env', '*')).toBe(false);
    expect(isMatch('.env', '*', { dot: true })).toBe(true);
    expect(isMatch('src/.hidden/c.ts', 'src/**/*.ts')).toBe(false);
    expect(isMatch('src/.hidden/c.ts', 'src/**/*.ts', { dot: true })).toBe(true);
  });

  it('a list matches when any pattern matches', () => {
    expect(isMatch('packages/x/y.php', ['src/**/*.ts', 'packages/**/*.php'])).toBe(true);
    expect(isMatch('README.md', ['src/**/*.ts', 'packages/**/*.php'])).toBe(false);
  });
});

describe('matcherFor caching', () => {
  it('returns the identical function for the same list and options', () => {
    const first = matcherFor(['src/**/*.ts', 'lib/**/*.ts'], { dot: true });
    const again = matcherFor(['src/**/*.ts', 'lib/**/*.ts'], { dot: true });
    expect(again).toBe(first);
    // An equal list built anew is the same key.
    expect(matcherFor([...['src/**/*.ts', 'lib/**/*.ts']], { dot: true })).toBe(first);
  });

  it('keys by options: dot on and off are different matchers', () => {
    const off = matcherFor(['cache-key/**/*.ts']);
    const on = matcherFor(['cache-key/**/*.ts'], { dot: true });
    expect(on).not.toBe(off);
    expect(off('cache-key/.x/a.ts')).toBe(false);
    expect(on('cache-key/.x/a.ts')).toBe(true);
    // No options and `dot: false` mean the same thing.
    expect(matcherFor(['cache-key/**/*.ts'], { dot: false })).toBe(off);
  });

  it('keys by the list, not by a prefix of it', () => {
    const one = matcherFor(['prefix/*.ts']);
    const two = matcherFor(['prefix/*.ts', 'prefix/*.js']);
    expect(two).not.toBe(one);
    expect(one('prefix/a.js')).toBe(false);
    expect(two('prefix/a.js')).toBe(true);
  });
});

describe('a string pattern and a one-element list', () => {
  it('give the same answers', () => {
    for (const pattern of ['src/**/*.ts', '*.md', '!**/*.ts', '{a,b}/*']) {
      for (const dot of [false, true]) {
        const single = matcherFor(pattern, { dot });
        const list = matcherFor([pattern], { dot });
        for (const path of [...paths, 'a/x', 'b/y', 'c/z']) {
          expect(single(path), `${pattern} ${path}`).toBe(list(path));
          expect(single(path), `${pattern} ${path}`).toBe(
            micromatch.isMatch(path, pattern, { dot }),
          );
        }
      }
    }
  });
});
