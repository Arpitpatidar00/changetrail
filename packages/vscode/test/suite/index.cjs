// Runs inside the VS Code extension host. Plain CommonJS, no test framework:
// each test is an async function; the first failure rejects run().
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { existsSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const vscode = require('vscode');

const root = process.env.CHANGETRAIL_IT_ROOT;
const abs = (rel) => path.join(root, rel);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeout = 15000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout)
      throw new Error(`Timed out waiting for ${typeof label === 'function' ? label() : label}`);
    await sleep(100);
  }
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

let api;
const file = (rel) => api.model.fileForUri(vscode.Uri.file(abs(rel)));

/** Runs git in the test project as the user would (no inherited GIT_* variables). */
function git(...args) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
  };
  for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete env[k];
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

test('activates and loads the recorded chat', async () => {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'changetrail');
  assert.ok(ext, 'extension found');
  api = await ext.activate();
  await waitFor(() => api.model.active && api.model.fileStates().length === 4, 'chat files');
  assert.equal(api.model.active.meta.title, 'Improve a.txt and tidy up');
});

test('moves an old recorder.js install to a recorder.cjs that loads', async () => {
  const settingsFile = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
  const target = path.join(process.env.CHANGETRAIL_HOME, 'recorder.cjs');
  const settings = await waitFor(() => {
    const s = JSON.parse(readFileSync(settingsFile, 'utf8'));
    return JSON.stringify(s.hooks).includes('recorder.cjs') ? s : undefined;
  }, 'settings.json hooks moved to recorder.cjs');
  assert.equal(settings.theme, 'dark', 'other settings kept');
  assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, 'lint.sh', 'other hooks kept');
  assert.ok(!JSON.stringify(settings.hooks).includes('recorder.js"'), 'old entries replaced');
  await waitFor(
    () => !existsSync(path.join(process.env.CHANGETRAIL_HOME, 'recorder.js')),
    'old copy removed',
  );
  const command = settings.hooks.Stop[0].hooks[0].command;
  const r = spawnSync(command, [target, '--selftest'], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'ok', `recorder loads under "type": "module": ${r.stderr}`);
});

test('clicking the newest chat follows it and shows its review card', async () => {
  const id = api.model.active.meta.sessionId;
  await vscode.commands.executeCommand('changetrail.selectChat', id, true);
  assert.equal(api.model.pinnedId, undefined, 'newest chat is followed, not pinned');
  assert.equal(api.model.active.meta.sessionId, id);
  assert.equal(api.reviewCard.snapshot().files, 4);
});

