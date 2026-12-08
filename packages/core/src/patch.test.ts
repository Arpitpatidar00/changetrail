import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanGitEnv } from './git.js';
import { unifiedPatch } from './patch.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Applies the patch with real `git apply` and returns the resulting bytes. */
function gitApply(oldText: string | null, newText: string | null, file = 'f.txt'): string | null {
  const dir = mkdtempSync(path.join(tmpdir(), 'changetrail-patch-'));
  dirs.push(dir);
  const env = cleanGitEnv();
  spawnSync('git', ['init', '-q'], { cwd: dir, env });
  if (oldText !== null) writeFileSync(path.join(dir, file), oldText);
  const patch = unifiedPatch(file, oldText, newText);
  writeFileSync(path.join(dir, 'p.diff'), patch);
  // core.autocrlf (on by default on Windows) would turn LF into CRLF on apply.
  const r = spawnSync(
    'git',
    ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', 'p.diff'],
    {
      cwd: dir,
      env,
      encoding: 'utf8',
    },
  );
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  try {
    return readFileSync(path.join(dir, file), 'utf8');
  } catch {
    return null;
  }
}

describe('unifiedPatch', () => {
  it.each([
    ['modify', 'a\nb\nc\nd\ne\nf\ng\nh\n', 'a\nB\nc\nd\ne\nf\nG\nh\n'],
    [
      'far apart hunks',
      Array.from({ length: 40 }, (_, i) => `l${i}\n`).join(''),
      Array.from({ length: 40 }, (_, i) => (i === 2 || i === 30 ? `X${i}\n` : `l${i}\n`)).join(''),
    ],
    ['no trailing newline (old)', 'a\nb', 'a\nb\nc\n'],
    ['no trailing newline (new)', 'a\nb\n', 'a\nB'],
    ['CRLF', 'a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n'],
    ['to empty', 'a\n', ''],
  ])('%s applies with git apply', (_name, oldText, newText) => {
    expect(gitApply(oldText, newText)).toBe(newText);
  });

  it('creates a new file', () => {
    expect(gitApply(null, 'hello\nworld\n')).toBe('hello\nworld\n');
  });

  it('deletes a file', () => {
    expect(gitApply('bye\n', null)).toBeNull();
  });

  it('returns empty for no change', () => {
    expect(unifiedPatch('x', 'same\n', 'same\n')).toBe('');
  });

  it('applies to paths with spaces and quotes', () => {
    expect(gitApply('x\n', 'y\n', 'a b.txt')).toBe('y\n');
    // Windows does not allow " in file names.
    if (process.platform !== 'win32') expect(gitApply('x\n', 'y\n', 'we"ird.txt')).toBe('y\n');
  });
});
