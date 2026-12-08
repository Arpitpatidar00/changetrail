import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanGitEnv } from './git.js';
import { gitBlobIds, headBlobIds, headCommit, stageChatChanges, stagedPaths } from './stage.js';

let root: string;
const git = (...args: string[]) =>
  spawnSync('git', args, {
    cwd: root,
    env: {
      ...cleanGitEnv(),
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
    encoding: 'utf8',
  }).stdout;
const write = (p: string, t: string) => writeFileSync(path.join(root, p), t);
const staged = (p: string) => git('show', `:${p}`);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'changetrail-stage-'));
  git('init', '-q');
  write('a.txt', 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('stageChatChanges', () => {
  it("stages only the chat's hunks and leaves your own edits unstaged", () => {
    // You edited line 8 before the chat; Claude then edited line 1.
    const base = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT (mine)\n';
    const live = 'ONE (claude)\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT (mine)\n';
    write('a.txt', live);
    const r = stageChatChanges(root, [{ path: 'a.txt', baseText: base, targetText: live }]);
    expect(r).toEqual({ patched: ['a.txt'], whole: [], failed: [] });
    expect(staged('a.txt')).toBe('ONE (claude)\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n');
  });

  it('stages new and deleted files', () => {
    write('new.txt', 'hello\n');
    rmSync(path.join(root, 'a.txt'));
    const r = stageChatChanges(root, [
      { path: 'new.txt', baseText: null, targetText: 'hello\n' },
      {
        path: 'a.txt',
        baseText: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n',
        targetText: null,
      },
    ]);
    expect(r.failed).toEqual([]);
    expect(stagedPaths(root).sort()).toEqual(['a.txt', 'new.txt']);
  });

  it('falls back to whole-file staging when the index moved on', () => {
    write('a.txt', 'totally\ndifferent\n');
    git('add', 'a.txt');
    const r = stageChatChanges(root, [
      { path: 'a.txt', baseText: 'unrelated base\n', targetText: 'claude version\n' },
    ]);
    expect(r.whole).toEqual(['a.txt']);
    expect(staged('a.txt')).toBe('claude version\n');
    expect(git('ls-files', '-u')).toBe('');
  });

  it('stages accepted content that differs from disk', () => {
    write('a.txt', 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\nEIGHT\n');
    const accepted = 'ONE\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n';
    stageChatChanges(root, [
      {
        path: 'a.txt',
        baseText: 'one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n',
        targetText: accepted,
      },
    ]);
    expect(staged('a.txt')).toBe(accepted);
  });
});

describe('commit detection (read-only)', () => {
  it('gitBlobIds matches the ids git stores, including the LF form of CRLF text', () => {
    write('crlf.txt', 'a\r\nb\r\n');
    write('lf.txt', 'a\nb\n');
    const raw = git('hash-object', '--no-filters', 'crlf.txt').trim();
    const lf = git('hash-object', '--no-filters', 'lf.txt').trim();
    expect(gitBlobIds(Buffer.from('a\r\nb\r\n'))).toEqual([raw, lf]);
    expect(gitBlobIds(Buffer.from('a\nb\n'))).toEqual([lf]);
  });

  it('headBlobIds reads HEAD ids for the given paths only', () => {
    write('b c.txt', 'spaced\n');
    write('[x].txt', 'brackets\n');
    git('add', '-A');
    git('commit', '-qm', 'more');
    const ids = headBlobIds(root, ['a.txt', 'b c.txt', '[x].txt', 'missing.txt']);
    expect(ids.get('a.txt')).toBe(git('rev-parse', 'HEAD:a.txt').trim());
    expect(ids.get('b c.txt')).toBe(git('rev-parse', 'HEAD:b c.txt').trim());
    expect(ids.get('[x].txt')).toBe(git('rev-parse', 'HEAD:[x].txt').trim());
    expect(ids.has('missing.txt')).toBe(false);
    expect(gitBlobIds(Buffer.from('one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n'))).toContain(
      ids.get('a.txt'),
    );
  });

  it('headCommit gives the HEAD id and time', () => {
    const h = headCommit(root);
    expect(h?.id).toBe(git('rev-parse', 'HEAD').trim());
    expect(Math.abs(Date.now() - h!.time.getTime())).toBeLessThan(60_000);
  });

  it('a repository without commits has no HEAD', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'changetrail-empty-'));
    spawnSync('git', ['init', '-q'], { cwd: empty, env: cleanGitEnv() });
    expect(headCommit(empty)).toBeUndefined();
    expect(headBlobIds(empty, ['a.txt']).size).toBe(0);
    rmSync(empty, { recursive: true, force: true });
  });
});