test('lists exactly the chat files with correct status and totals', async () => {
  const byPath = Object.fromEntries(api.model.fileStates().map((f) => [f.entry.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ['a.txt', 'gone.txt', 'new.txt', 'w.txt']);
  assert.equal(byPath['a.txt'].status, 'M');
  assert.equal(byPath['new.txt'].status, 'A');
  assert.equal(byPath['gone.txt'].status, 'D');
  assert.deepEqual(byPath['a.txt'].totals, { added: 3, removed: 2 });
  assert.equal(byPath['a.txt'].pending.length, 2);
  assert.ok(!byPath['unrelated.txt'], 'unrelated dirty file is not listed');
  const t = api.model.totals();
  assert.equal(t.toReview, 4);
  assert.equal(api.changes.visibleFiles().length, 4);
  assert.equal(api.scm.listedFiles().length, 4, 'all listed in Source Control');
});

test('shows ✓ Accept | ✕ Reject above every change, nothing else', async () => {
  const doc = await vscode.workspace.openTextDocument(abs('a.txt'));
  await vscode.window.showTextDocument(doc);
  const lenses = await waitFor(async () => {
    const l = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri);
    return l && l.length ? l : undefined;
  }, 'lenses');
  const titles = lenses.map((l) => l.command && l.command.title);
  assert.deepEqual(titles, [
    '$(check) Accept',
    '$(close) Reject',
    '$(check) Accept',
    '$(close) Reject',
  ]);
});

test('review card lists the chat files with their line counts', async () => {
  const s = api.reviewCard.snapshot();
  assert.equal(s.files, 4);
  assert.equal(s.toReview, 4);
  assert.equal(s.title, 'Improve a.txt and tidy up');
  const a = s.rows.find((r) => r.name === 'a.txt');
  assert.deepEqual(
    { added: a.added, removed: a.removed, pending: a.pending, dir: a.dir },
    {
      added: 3,
      removed: 2,
      pending: true,
      dir: '',
    },
  );
  assert.deepEqual(s.rows.map((r) => r.name).sort(), ['a.txt', 'gone.txt', 'new.txt', 'w.txt']);
});

test('opening a file shows the inline diff with the cursor on its first change', async () => {
  await vscode.commands.executeCommand('changetrail.openFile', file('a.txt').uri.toString());
  const tab = await waitFor(() => {
    const t = vscode.window.tabGroups.activeTabGroup.activeTab;
    return t && t.input instanceof vscode.TabInputTextDiff ? t : undefined;
  }, 'diff tab');
  assert.equal(tab.label, 'a.txt (chat changes)');
  assert.equal(tab.input.original.scheme, 'changetrail-base');
  assert.equal(tab.input.modified.fsPath, vscode.Uri.file(abs('a.txt')).fsPath);
  const ed = vscode.window.activeTextEditor;
  assert.equal(ed.document.uri.fsPath, vscode.Uri.file(abs('a.txt')).fsPath);
  assert.equal(ed.selection.active.line, file('a.txt').pending[0].hunk.newStart);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('accept change moves the review base, not the file', async () => {
  const before = readFileSync(abs('a.txt'));
  const f = file('a.txt');
  const first = f.pending[0];
  await vscode.commands.executeCommand(
    'changetrail.acceptChange',
    f.uri.toString(),
    first.id,
    f.liveVersion,
  );
  await waitFor(() => file('a.txt').pending.length === 1, 'one pending left');
  assert.equal(sha256(readFileSync(abs('a.txt'))), sha256(before), 'disk unchanged');
  assert.deepEqual(file('a.txt').totals, { added: 3, removed: 2 }, 'chat totals unchanged');
});

test('reject change restores the original lines (undoable edit + save)', async () => {
  const f = file('a.txt');
  const ph = f.pending[0];
  await vscode.commands.executeCommand(
    'changetrail.rejectChange',
    f.uri.toString(),
    ph.id,
    f.liveVersion,
  );
  await waitFor(() => !readFileSync(abs('a.txt'), 'utf8').includes('extra'), 'reject saved');
  const text = readFileSync(abs('a.txt'), 'utf8');
  assert.ok(text.includes('line 25\nline 26'), 'original restored');
  assert.ok(text.includes('LINE TWO'), 'accepted change kept');
  await waitFor(() => file('a.txt') && file('a.txt').pending.length === 0, 'a.txt reviewed');
  const listed = api.scm.listedFiles().map((p) => path.basename(p));
  assert.deepEqual(
    listed.sort(),
    ['gone.txt', 'new.txt', 'w.txt'],
    'a reviewed file leaves Source Control',
  );
  const review = JSON.parse(
    readFileSync(
      path.join(api.model.active.root.store.session('it-session-1').dir, 'review.json'),
      'utf8',
    ),
  );
  assert.equal(review.rejections.length, 1);
  assert.equal(review.rejections[0].path, 'a.txt');
});

test('reject change keeps CRLF and the BOM', async () => {
  const f = await waitFor(() => file('w.txt'), 'w.txt');
  assert.equal(f.pending.length, 2);
  await vscode.commands.executeCommand(
    'changetrail.rejectChange',
    f.uri.toString(),
    f.pending[1].id,
    f.liveVersion,
  );
  await waitFor(() => readFileSync(abs('w.txt'), 'utf8').includes('nine'), 'w.txt saved');
  const bytes = readFileSync(abs('w.txt'));
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM kept');
  assert.equal(
    bytes.subarray(3).toString(),
    'ONE\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight\r\nnine\r\nten\r\n',
  );
});

test('reject file restores exact bytes (modified, deleted, created)', async () => {
  const original = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix\r\nseven\r\neight\r\nnine\r\nten\r\n'),
  ]);
  assert.equal(await api.review.rejectFile(file('w.txt'), true), true);
  assert.equal(sha256(readFileSync(abs('w.txt'))), sha256(original));

  assert.equal(await api.review.rejectFile(file('gone.txt'), true), true);
  assert.equal(readFileSync(abs('gone.txt'), 'utf8'), 'delete me\n');

  assert.equal(await api.review.rejectFile(file('new.txt'), true), true);
  assert.equal(existsSync(abs('new.txt')), false);

  await waitFor(
    () => api.model.fileStates().length === 1,
    () => `only a.txt left (have: ${api.model.fileStates().map((f) => f.entry.path)})`,
  );
  assert.equal(api.model.fileStates()[0].entry.path, 'a.txt');
});

test('stage accepted changes puts only the chat file, as accepted, in the index', async () => {
  assert.equal(git('diff', '--cached', '--name-only').trim(), '', 'index clean before');
  await vscode.commands.executeCommand('changetrail.stageChat', 'accepted');
  assert.equal(git('diff', '--cached', '--name-only').trim(), 'a.txt');
  const staged = git('show', ':a.txt');
  assert.ok(staged.includes('LINE TWO'), 'accepted change staged');
  assert.ok(!staged.includes('extra'), 'rejected change not staged');
  assert.ok(git('status', '--porcelain').includes('?? unrelated.txt'), 'unrelated file untouched');
});

test('review state survives a reload of the model', async () => {
  await api.model.refresh();
  const f = file('a.txt');
  assert.ok(f, 'a.txt still listed');
  assert.equal(f.pending.length, 0, 'still reviewed after reload');
});

// A later prompt in the same chat, recorded by the real recorder while VS Code runs.
const recorder = path.resolve(__dirname, '../../../../plugin/dist/recorder.cjs');
let toolN = 100;
let promptId = 'p-next';
let sessionId = 'it-session-1';
function hook(event, fields = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: root };
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k];
  const r = spawnSync(process.execPath, [recorder], {
    input: JSON.stringify({
      session_id: sessionId,
      cwd: root,
      prompt_id: promptId,
      hook_event_name: event,
      ...fields,
    }),
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  });
  assert.equal(r.status, 0, `hook ${event}: ${r.stderr}`);
}
function claudeEdit(rel, effect) {
  const id = `toolu_${++toolN}`;
  const input = { file_path: abs(rel) };
  hook('PreToolUse', { tool_name: 'Edit', tool_input: input, tool_use_id: id });
  effect();
  hook('PostToolUse', { tool_name: 'Edit', tool_input: input, tool_use_id: id, tool_response: {} });
}

