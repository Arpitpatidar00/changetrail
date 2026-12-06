import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireLock, LockTimeoutError } from './lock.js';
import { STORE_VERSION, type SessionMeta } from './schema.js';
import { WorkspaceStore } from './store.js';
import { buildView } from './view.js';

let home: string;
let root: string;
let ws: WorkspaceStore;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'changetrail-home-'));
  root = mkdtempSync(path.join(tmpdir(), 'changetrail-root-'));
  ws = new WorkspaceStore(root, { CHANGETRAIL_HOME: home });
  ws.init();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

const meta = (id: string): SessionMeta => ({
  v: STORE_VERSION,
  sessionId: id,
  root,
  source: 'startup',
  startedAt: new Date().toISOString(),
  lastEventAt: new Date().toISOString(),
});

describe('SessionStore', () => {
  it('appends events once per idempotency key', () => {
    const s = ws.session('s1');
    const st = s.loadState();
    expect(s.append(st, { type: 'turn_start', key: 'k1', prompt: 'hi', turn: 1 })).toBeDefined();
    expect(s.append(st, { type: 'turn_start', key: 'k1', prompt: 'hi', turn: 1 })).toBeUndefined();
    s.saveState(st);
    expect(s.readEvents()).toHaveLength(1);
  });

  it('rebuilds state from the log when state.json is missing or stale (kill -9)', () => {
    const s = ws.session('s1');
    const st = s.loadState();
    s.append(st, { type: 'turn_start', key: 'k1', prompt: 'p', turn: 1, promptId: 'p1' });
    s.append(st, {
      type: 'file_change',
      key: 'k2',
      toolUseId: 't1',
      tool: 'Edit',
      author: 'claude-edit',
      path: 'a.txt',
      before: 'b0',
      after: 'b1',
    });
    s.saveState(st);
    // Simulate a crash after appending but before saving state.
    s.append(st, {
      type: 'file_change',
      key: 'k3',
      toolUseId: 't2',
      tool: 'Edit',
      author: 'claude-edit',
      path: 'a.txt',
      before: 'b1',
      after: 'b2',
    });
    const rebuilt = s.loadState();
    expect(rebuilt.seq).toBe(3);
    expect(rebuilt.baseline['a.txt']).toBe('b0');
    expect(rebuilt.lastKnown['a.txt']).toBe('b2');
    expect(rebuilt.promptTurns.p1).toBe(1);
    expect(rebuilt.seen).toContain('k3');
    rmSync(s.stateFile);
    expect(s.loadState().lastKnown['a.txt']).toBe('b2');
  });

  it('survives a torn last line and keeps appending', () => {
    const s = ws.session('s1');
    const st = s.loadState();
    s.append(st, { type: 'turn_start', key: 'k1', prompt: 'p', turn: 1 });
    appendFileSync(s.eventsFile, '{"v":1,"seq":2,"type":"tur'); // torn write
    const st2 = s.loadState();
    s.append(st2, { type: 'turn_end', key: 'k2', turn: 1 });
    const events = s.readEvents();
    expect(events.map((e) => e.type)).toEqual(['turn_start', 'turn_end']);
  });

  it('refuses a store written by a newer version', () => {
    const s = ws.session('s1');
    s.writeMeta(meta('s1'));
    writeFileSync(s.metaFile, JSON.stringify({ ...meta('s1'), v: 99 }));
    expect(() => s.meta()).toThrow(/newer/);
  });
});

describe('WorkspaceStore', () => {
  it('lists sessions newest first and prunes old ones', () => {
    const old = meta('old');
    old.lastEventAt = new Date(Date.now() - 40 * 86_400_000).toISOString();
    ws.session('old').writeMeta(old);
    ws.session('new').writeMeta(meta('new'));
    expect(ws.listSessions().map((m) => m.sessionId)).toEqual(['new', 'old']);
    expect(ws.pruneSessions(30)).toEqual(['old']);
    expect(ws.listSessions().map((m) => m.sessionId)).toEqual(['new']);
  });

  it('keeps referenced blobs alive through gc', () => {
    const sha = ws.git.hashBytes('precious\n');
    const s = ws.session('s1');
    s.writeMeta(meta('s1'));
    const st = s.loadState();
    s.append(st, {
      type: 'file_change',
      key: 'k',
      toolUseId: 't',
      tool: 'Write',
      author: 'claude-edit',
      path: 'x',
      before: null,
      after: sha,
    });
    const orphan = ws.git.hashBytes('orphan\n');
    ws.collectGarbage();
    expect(ws.git.catFile(sha).toString()).toBe('precious\n');
    // Orphans survive only the grace period; they're not referenced.
    expect(ws.git.listRefs('refs/changetrail/')).toEqual(['refs/changetrail/sessions/s1']);
    expect(orphan).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('lock', () => {
  it('excludes a second holder and recovers stale locks', () => {
    const dir = path.join(home, 'l');
    const release = acquireLock(dir);
    expect(() => acquireLock(dir, { timeoutMs: 50 })).toThrow(LockTimeoutError);
    // A stale lock (holder crashed) is broken.
    const r2 = acquireLock(dir, { staleMs: 0, timeoutMs: 1000 });
    r2();
    release(); // idempotent with the lock already gone
    expect(existsSync(dir)).toBe(false);
  });
});

describe('buildView', () => {
  it('folds a rename into one R entry with the original baseline', () => {
    const view = buildView(meta('s'), [
      {
        v: 1,
        seq: 1,
        ts: 't',
        turn: 1,
        type: 'file_change',
        toolUseId: 'a',
        tool: 'Edit',
        author: 'claude-edit',
        path: 'old.ts',
        before: 'b0',
        after: 'b1',
      },
      {
        v: 1,
        seq: 2,
        ts: 't',
        turn: 2,
        type: 'file_change',
        toolUseId: 'b',
        tool: 'Bash',
        author: 'claude-bash',
        path: 'new.ts',
        oldPath: 'old.ts',
        before: 'b1',
        after: 'b1',
        command: 'git mv old.ts new.ts',
      },
    ]);
    expect(view.files).toHaveLength(1);
    expect(view.files[0]).toMatchObject({
      path: 'new.ts',
      oldPath: 'old.ts',
      baseline: 'b0',
      turns: [1, 2],
    });
  });

  it('tracks tasks by id with the latest status', () => {
    const view = buildView(meta('s'), [
      {
        v: 1,
        seq: 1,
        ts: 't',
        turn: 1,
        type: 'task',
        taskId: '1',
        subject: 'Do it',
        status: 'created',
      },
      {
        v: 1,
        seq: 2,
        ts: 't',
        turn: 1,
        type: 'task',
        taskId: '1',
        subject: 'Do it',
        status: 'completed',
      },
    ]);
    expect(view.tasks).toEqual([{ id: '1', subject: 'Do it', status: 'completed', turn: 1 }]);
  });
});
