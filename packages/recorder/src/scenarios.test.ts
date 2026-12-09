import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { toPosix } from '@changetrail/core';
import { Harness } from './harness.js';
import { canSnapshot, idempotencyKey } from './recorder.js';
import { parseHookInput } from './payload.js';

const sha256 = (b: Buffer | null) => (b ? createHash('sha256').update(b).digest('hex') : null);
const harnesses: Harness[] = [];
function setup(opts?: ConstructorParameters<typeof Harness>[0]): Harness {
  const h = new Harness(opts);
  harnesses.push(h);
  return h;
}
afterEach(() => {
  for (const h of harnesses.splice(0)) h.cleanup();
});

/** A repo with 3 committed files and a started chat. */
function project(): Harness {
  const h = setup();
  h.file('a.txt', 'line one\nline two\nline three\n');
  h.file('src/app.ts', 'export const x=1;const y = 2\n');
  h.file('gone.txt', 'delete me\n');
  h.sh('git', ['add', '-A']);
  h.sh('git', ['commit', '-qm', 'init']);
  h.start();
  return h;
}

describe('recorder scenarios', () => {
  it('S1: an Edit is one change with exact hunks', () => {
    const h = project();
    h.prompt('change line two');
    h.edit('a.txt', 'line one\nline 2\nline three\n');
    h.stop('Changed line two.');
    const [f, ...rest] = h.files();
    expect(rest).toHaveLength(0);
    expect(f).toMatchObject({ status: 'M', stats: { added: 1, removed: 1 } });
    expect(f!.hunks[0]).toMatchObject({
      oldStart: 1,
      removed: ['line two\n'],
      added: ['line 2\n'],
    });
    expect(h.view().turns[0]).toMatchObject({
      turn: 1,
      prompt: 'change line two',
      summary: 'Changed line two.',
    });
  });

  it('S2: Write creates a file; its baseline is absent (Reject deletes it)', () => {
    const h = project();
    h.prompt('create');
    h.write('new.txt', 'hello\n');
    const [f] = h.files();
    expect(f).toMatchObject({ status: 'A', stats: { added: 1, removed: 0 } });
    expect(h.baselineBytes('new.txt')).toBeNull();
  });

  it('S3: Write overwriting a file is a modification', () => {
    const h = project();
    h.prompt('overwrite');
    h.write('a.txt', 'brand new\n');
    expect(h.files()[0]).toMatchObject({ status: 'M', stats: { added: 1, removed: 3 } });
  });

  it('S4: NotebookEdit uses notebook_path', () => {
    const h = project();
    h.file('nb.ipynb', '{"cells":[{"source":["print(1)"]}]}\n');
    h.prompt('notebook');
    h.tool('NotebookEdit', 'nb.ipynb', () =>
      h.file('nb.ipynb', '{"cells":[{"source":["print(2)"]}]}\n'),
    );
    expect(h.files().map((f) => f.entry.path)).toEqual(['nb.ipynb']);
  });

  it('S5: a formatter over a folder records N claude-bash changes marked formatting', () => {
    const h = project();
    h.file('src/b.ts', 'const b=1\n');
    h.prompt('format');
    h.bash('npx prettier --write src', () => {
      h.file('src/app.ts', 'export const x = 1;\nconst y = 2;\n');
      h.file('src/b.ts', 'const b = 1;\n');
    });
    const files = h.files();
    expect(files.map((f) => f.entry.path).toSorted()).toEqual(['src/app.ts', 'src/b.ts']);
    for (const f of files) {
      expect(f.entry.authors).toEqual(['claude-bash']);
      expect(f.entry.formatterOnly).toBe(true);
      expect(f.entry.changes[0]!.command).toBe('npx prettier --write src');
    }
    // b.ts was untracked before the chat but existed: its baseline is its prior content.
    expect(h.baselineBytes('src/b.ts')!.toString()).toBe('const b=1\n');
  });

  it('S6: Bash rm is a deletion and the baseline restores it byte-exact', () => {
    const h = project();
    const before = sha256(h.read('gone.txt'));
    h.prompt('remove');
    h.bash('rm gone.txt', () => unlinkSync(h.file('gone.txt')));
    expect(h.files()[0]).toMatchObject({ status: 'D' });
    expect(sha256(h.baselineBytes('gone.txt'))).toBe(before);
  });

  it('S7: git mv is a rename', () => {
    const h = project();
    h.prompt('move');
    h.bash('git mv a.txt moved.txt', () => h.sh('git', ['mv', 'a.txt', 'moved.txt']));
    const [f, ...rest] = h.files();
    expect(rest).toHaveLength(0);
    expect(f).toMatchObject({ status: 'R', entry: { path: 'moved.txt', oldPath: 'a.txt' } });
  });

  it('S8: your edit between turns is recorded as drift by the user', () => {
    const h = project();
    h.prompt('t1');
    h.edit('a.txt', 'line one\nline 2\nline three\n');
    h.stop();
    h.file('a.txt', 'line one\nline 2\nline three\nmine\n'); // you type
    h.prompt('t2');
    h.edit('a.txt', 'LINE ONE\nline 2\nline three\nmine\n');
    const drift = h.view().files[0]!.drifts;
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ author: 'user', path: 'a.txt' });
  });

  it('S8b: drift is detected before a Bash command too', () => {
    const h = project();
    h.prompt('t1');
    h.edit('a.txt', 'x\n');
    h.file('a.txt', 'x\ny\n');
    h.bash('npm run build', () => undefined);
    expect(h.view().files[0]!.drifts).toHaveLength(1);
  });

  it('S9: your typing during a long Bash command is attributed to Bash (documented limit)', () => {
    const h = project();
    h.prompt('t');
    h.bash('npm run codegen', () => h.file('a.txt', 'typed by you while bash ran\n'));
    expect(h.files()[0]!.entry.authors).toEqual(['claude-bash']);
  });

  it('S10: two chats on the same file keep separate baselines and label other-chat drift', () => {
    const h = project();
    const other = h.fork('other-session');
    other.start();
    h.prompt('mine');
    h.edit('a.txt', 'A\n');
    other.prompt('theirs');
    other.edit('a.txt', 'B\n');
    h.prompt('again');
    h.edit('a.txt', 'C\n');
    expect(h.baselineBytes('a.txt')!.toString()).toBe('line one\nline two\nline three\n');
    expect(other.baselineBytes('a.txt')!.toString()).toBe('A\n');
    const drift = h.view().files[0]!.drifts[0];
    expect(drift).toMatchObject({ author: 'other-chat', otherSession: 'other-session' });
  });

  it('S10b: files changed outside tool calls during a prompt are listed as other changes', () => {
    const h = project();
    h.file('dirty-before.txt', 'was already here\n'); // Not this prompt's.
    h.prompt('use the codegen MCP tool');
    h.edit('a.txt', 'edited by Claude\n');
    h.file('src/generated.ts', 'export const gen = 1;\n'); // e.g. an MCP tool.
    h.stop('Done.');
    const byPath = Object.fromEntries(h.view().files.map((f) => [f.path, f]));
    expect(byPath['a.txt']!.authors).toEqual(['claude-edit']);
    expect(byPath['src/generated.ts']).toMatchObject({ authors: ['external'], turns: [1] });
    expect(byPath['src/generated.ts']!.changes[0]).toMatchObject({ before: null, tool: 'Other' });
    expect(byPath['dirty-before.txt']).toBeUndefined();
  });

  it('S10c: an interrupted prompt is checked when the next one starts', () => {
    const h = project();
    h.prompt('first, then interrupted');
    h.file('late.txt', 'written while the prompt ran\n');
    h.prompt('second');
    h.stop('Done.');
    const late = h.view().files.find((f) => f.path === 'late.txt');
    expect(late).toMatchObject({ authors: ['external'], turns: [1] });
  });

  it('S10d: another chat writing a file this chat changed stays drift, not an other change', () => {
    const h = project();
    const other = h.fork('other-session');
    other.start();
    h.prompt('mine');
    h.edit('a.txt', 'A\n');
    other.prompt('theirs');
    other.edit('src/app.ts', 'theirs\n');
    h.stop('Done.');
    const files = h.view().files.map((f) => f.path);
    expect(files).toEqual(['a.txt']);
  });

  it('S11: subagent edits carry the agent type', () => {
    const h = project();
    h.prompt('delegate');
    h.edit('a.txt', 'from agent\n', { agent_id: 'a1', agent_type: 'general-purpose' });
    expect(h.view().files[0]!.agentTypes).toEqual(['general-purpose']);
  });

  it('S12: a rewind back to the original leaves no net change', () => {
    const h = project();
    h.prompt('t');
    h.edit('a.txt', 'changed\n');
    h.file('a.txt', 'line one\nline two\nline three\n'); // checkpoint rewind
    expect(h.files()).toHaveLength(0);
  });

  it('S13: secret, binary and large files are listed without storing content', () => {
    const h = project();
    h.prompt('t');
    h.write('.env', 'API_KEY=super-secret\n');
    h.write('img.bin', Buffer.from([0, 1, 2, 3, 0, 5]));
    h.write('big.txt', 'x'.repeat(6 * 1024 * 1024));
    const byPath = new Map(h.view().files.map((f) => [f.path, f]));
    expect(byPath.get('.env')!.content).toBe('secret');
    expect(byPath.get('img.bin')!.content).toBe('binary');
    expect(byPath.get('big.txt')!.content).toBe('too-large');
    const stored = h.ws.git.catFile(byPath.get('.env')!.lastAfter!).toString();
    expect(stored).toContain('content not stored (secret)');
    expect(stored).not.toContain('super-secret');
    // A Bash command touching the secret file must not snapshot it either.
    h.bash('echo X >> .env', () => h.file('.env', 'API_KEY=super-secret\nX\n'));
    const objects = h.ws.git.run(['cat-file', '--batch-all-objects', '--batch']).toString();
    expect(objects).not.toContain('super-secret');
  });

  it('S14: CRLF + BOM bytes round-trip exactly', () => {
    const h = setup();
    const original = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('a\r\nb\r\nc\r\n'),
    ]);
    h.file('w.txt', original);
    h.sh('git', ['add', '-A']);
    h.sh('git', ['commit', '-qm', 'init']);
    h.start();
    h.prompt('t');
    h.edit(
      'w.txt',
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('a\r\nB\r\nc\r\n')]),
    );
    expect(sha256(h.baselineBytes('w.txt'))).toBe(sha256(original));
    const [f] = h.files();
    expect(f!.stats).toEqual({ added: 1, removed: 1 });
  });

  it('S14b: .gitattributes filters do not alter stored bytes', () => {
    const h = setup();
    h.file('.gitattributes', '* text=auto eol=lf\n');
    const crlf = Buffer.from('x\r\ny\r\n');
    h.file('c.txt', crlf);
    h.start();
    h.prompt('t');
    h.bash('touch other', () => h.file('c.txt', 'x\r\nY\r\n'));
    expect(sha256(h.baselineBytes('c.txt'))).toBe(sha256(crlf));
  });

  it('S15: a failed Bash command still records its changes', () => {
    const h = project();
    h.prompt('t');
    h.bash(
      'false && echo x ; echo partial > partial.txt ; exit 3',
      () => h.file('partial.txt', 'partial\n'),
      { fail: true },
    );
    const [f] = h.view().files;
    expect(f).toMatchObject({ path: 'partial.txt' });
    expect(f!.changes[0]!.flags?.failed).toBe(true);
  });

  it('S16: background Bash is captured up to the tool return', () => {
    const h = project();
    h.prompt('t');
    h.bash('npm run dev &', () => h.file('early.txt', 'written before return\n'), {
      extra: { tool_input: { command: 'npm run dev', run_in_background: true } },
    });
    h.file('late.txt', 'written after return\n');
    expect(h.files().map((f) => f.entry.path)).toEqual(['early.txt']);
  });

  it('S17: resume keeps the chat; clear starts a new one', () => {
    const h = project();
    h.prompt('t1');
    h.edit('a.txt', 'x\n');
    h.start('resume');
    h.prompt('t2');
    h.edit('src/app.ts', 'y\n');
    expect(h.view().files).toHaveLength(2);
    expect(h.view().turns.map((t) => t.turn)).toEqual([1, 2]);
    const cleared = h.fork('cleared-session');
    cleared.start('clear');
    expect(cleared.view().files).toHaveLength(0);
    expect(cleared.ws.session('cleared-session').meta()!.source).toBe('clear');
  });

  it('S18: works in a non-git folder', () => {
    const h = setup({ git: false });
    h.file('notes.md', '# hi\n');
    h.start();
    h.prompt('t');
    h.edit('notes.md', '# hello\n');
    h.bash('touch made.txt', () => h.file('made.txt', ''));
    expect(
      h
        .files()
        .map((f) => f.entry.path)
        .toSorted(),
    ).toEqual(['made.txt', 'notes.md']);
  });

  it('S19: duplicate deliveries (plugin + settings hooks) are recorded once', () => {
    const h = project();
    h.prompt('t');
    h.prompt('t', h.promptId); // duplicate UserPromptSubmit
    const id = 'toolu_dup';
    const input = { file_path: h.file('a.txt') };
    h.hook('PreToolUse', { tool_name: 'Edit', tool_input: input, tool_use_id: id });
    h.hook('PreToolUse', { tool_name: 'Edit', tool_input: input, tool_use_id: id });
    h.file('a.txt', 'changed\n');
    h.hook('PostToolUse', {
      tool_name: 'Edit',
      tool_input: input,
      tool_use_id: id,
      tool_response: {},
    });
    h.hook('PostToolUse', {
      tool_name: 'Edit',
      tool_input: input,
      tool_use_id: id,
      tool_response: {},
    });
    h.stop('x');
    h.stop('x');
    const events = h.ws.session(h.sessionId).readEvents();
    expect(events.map((e) => e.type)).toEqual(['turn_start', 'file_change', 'turn_end']);
  });
});