test('after everything is reviewed the card shows nothing left to review', async () => {
  await waitFor(() => api.model.totals().toReview === 0, 'all reviewed');
  const s = api.reviewCard.snapshot();
  assert.equal(s.toReview, 0);
  assert.deepEqual(s.rows, [], 'reviewed files leave the card');
  assert.equal(s.files, 1, 'the chat totals are kept');
});

test('a new prompt in the same chat shows only its own changes to review', async () => {
  hook('UserPromptSubmit', { prompt: 'Now rename line 10' });
  claudeEdit('a.txt', () =>
    writeFileSync(
      abs('a.txt'),
      readFileSync(abs('a.txt'), 'utf8').replace('line 10\n', 'LINE TEN\n'),
    ),
  );
  claudeEdit('second.txt', () => writeFileSync(abs('second.txt'), 'from prompt two\n'));
  hook('Stop', { last_assistant_message: 'Renamed line 10 and added second.txt.' });

  await waitFor(
    () => file('second.txt') && file('a.txt')?.liveText?.includes('LINE TEN'),
    'prompt two recorded',
  );
  const a = file('a.txt');
  assert.equal(a.pending.length, 1, 'only the new change in a.txt is pending');
  assert.deepEqual(a.pending[0].hunk.added, ['LINE TEN\n']);

  const s = api.reviewCard.snapshot();
  assert.equal(s.toReview, 2);
  assert.deepEqual(
    s.rows.map((r) => [r.name, r.added, r.removed]).sort(),
    [
      ['a.txt', 1, 1],
      ['second.txt', 1, 0],
    ],
    'rows count only the changes still to review',
  );
  assert.deepEqual([s.pendingAdded, s.pendingRemoved], [2, 1]);
});

