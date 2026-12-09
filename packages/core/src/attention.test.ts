import { describe, expect, it } from 'vitest';
import { fileAttention, hunkAttention, isTestPath, mergeAttention } from './attention.js';
import { diffTexts } from './diff.js';

const labels = (p: string, before: string, after: string) =>
  diffTexts(before, after).flatMap((h) => hunkAttention(p, h).map((a) => a.label));

const l = (p: string, d?: boolean) => fileAttention(p, d).map((a) => a.label);

describe('needs attention', () => {
  it('knows test files across languages', () => {
    for (const p of [
      'src/cart.test.ts',
      'src/__tests__/cart.ts',
      'tests/test_cart.py',
      'pkg/cart_test.go',
      'app/src/test/java/CartTest.java',
      'spec/models/cart_spec.rb',
    ])
      expect(isTestPath(p), p).toBe(true);
    for (const p of ['src/cart.ts', 'src/testing-utils.ts', 'docs/latest.md'])
      expect(isTestPath(p), p).toBe(false);
  });

  it('flags removed assertions and skipped tests', () => {
    expect(
      labels(
        'src/cart.test.ts',
        "it('adds', () => {\n  expect(add(1, 2)).toBe(3);\n  expect(add(0, 0)).toBe(0);\n});\n",
        "it.skip('adds', () => {\n});\n",
      ),
    ).toEqual(['skips a test', 'removes 2 assertions']);
  });

  it('flags any edit to existing test lines, but not new tests', () => {
    expect(labels('a.test.ts', 'x\n', 'y\n')).toEqual(['edits a test']);
    expect(labels('a.test.ts', 'x\n', "x\nit('new', () => expect(1).toBe(1));\n")).toEqual([]);
  });

  it('flags silenced checks and leftovers only when added', () => {
    expect(
      labels(
        'src/a.ts',
        'const a = 1;\n',
        '// eslint-disable-next-line\nconst a = x as any; // @ts-ignore\nconsole.log(a); // TODO\n',
      ),
    ).toEqual([
      'adds eslint-disable',
      'adds @ts-ignore',
      'adds as any',
      'leaves TODO',
      'leaves console.log',
    ]);
    // Removing them is good, not a flag.
    expect(labels('src/a.ts', 'console.log(a); // TODO\n', 'log(a);\n')).toEqual([]);
    // Docs talk about TODOs.
    expect(labels('README.md', 'a\n', 'TODO: write docs\n')).toEqual([]);
    expect(labels('app.py', 'x = f()\n', 'x = f()  # type: ignore\n')).toEqual([
      'adds type: ignore',
    ]);
  });

  it('flags dependency changes in package.json, not other fields', () => {
    expect(labels('package.json', '{\n  "a": "^1.0.0"\n}\n', '{\n  "a": "^2.0.0"\n}\n')).toEqual([
      'changes dependencies',
    ]);
    expect(labels('package.json', '{\n  "name": "x"\n}\n', '{\n  "name": "y"\n}\n')).toEqual([]);
  });

  it('flags large deletions', () => {
    const big = Array.from({ length: 60 }, (_, i) => `line ${i}\n`).join('');
    expect(labels('src/a.ts', `${big}end\n`, 'end\n')).toEqual(['deletes 60 lines']);
    expect(labels('src/a.ts', 'a\nb\nc\n', 'c\n')).toEqual([]);
  });

  it('flags sensitive files by path', () => {
    expect(l('pnpm-lock.yaml')).toEqual(['changes a lockfile']);
    expect(l('backend/requirements.txt')).toEqual(['changes dependencies']);
    expect(l('.github/workflows/ci.yml')).toEqual(['changes CI']);
    expect(l('Dockerfile')).toEqual(['changes Docker setup']);
    expect(l('db/migrate/20260101_add_users.rb')).toEqual(['changes a database migration']);
    expect(l('src/cart.test.ts', true)).toEqual(['deletes a test file']);
    expect(l('src/cart.ts')).toEqual([]);
  });

  it('merges a file’s flags without repeats or a vague "edits a test"', () => {
    const merged = mergeAttention([
      { kind: 'test', label: 'edits a test' },
      { kind: 'test', label: 'skips a test' },
      { kind: 'leftover', label: 'leaves TODO' },
      { kind: 'leftover', label: 'leaves TODO' },
    ]);
    expect(merged.map((a) => a.label)).toEqual(['skips a test', 'leaves TODO']);
    expect(mergeAttention([{ kind: 'test', label: 'edits a test' }])).toHaveLength(1);
  });
});