describe('recorder behaviour', () => {
  it('read-only commands take no snapshot', () => {
    const h = project();
    h.prompt('t');
    h.bash('git status && ls', () => h.file('sneaky.txt', 'not attributed'));
    expect(h.files()).toHaveLength(0);
    expect(existsSync(h.ws.pendingDir) ? readdirSync(h.ws.pendingDir) : []).toEqual([]);
  });

  it('a chat diff excludes unrelated working-tree changes', () => {
    const h = project();
    for (let i = 0; i < 50; i++) h.file(`noise/${i}.txt`, `noise ${i}\n`); // 50 unrelated changes
    h.prompt('t');
    h.edit('a.txt', 'only me\n');
    expect(h.files().map((f) => f.entry.path)).toEqual(['a.txt']);
  });

  it('later edits keep the first-touch baseline', () => {
    const h = project();
    h.prompt('t');
    h.edit('a.txt', 'v1\n');
    h.edit('a.txt', 'v2\n');
    h.prompt('t2');
    h.edit('a.txt', 'v3\n');
    expect(h.baselineBytes('a.txt')!.toString()).toBe('line one\nline two\nline three\n');
    expect(h.view().files[0]!.turns).toEqual([1, 2]);
  });

  it('falls back to tool_response.originalFile when Pre was missed', () => {
    const h = project();
    h.prompt('t');
    h.file('a.txt', 'after\n');
    h.hook('PostToolUse', {
      tool_name: 'Edit',
      tool_input: { file_path: h.file('a.txt') },
      tool_use_id: 'toolu_nopre',
      tool_response: { originalFile: 'line one\nline two\nline three\n' },
    });
    expect(h.baselineBytes('a.txt')!.toString()).toBe('line one\nline two\nline three\n');
  });

  it('records TodoWrite and TaskCreated/TaskCompleted as tasks', () => {
    const h = project();
    h.prompt('t');
    h.hook('PostToolUse', {
      tool_name: 'TodoWrite',
      tool_use_id: 'toolu_todo1',
      tool_input: {},
      tool_response: {
        oldTodos: [],
        newTodos: [{ content: 'Write tests', status: 'in_progress' }],
      },
    });
    h.hook('PostToolUse', {
      tool_name: 'TodoWrite',
      tool_use_id: 'toolu_todo2',
      tool_input: {},
      tool_response: {
        oldTodos: [{ content: 'Write tests', status: 'in_progress' }],
        newTodos: [{ content: 'Write tests', status: 'completed' }],
      },
    });
    h.hook('TaskCreated', { task_id: '7', task_subject: 'Ship it' });
    h.hook('TaskCompleted', { task_id: '7', task_subject: 'Ship it' });
    expect(h.view().tasks.map((t) => [t.subject, t.status])).toEqual([
      ['Write tests', 'completed'],
      ['Ship it', 'completed'],
    ]);
  });

  it('sets the session title from the first prompt and records turn durations', () => {
    const h = project();
    h.prompt('Redesign the storage overview page please');
    h.stop();
    h.prompt('second');
    const s = h.ws.session(h.sessionId);
    expect(s.meta()!.title).toBe('Redesign the storage overview page please');
    expect(h.view().turns[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('respects storePrompts: false and pause', () => {
    const h = project();
    h.ws.writeConfig({ v: 1, storePrompts: false });
    h.prompt('secret plan');
    expect(h.view().turns[0]!.prompt).toBe('');
    h.ws.writeConfig({ v: 1, paused: true });
    h.edit('a.txt', 'paused\n');
    expect(h.view().files).toHaveLength(0);
  });

  it('injects reject notes once when enabled', () => {
    const h = project();
    h.ws.writeConfig({ v: 1, injectRejectNotes: true });
    h.prompt('t1');
    h.edit('a.txt', 'x\n');
    const s = h.ws.session(h.sessionId);
    s.writeReview({
      v: 1,
      files: {},
      rejections: [{ ts: 'now', path: 'a.txt', startLine: 40, removed: 'a\nb\n', restored: 'c\n' }],
    });
    const out = h.prompt('t2').stdout!;
    const parsed = JSON.parse(out) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(parsed.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(parsed.hookSpecificOutput.additionalContext).toContain(
      'reverted the change to a.txt, lines 40–41',
    );
    expect(h.prompt('t3').stdout).toBeUndefined();
  });

  it('prints nothing by default', () => {
    const h = project();
    expect(h.prompt('t').stdout).toBeUndefined();
  });

  it('records paths outside the workspace as absolute', () => {
    const h = project();
    const outside = setup({ git: false });
    outside.file('o.txt', 'o\n');
    h.prompt('t');
    const abs = outside.file('o.txt');
    h.hook('PreToolUse', {
      tool_name: 'Edit',
      tool_input: { file_path: abs },
      tool_use_id: 'toolu_out',
    });
    outside.file('o.txt', 'O\n');
    h.hook('PostToolUse', {
      tool_name: 'Edit',
      tool_input: { file_path: abs },
      tool_use_id: 'toolu_out',
      tool_response: {},
    });
    // The store keeps paths outside the workspace as absolute POSIX (C:/… on Windows).
    expect(h.view().files[0]!.path).toBe(toPosix(path.join(outside.root, 'o.txt')));
  });

  it('never writes to the project .git', () => {
    const h = project();
    const before = h.sh('git', ['status', '--porcelain']);
    const head = h.sh('git', ['rev-parse', 'HEAD']);
    h.prompt('t');
    h.edit('a.txt', 'x\n');
    h.bash('touch z', () => h.file('z', ''));
    expect(h.sh('git', ['rev-parse', 'HEAD'])).toBe(head);
    // Only our own edits show up; nothing was staged in the real index.
    expect(h.sh('git', ['diff', '--cached', '--name-only'])).toBe('');
    expect(before).toBe('');
  });

  it('survives a deleted state file mid-session', () => {
    const h = project();
    h.prompt('t');
    h.edit('a.txt', 'v1\n');
    rmSync(h.ws.session(h.sessionId).stateFile);
    h.edit('a.txt', 'v2\n');
    expect(h.view().files[0]!.changes).toHaveLength(2);
    expect(h.baselineBytes('a.txt')!.toString()).toBe('line one\nline two\nline three\n');
  });

  it('never snapshots a home directory', () => {
    expect(canSnapshot(homedir())).toBe(false);
    expect(canSnapshot('/')).toBe(false);
  });

  it('builds stable idempotency keys', () => {
    const p = parseHookInput(
      JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', tool_use_id: 't1' }),
    )!;
    expect(idempotencyKey(p)).toBe('PreToolUse:t1');
  });
});