test('accept all clears the card, and accepted changes stay accepted', async () => {
  await vscode.commands.executeCommand('changetrail.acceptAll');
  await waitFor(() => api.model.totals().toReview === 0, 'accept all');
  assert.deepEqual(api.reviewCard.snapshot().rows, []);
  assert.deepEqual(api.scm.listedFiles(), [], 'nothing listed in Source Control');
  assert.ok(api.scm.inputBox, 'the commit box stays, to commit what was accepted');
  await api.model.refresh();
  assert.equal(api.model.totals().toReview, 0, 'still reviewed after a reload');
  assert.equal(file('a.txt').pending.length, 0);
});

const editA = (from, to) => () =>
  writeFileSync(abs('a.txt'), readFileSync(abs('a.txt'), 'utf8').replace(from, to));
const turnOf = (prompt) => api.model.active.view.turns.find((t) => t.prompt === prompt)?.turn;
const turnGroup = (n) => api.changes.getChildren().find((g) => g.kind === 'group' && g.turn === n);

test('a line Claude deletes is pending, and each prompt lists its own changes', async () => {
  promptId = 'p-3';
  hook('UserPromptSubmit', { prompt: 'Drop line 20, shout line 30' });
  claudeEdit('a.txt', editA('line 20\n', ''));
  claudeEdit('a.txt', editA('line 30\n', 'LINE THIRTY\n'));
  hook('Stop', { last_assistant_message: 'Done.' });
  promptId = 'p-4';
  hook('UserPromptSubmit', { prompt: 'Shout line 5' });
  claudeEdit('a.txt', editA('line 5\n', 'LINE FIVE\n'));
  hook('Stop', { last_assistant_message: 'Done.' });

  await waitFor(
    () => file('a.txt')?.pending.length === 3,
    () => `three changes in a.txt (have ${file('a.txt')?.pending.length})`,
  );
  const [t3, t4] = [turnOf('Drop line 20, shout line 30'), turnOf('Shout line 5')];
  const a = file('a.txt');
  const del = a.pending.find((p) => p.hunk.added.length === 0);
  assert.ok(del, 'the deletion is pending, not hidden as your own edit');
  assert.deepEqual(del.hunk.removed, ['line 20\n']);
  assert.ok(
    del.origins.some((o) => o.kind === 'claude-edit' && o.turn === t3),
    'the deletion is credited to Claude in its prompt',
  );
  assert.deepEqual([...a.pendingTurns].sort(), [t3, t4].sort());
  assert.deepEqual(a.turnStats.get(t3), { added: 1, removed: 2 });
  assert.deepEqual(a.turnStats.get(t4), { added: 1, removed: 1 });

  const g3 = turnGroup(t3);
  const g4 = turnGroup(t4);
  assert.ok(g3 && g4, 'a group per prompt');
  assert.ok(
    g3.files.some((f) => f.entry.path === 'a.txt'),
    'a.txt under the earlier prompt',
  );
  assert.ok(
    g4.files.some((f) => f.entry.path === 'a.txt'),
    'and under the later one',
  );
  assert.equal(api.changes.getTreeItem(g3).contextValue, 'turn-pending');
  const [aIn4] = api.changes.getChildren(g4).filter((n) => n.file.entry.path === 'a.txt');
  assert.match(String(api.changes.getTreeItem(aIn4).description), /^\+1 −1/);
  const g1 = turnGroup(1);
  assert.equal(api.changes.getTreeItem(g1).contextValue, 'turn', 'reviewed prompts stay done');
});

