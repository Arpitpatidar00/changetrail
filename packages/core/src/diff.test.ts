import { describe, expect, it } from 'vitest';
import {
  applyHunk,
  detectEol,
  diffLines,
  diffTexts,
  hunkNewRange,
  isWhitespaceOnly,
  revertHunk,
  splitLines,
  stats,
  stripBom,
  withEol,
} from './diff.js';

/** Deterministic PRNG so failures reproduce. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function mutate(lines: string[], rand: () => number): string[] {
  const out = [...lines];
  const ops = 1 + Math.floor(rand() * 6);
  for (let i = 0; i < ops; i++) {
    const at = Math.floor(rand() * (out.length + 1));
    const r = rand();
    if (r < 0.33 && out.length) out.splice(at, 1);
    else if (r < 0.66) out.splice(at, 0, `new ${Math.floor(rand() * 1000)}\n`);
    else if (out.length)
      out[Math.min(at, out.length - 1)] = `changed ${Math.floor(rand() * 1000)}\n`;
  }
  return out;
}

describe('splitLines', () => {
  it.each(['', 'a', 'a\n', 'a\nb', 'a\r\nb\r\n', 'a\rb', '\n\n', 'x\r\n\r\ny'])(
    'round-trips %j',
    (t) => {
      expect(splitLines(t).join('')).toBe(t);
    },
  );

  it('keeps terminators on each line', () => {
    expect(splitLines('a\r\nb\nc')).toEqual(['a\r\n', 'b\n', 'c']);
  });
});

describe('diffLines', () => {
  it('returns nothing for identical input', () => {
    expect(diffTexts('a\nb\n', 'a\nb\n')).toEqual([]);
  });

  it('finds a single replaced line', () => {
    const h = diffTexts('a\nb\nc\n', 'a\nB\nc\n');
    expect(h).toEqual([
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, removed: ['b\n'], added: ['B\n'] },
    ]);
  });

  it('handles creation and deletion of whole files', () => {
    expect(stats(diffTexts('', 'a\nb\n'))).toEqual({ added: 2, removed: 0 });
    expect(stats(diffTexts('a\nb\n', ''))).toEqual({ added: 0, removed: 2 });
  });

  it('treats a missing final newline as a change to that line', () => {
    const h = diffTexts('a\nb\n', 'a\nb');
    expect(h).toHaveLength(1);
    expect(h[0]!.removed).toEqual(['b\n']);
    expect(h[0]!.added).toEqual(['b']);
  });

  it('applying every hunk to old yields new, reverting every hunk yields old (fuzz)', () => {
    const rand = rng(42);
    for (let round = 0; round < 300; round++) {
      const a = Array.from({ length: Math.floor(rand() * 30) }, (_, i) => `line ${i % 7}\n`);
      const b = mutate(a, rand);
      const hunks = diffLines(a, b);
      // Apply back-to-front so earlier indices stay valid.
      let applied = [...a];
      for (const h of hunks.toReversed()) applied = applyHunk(applied, h);
      expect(applied.join('')).toBe(b.join(''));
      let reverted = [...b];
      for (const h of hunks.toReversed()) reverted = revertHunk(reverted, h);
      expect(reverted.join('')).toBe(a.join(''));
      // Each hunk alone can be applied/reverted independently.
      for (const h of hunks) {
        const partial = applyHunk(a, h);
        const rest = diffLines(partial, b);
        expect(rest).toHaveLength(hunks.length - 1);
      }
    }
  });

  it('produces a minimal diff for an insertion in a repeated block', () => {
    const a = ['x\n', 'x\n', 'x\n'];
    const b = ['x\n', 'x\n', 'y\n', 'x\n'];
    expect(stats(diffLines(a, b))).toEqual({ added: 1, removed: 0 });
  });

  it('stays bounded on huge rewrites', () => {
    const a = Array.from({ length: 6000 }, (_, i) => `a${i}\n`);
    const b = Array.from({ length: 6000 }, (_, i) => `b${i}\n`);
    const t = performance.now();
    const h = diffLines(a, b);
    expect(performance.now() - t).toBeLessThan(5000);
    expect(stats(h)).toEqual({ added: 6000, removed: 6000 });
  });

  it('diffs a 5k-line file with scattered edits quickly', () => {
    const a = Array.from({ length: 5000 }, (_, i) => `const v${i} = ${i};\n`);
    const b = [...a];
    for (let i = 1; i < 5000; i += 97) b[i] = `const v${i} = ${i * 2};\n`;
    const t = performance.now();
    const h = diffLines(a, b);
    const ms = performance.now() - t;
    expect(h.length).toBe(52);
    expect(ms).toBeLessThan(50);
  });
});

describe('EOL and BOM', () => {
  it('detects CRLF vs LF', () => {
    expect(detectEol('a\r\nb\r\nc\n')).toBe('\r\n');
    expect(detectEol('a\nb')).toBe('\n');
  });

  it('rewrites terminated lines only', () => {
    expect(withEol(['a\n', 'b'], '\r\n')).toEqual(['a\r\n', 'b']);
  });

  it('strips a BOM', () => {
    expect(stripBom('﻿hello')).toBe('hello');
    expect(stripBom('hello')).toBe('hello');
  });
});

describe('hunk helpers', () => {
  it('computes character ranges of the new side', () => {
    const b = splitLines('one\ntwo\nthree\n');
    const [h] = diffTexts('one\n2\nthree\n', 'one\ntwo\nthree\n');
    expect(hunkNewRange(b, h!)).toEqual({ start: 4, end: 8 });
  });

  it('flags whitespace-only hunks', () => {
    const [h] = diffTexts('const a=1\n', 'const a = 1\n');
    expect(isWhitespaceOnly(h!)).toBe(true);
    const [h2] = diffTexts('const a=1\n', 'const a = 2\n');
    expect(isWhitespaceOnly(h2!)).toBe(false);
  });
});