test("accept this prompt's changes leaves the other prompt's pending", async () => {
  const [t3, t4] = [turnOf('Drop line 20, shout line 30'), turnOf('Shout line 5')];
  await vscode.commands.executeCommand('changetrail.acceptInTurn', turnGroup(t3));
  await waitFor(() => file('a.txt').pending.length === 1, 'one change left');
  const a = file('a.txt');
  assert.deepEqual(a.pending[0].hunk.added, ['LINE FIVE\n']);
  assert.deepEqual([...a.pendingTurns], [t4]);
  assert.ok(readFileSync(abs('a.txt'), 'utf8').includes('LINE FIVE'), 'disk unchanged');
});

test('reject all undoes only what is left; accepted changes stay', async () => {
  await api.review.rejectAll(api.model.fileStates(), true);
  await waitFor(() => api.model.totals().toReview === 0, 'nothing left to review');
  const text = readFileSync(abs('a.txt'), 'utf8');
  assert.ok(text.includes('line 5\n') && !text.includes('LINE FIVE'), 'pending change undone');
  assert.ok(text.includes('LINE THIRTY') && !text.includes('line 20\n'), 'accepted prompt kept');
  assert.ok(text.includes('LINE TEN') && text.includes('LINE TWO'), 'earlier accepts kept');
  assert.equal(readFileSync(abs('second.txt'), 'utf8'), 'from prompt two\n', 'accepted file kept');
});

test('a prompt that never reported its end is closed by the next one', async () => {
  promptId = 'p-5';
  hook('UserPromptSubmit', { prompt: 'Start something (interrupted)' });
  promptId = 'p-6';
  hook('UserPromptSubmit', { prompt: 'Edit second.txt and commit it' });
  await waitFor(() => turnOf('Edit second.txt and commit it'), 'next prompt recorded');
  const t = api.model.active.view.turns.find((x) => x.prompt === 'Start something (interrupted)');
  assert.equal(t.interrupted, true);
  assert.ok(t.endedAt, 'it has an end');
});

test('a commit Claude makes during a prompt does not count as reviewed', async () => {
  claudeEdit('second.txt', () => writeFileSync(abs('second.txt'), 'from prompt six\n'));
  git('add', 'second.txt');
  git('commit', '-qm', 'claude commits its own work', '--', 'second.txt');
  hook('Stop', { last_assistant_message: 'Edited and committed second.txt.' });
  await waitFor(() => file('second.txt')?.liveText === 'from prompt six\n', 'prompt recorded');
  await sleep(5500); // One commit check.
  assert.equal(await api.review.syncCommitted(), 0);
  assert.equal(api.model.isPending(file('second.txt')), true, 'still to review');
});

test('a commit you make marks exactly the committed files reviewed', async () => {
  // Accepted from here on: the earlier commit is Claude's, this one is the user's.
  await api.review.acceptFile(file('second.txt'));
  promptId = 'p-7';
  hook('UserPromptSubmit', { prompt: 'Change both files again' });
  claudeEdit('second.txt', () => writeFileSync(abs('second.txt'), 'from prompt seven\n'));
  claudeEdit('a.txt', editA('line 15\n', 'LINE FIFTEEN\n'));
  hook('Stop', { last_assistant_message: 'Changed both.' });
  await waitFor(
    () => api.model.isPending(file('second.txt')) && api.model.isPending(file('a.txt')),
    'both pending',
  );
  await sleep(1100); // Commit times have one-second precision.
  git('add', 'second.txt');
  git('commit', '-qm', 'reviewed second.txt', '--', 'second.txt');
  await waitFor(() => !api.model.isPending(file('second.txt')), 'committed file reviewed');
  assert.equal(api.model.isPending(file('a.txt')), true, 'uncommitted file still to review');
});

test('the numbers everywhere are what is left to review', async () => {
  const t = api.model.totals();
  assert.deepEqual([t.toReview, t.pendingAdded, t.pendingRemoved], [1, 1, 1]);
  assert.match(api.changes.view.description, /^1 to review \+1 −1 · /);
  const s = api.reviewCard.snapshot();
  assert.deepEqual([s.pendingAdded, s.pendingRemoved], [1, 1]);
});

test('stage uses the remembered choice without asking', async () => {
  const cfg = vscode.workspace.getConfiguration('changetrail');
  await cfg.update('stageChanges', 'all', vscode.ConfigurationTarget.Global);
  try {
    git('reset', '-q');
    await vscode.commands.executeCommand('changetrail.stageChat');
    assert.ok(git('show', ':a.txt').includes('LINE FIFTEEN'), 'all changes staged');
  } finally {
    git('reset', '-q');
    await cfg.update('stageChanges', undefined, vscode.ConfigurationTarget.Global);
  }
});

test('the reason you give for a reject is stored with it', async () => {
  const f = file('a.txt');
  assert.equal(await api.review.rejectHunk(f, f.pending[0].id, f.liveVersion), true);
  assert.equal(await api.review.noteLatestRejection('a.txt', ' keep it lowercase '), true);
  const review = api.model.active.root.store.session('it-session-1').review();
  const last = review.rejections.at(-1);
  assert.equal(last.path, 'a.txt');
  assert.equal(last.note, 'keep it lowercase');
  assert.equal(api.model.totals().toReview, 0);
});

test('a chat can be renamed and its recording deleted', async () => {
  const store = api.model.active.root.store;
  store.renameSession('it-session-1', 'My cart work');
  api.workspaces.refresh();
  await waitFor(() => api.model.active.meta.userTitle === 'My cart work', 'renamed');
  sessionId = 'it-session-2';
  promptId = 'q-1';
  hook('UserPromptSubmit', { prompt: 'A throwaway chat' });
  claudeEdit('other.txt', () => writeFileSync(abs('other.txt'), 'scratch\n'));
  hook('Stop', { last_assistant_message: 'Done.' });
  await waitFor(() => api.model.active.meta.sessionId === 'it-session-2', 'new chat followed');
  store.deleteSession('it-session-2');
  api.workspaces.refresh();
  await waitFor(() => api.model.active.meta.sessionId === 'it-session-1', 'back to the first chat');
  assert.ok(existsSync(abs('other.txt')), 'project files untouched');
  assert.equal(api.model.active.meta.userTitle, 'My cart work');
});

test('a refresh reuses files that did not change and recomputes the ones that did', async () => {
  const a = file('a.txt');
  const second = file('second.txt');
  await api.model.refresh();
  assert.equal(file('a.txt').pending, a.pending, 'unchanged file reused');
  writeFileSync(abs('second.txt'), 'edited by hand\n');
  await api.model.refresh();
  assert.notEqual(file('second.txt').pending, second.pending, 'changed file recomputed');
  assert.equal(file('second.txt').liveText, 'edited by hand\n');
});

test('awaiting a refresh that a newer one superseded still returns fresh state', async () => {
  writeFileSync(abs('second.txt'), 'edited again\n');
  const first = api.model.refresh();
  const second = api.model.refresh(); // e.g. a file watcher firing meanwhile
  await first;
  assert.equal(file('second.txt').liveText, 'edited again\n');
  await second;
});

test('reject works right after Claude writes a file that is open in an editor', async () => {
  const doc = await vscode.workspace.openTextDocument(abs('a.txt'));
  await vscode.window.showTextDocument(doc);
  promptId = 'p-8';
  sessionId = 'it-session-1';
  hook('UserPromptSubmit', { prompt: 'Shout line 3' });
  claudeEdit('a.txt', editA('line 3\n', 'LINE THREE\n'));
  hook('Stop', { last_assistant_message: 'Done.' });
  // No wait for the editor to reload: the document may still show the old text.
  await api.model.refresh();
  const f = file('a.txt');
  const ph = f.pending.find((p) => p.hunk.added[0] === 'LINE THREE\n');
  assert.ok(ph, 'the new change is pending');
  assert.equal(await api.review.rejectHunk(f, ph.id, f.liveVersion), true, 'reject applied');
  const text = readFileSync(abs('a.txt'), 'utf8');
  assert.ok(text.includes('line 3\n') && !text.includes('LINE THREE'), 'change undone on disk');
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
});

test('risky changes are flagged as needing attention', async () => {
  writeFileSync(
    abs('cart.test.js'),
    "it('adds', () => {\n  expect(1 + 1).toBe(2);\n  expect(2 + 2).toBe(4);\n});\n",
  );
  promptId = 'p-9';
  sessionId = 'it-session-1';
  hook('UserPromptSubmit', { prompt: 'Make the tests pass' });
  claudeEdit('cart.test.js', () =>
    writeFileSync(abs('cart.test.js'), "it.skip('adds', () => {\n  expect(1 + 1).toBe(2);\n});\n"),
  );
  hook('Stop', { last_assistant_message: 'All tests pass now.' });
  const f = await waitFor(() => file('cart.test.js'), 'cart.test.js recorded');
  assert.deepEqual(
    f.attention.map((a) => a.label),
    ['skips a test', 'removes 1 assertion'],
  );
  const s = api.reviewCard.snapshot();
  assert.equal(s.attention, 1);
  assert.deepEqual(s.rows.find((r) => r.name === 'cart.test.js').attention, [
    'skips a test',
    'removes 1 assertion',
  ]);
  const doc = await vscode.workspace.openTextDocument(abs('cart.test.js'));
  const lenses = await waitFor(async () => {
    const l = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri);
    return l && l.length ? l : undefined;
  }, 'lenses');
  assert.deepEqual(
    lenses.filter((l) => l.command.title.startsWith('$(warning)')).map((l) => l.command.title),
    ['$(warning) skips a test', '$(warning) removes 1 assertion'],
  );
  await api.review.acceptFile(f);
});

test('files changed during a prompt without a tool call are listed as other changes', async () => {
  promptId = 'p-10';
  hook('UserPromptSubmit', { prompt: 'Generate the API client with the MCP tool' });
  claudeEdit('a.txt', editA('line 4\n', 'LINE FOUR\n'));
  writeFileSync(abs('generated.js'), 'export const client = {};\n'); // An MCP tool's write.
  hook('Stop', { last_assistant_message: 'Generated the client.' });
  const g = await waitFor(() => file('generated.js'), 'generated.js listed');
  assert.deepEqual(g.entry.authors, ['external']);
  assert.equal(api.model.isPending(g), true, 'to review, not hidden as your own edit');
  const t = turnOf('Generate the API client with the MCP tool');
  const group = api.changes.getChildren().find((n) => n.kind === 'group' && n.id === `other:${t}`);
  assert.ok(group, 'an "Other changes" group for the prompt');
  assert.deepEqual(
    group.files.map((x) => x.entry.path),
    ['generated.js'],
  );
  assert.ok(
    !turnGroup(t).files.some((x) => x.entry.path === 'generated.js'),
    "not mixed with Claude's changes",
  );
});

test('accepting a file Claude deleted keeps it reviewed', async () => {
  writeFileSync(abs('old-notes.txt'), 'obsolete\n');
  promptId = 'p-11';
  hook('UserPromptSubmit', { prompt: 'Remove the old notes' });
  claudeEdit('old-notes.txt', () => unlinkSync(abs('old-notes.txt')));
  hook('Stop', { last_assistant_message: 'Removed old-notes.txt.' });
  const f = await waitFor(
    () => file('old-notes.txt')?.status === 'D' && file('old-notes.txt'),
    'deletion recorded',
  );
  assert.equal(api.model.isPending(f), true);
  // A refresh already running (e.g. a file watcher) must not bring back the old review.
  const running = api.model.refresh();
  await api.review.acceptFile(f);
  assert.equal(api.model.isPending(file('old-notes.txt')), false, 'reviewed after accept');
  await running;
  assert.equal(api.model.isPending(file('old-notes.txt')), false, 'reviewed after the refresh');
  await api.model.refresh();
  assert.equal(api.model.isPending(file('old-notes.txt')), false, 'still reviewed after reload');
});

async function run() {
  const failures = [];
  for (const t of tests) {
    const start = Date.now();
    try {
      await t.fn();
      console.log(`  ✓ ${t.name} (${Date.now() - start} ms)`);
    } catch (err) {
      console.error(`  ✗ ${t.name}\n    ${err && err.stack ? err.stack : err}`);
      failures.push(t.name);
      break; // Later tests depend on earlier state.
    }
  }
  if (failures.length) throw new Error(`${failures.length} integration test(s) failed`);
}

module.exports = { run };
