import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  absolutePath,
  classifyFile,
  gitToplevel,
  isOutsideWorkspace,
  isReadOnlyCommand,
  normalizeToolPath,
  projectGit,
  readJson,
  safeId,
  safeRealpath,
  STORE_VERSION,
  truncate,
  WorkspaceStore,
  writeJsonAtomic,
  type Blob,
  type ContentFlag,
  type DriftAuthor,
  type SessionMeta,
  type SessionSource,
  type SessionState,
  type SessionStore,
} from '@changetrail/core';
import {
  FILE_TOOLS,
  SHELL_TOOLS,
  originalFileFromResponse,
  todoChanges,
  toolCommand,
  toolFilePath,
  type HookInput,
} from './payload.js';

export const PROMPT_LIMIT = 2_000;
export const SUMMARY_LIMIT = 4_000;
export const COMMAND_LIMIT = 300;
export const PENDING_TTL_MS = 10 * 60_000;
const REJECT_NOTES_LIMIT = 2_000;

export interface RecorderEnv {
  env: NodeJS.ProcessEnv;
  /** Starts the detached warm-up process; injectable for tests. */
  spawnWarmup?: (root: string) => void;
  now?: () => Date;
}

interface PendingFile {
  kind: 'file';
  path: string;
  before: Blob;
  flag?: ContentFlag;
  ts: string;
}

interface PendingShell {
  kind: 'shell';
  treeBefore: string;
  ts: string;
}

type Pending = PendingFile | PendingShell;

interface Ctx {
  input: HookInput;
  ws: WorkspaceStore;
  session: SessionStore;
  state: SessionState;
  meta: SessionMeta;
  now: Date;
  turn: number;
}

/** Hook stdout: only the opt-in reject notes are ever printed. */
export interface HandleResult {
  stdout?: string;
}

/** The project root: git toplevel of the project dir, else the dir itself. */
export function resolveRoot(input: HookInput, env: NodeJS.ProcessEnv): string {
  const base = env.CLAUDE_PROJECT_DIR?.trim() || input.cwd || process.cwd();
  return safeRealpath(gitToplevel(base) ?? base);
}

/** Snapshotting a home directory or `/` would scan the whole disk. */
export function canSnapshot(root: string): boolean {
  const r = safeRealpath(root);
  return r !== safeRealpath(homedir()) && r !== path.parse(r).root;
}

export function idempotencyKey(input: HookInput): string {
  const id = input.toolUseId ?? input.promptId ?? input.sessionId;
  switch (input.event) {
    case 'Stop':
      return `Stop:${id}:${hash(input.lastAssistantMessage ?? '')}`;
    case 'TaskCreated':
    case 'TaskCompleted':
      return `${input.event}:${input.taskId ?? hash(input.taskSubject ?? '')}`;
    case 'UserPromptSubmit':
      return `UserPromptSubmit:${input.promptId ?? hash(input.prompt ?? '')}`;
    default:
      return `${input.event}:${id}`;
  }
}

function hash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 12);
}

/** Entry point for one hook delivery. Throws only on programmer error; caller fails open. */
export function handle(input: HookInput, renv: RecorderEnv): HandleResult {
  const root = resolveRoot(input, renv.env);
  const ws = new WorkspaceStore(root, renv.env);
  ws.init();
  const config = ws.config();
  if (config.paused) return {};

  const isEnd = input.event === 'SessionEnd';
  const release = ws.acquire({ timeoutMs: isEnd ? 1_200 : 25_000 });
  let result: HandleResult = {};
  let spawnWarmup = false;
  try {
    const session = ws.session(input.sessionId);
    const state = session.loadState();
    const now = renv.now?.() ?? new Date();
    const meta = session.meta() ?? newMeta(input, root, now);
    const key = idempotencyKey(input);
    const ctx: Ctx = {
      input,
      ws,
      session,
      state,
      meta,
      now,
      turn: (input.promptId && state.promptTurns[input.promptId]) || state.turn,
    };
    if (state.seen.includes(key) && input.event !== 'SessionStart') return {};

    switch (input.event) {
      case 'SessionStart':
        spawnWarmup = onSessionStart(ctx);
        break;
      case 'UserPromptSubmit':
        result = onPrompt(ctx, key, config.storePrompts !== false, !!config.injectRejectNotes);
        break;
      case 'PreToolUse':
        onPreTool(ctx);
        break;
      case 'PostToolUse':
      case 'PostToolUseFailure':
        onPostTool(ctx, key);
        break;
      case 'TaskCreated':
      case 'TaskCompleted':
        onTask(ctx, key);
        break;
      case 'Stop':
        onStop(ctx, key);
        break;
      case 'SessionEnd':
        session.append(state, { type: 'session_end', key, reason: input.reason });
        meta.endedAt = now.toISOString();
        break;
      default:
        return {};
    }
    rememberKey(state, key);
    meta.lastEventAt = now.toISOString();
    if (input.transcriptPath) meta.transcriptPath = input.transcriptPath;
    session.writeMeta(meta);
    session.saveState(state);
  } finally {
    release();
  }
  if (spawnWarmup) renv.spawnWarmup?.(root);
  return result;
}

function rememberKey(state: SessionState, key: string): void {
  if (!state.seen.includes(key)) state.seen.push(key);
  if (state.seen.length > 512) state.seen.splice(0, state.seen.length - 512);
}

function newMeta(input: HookInput, root: string, now: Date): SessionMeta {
  const ts = now.toISOString();
  const branch = projectGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = projectGit(root, ['rev-parse', 'HEAD']);
  return {
    v: STORE_VERSION,
    sessionId: input.sessionId,
    root,
    source: toSource(input.source),
    startedAt: ts,
    lastEventAt: ts,
    ...(input.sessionTitle ? { title: input.sessionTitle } : {}),
    ...(branch ? { branch } : {}),
    ...(head ? { headAtStart: head } : {}),
    ...(input.transcriptPath ? { transcriptPath: input.transcriptPath } : {}),
  };
}

function toSource(s: string | undefined): SessionSource {
  return s === 'startup' || s === 'resume' || s === 'clear' || s === 'compact' || s === 'fork'
    ? s
    : 'unknown';
}

// ---------------------------------------------------------------------------

function onSessionStart(ctx: Ctx): boolean {
  if (ctx.input.sessionTitle) ctx.meta.title = ctx.input.sessionTitle;
  delete ctx.meta.endedAt; // Resumed.
  return canSnapshot(ctx.ws.root);
}

function onPrompt(
  ctx: Ctx,
  key: string,
  storePrompts: boolean,
  injectNotes: boolean,
): HandleResult {
  const { input, state, session, meta, ws } = ctx;
  // The previous prompt was interrupted (no Stop): check it now.
  if (state.turnTree) recordExternalChanges(ctx, `${key}:prev`, state.turn);
  const turn = state.turn + 1;
  const prompt = storePrompts ? truncate(input.prompt ?? '', PROMPT_LIMIT) : '';
  session.append(state, { type: 'turn_start', key, turn, promptId: input.promptId, prompt });
  if (canSnapshot(ws.root)) {
    try {
      state.turnTree = ws.git.snapshot();
    } catch (err) {
      ws.logError('turn snapshot', err);
    }
  }
  if (!meta.title && prompt) meta.title = truncate(prompt.replace(/\s+/g, ' ').trim(), 80);
  if (!injectNotes) return {};
  const notes = rejectNotes(session, state);
  if (!notes) return {};
  return {
    stdout: JSON.stringify({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: notes },
    }),
  };
}

/** Plain facts about changes the user rejected since the last prompt. */
export function rejectNotes(session: SessionStore, state: SessionState): string | undefined {
  const rejections = session.review().rejections;
  const fresh = rejections.slice(state.injectedUpTo);
  state.injectedUpTo = rejections.length;
  if (fresh.length === 0) return undefined;
  const lines = [
    'ChangeTrail: the user reviewed your earlier changes and reverted some of them. Do not re-apply these unless asked:',
  ];
  for (const r of fresh) {
    const span = r.restored.split('\n').length - 1 || 1;
    const end = r.startLine + Math.max(span, r.removed.split('\n').length - 1, 1) - 1;
    let line = `- The user reverted the change to ${r.path}, lines ${r.startLine}–${end}.`;
    if (r.note) line += ` Note: ${r.note.replace(/\s+/g, ' ').slice(0, 200)}`;
    lines.push(line);
  }
  return truncate(lines.join('\n'), REJECT_NOTES_LIMIT);
}

function pendingFile(ctx: Ctx): string {
  return path.join(ctx.ws.pendingDir, `${safeId(ctx.input.toolUseId ?? 'unknown')}.json`);
}

/**
 * Stand-in blob for files whose content must not be stored. It still changes
 * whenever the file does, so change and drift detection keep working.
 */
function placeholderBlob(ctx: Ctx, abs: string, flag: ContentFlag): Blob {
  let size: number;
  let digest: string;
  try {
    const st = statSync(abs);
    size = st.size;
    digest =
      flag === 'too-large'
        ? createHash('sha256').update(`${st.mtimeMs}:${size}`).digest('hex')
        : createHash('sha256').update(readFileSync(abs)).digest('hex');
  } catch {
    return null;
  }
  return ctx.ws.git.hashBytes(
    `changetrail: content not stored (${flag})\nsize: ${size}\nsha256: ${digest}\n`,
  );
}

function hashPath(ctx: Ctx, abs: string, storePath: string): { blob: Blob; flag?: ContentFlag } {
  const flag = classifyFile(abs, storePath, ctx.ws.policy());
  if (flag) return { blob: placeholderBlob(ctx, abs, flag), flag };
  return { blob: ctx.ws.git.hashFile(abs) };
}

function agentOf(input: HookInput): { id?: string; type?: string } | undefined {
  if (!input.agentId && !input.agentType) return undefined;
  return {
    ...(input.agentId ? { id: input.agentId } : {}),
    ...(input.agentType ? { type: input.agentType } : {}),
  };
}

function onPreTool(ctx: Ctx): void {
  const { input, ws, state } = ctx;
  const tool = input.toolName ?? '';
  if (!input.toolUseId) return;
  if (FILE_TOOLS.has(tool)) {
    const fp = toolFilePath(input);
    if (!fp) return;
    const storePath = normalizeToolPath(fp, ws.root, input.cwd ?? ws.root);
    const abs = absolutePath(storePath, ws.root);
    const { blob, flag } = hashPath(ctx, abs, storePath);
    if (storePath in state.lastKnown && state.lastKnown[storePath] !== blob) {
      recordDrift(ctx, storePath, state.lastKnown[storePath] ?? null, blob);
    }
    const pending: PendingFile = {
      kind: 'file',
      path: storePath,
      before: blob,
      ts: ctx.now.toISOString(),
      ...(flag ? { flag } : {}),
    };
    writeJsonAtomic(pendingFile(ctx), pending);
    return;
  }
  if (SHELL_TOOLS.has(tool)) {
    const command = toolCommand(input) ?? '';
    if (isReadOnlyCommand(command) || !canSnapshot(ws.root)) return;
    const treeBefore = ws.git.snapshot();
    detectShellDrift(ctx, treeBefore);
    const pending: PendingShell = { kind: 'shell', treeBefore, ts: ctx.now.toISOString() };
    writeJsonAtomic(pendingFile(ctx), pending);
  }
}

function onPostTool(ctx: Ctx, key: string): void {
  const { input, ws, state, session } = ctx;
  const tool = input.toolName ?? '';
  if (tool === 'TodoWrite') {
    onTodos(ctx, key);
    return;
  }
  if (!input.toolUseId) return;
  const pf = pendingFile(ctx);
  const pending = readJson<Pending>(pf);
  try {
    if (FILE_TOOLS.has(tool)) {
      const fp = toolFilePath(input);
      if (!fp) return;
      const storePath =
        pending?.kind === 'file'
          ? pending.path
          : normalizeToolPath(fp, ws.root, input.cwd ?? ws.root);
      const abs = absolutePath(storePath, ws.root);
      let before: Blob | undefined = pending?.kind === 'file' ? pending.before : undefined;
      if (before === undefined) {
        // Pre was missed (e.g. hook installed mid-tool): fall back to the tool's own record.
        const original = originalFileFromResponse(input);
        if (original === undefined) return;
        before = original === null ? null : ws.git.hashBytes(original);
      }
      const { blob: after, flag } = hashPath(ctx, abs, storePath);
      if (after === before) return;
      const content = flag ?? (pending?.kind === 'file' ? pending.flag : undefined);
      session.append(state, {
        type: 'file_change',
        key,
        turn: ctx.turn,
        promptId: input.promptId,
        toolUseId: input.toolUseId,
        tool,
        author: 'claude-edit',
        path: storePath,
        before,
        after,
        ...(agentOf(input) ? { agent: agentOf(input) } : {}),
        ...(content ? { flags: { content } } : {}),
      });
      if (!flag && !isOutsideWorkspace(storePath)) {
        try {
          ws.git.updateIndex(storePath, after);
        } catch (err) {
          ws.logError('update-index', err);
        }
      }
      return;
    }
    if (SHELL_TOOLS.has(tool) && pending?.kind === 'shell') {
      const treeAfter = ws.git.snapshot();
      const command = truncate(toolCommand(input) ?? '', COMMAND_LIMIT);
      const failed = input.event === 'PostToolUseFailure';
      const policy = ws.policy();
      for (const ch of ws.git.diffTrees(pending.treeBefore, treeAfter)) {
        const flag = ch.after
          ? classifyFile(absolutePath(ch.path, ws.root), ch.path, policy)
          : undefined;
        session.append(state, {
          type: 'file_change',
          key: `${key}:${ch.path}`,
          turn: ctx.turn,
          promptId: input.promptId,
          toolUseId: input.toolUseId,
          tool,
          author: 'claude-bash',
          path: ch.path,
          ...(ch.oldPath ? { oldPath: ch.oldPath } : {}),
          before: ch.before,
          after: ch.after,
          command,
          ...(agentOf(input) ? { agent: agentOf(input) } : {}),
          ...(failed || flag
            ? { flags: { ...(failed ? { failed } : {}), ...(flag ? { content: flag } : {}) } }
            : {}),
        });
      }
      state.lastTree = treeAfter;
    }
  } finally {
    if (pending) rmSync(pf, { force: true });
  }
}

/** Paths this chat changed that someone else edited since (compared to a snapshot). */
function detectShellDrift(ctx: Ctx, tree: string): void {
  const { state, ws } = ctx;
  const paths = Object.keys(state.lastKnown).filter(
    (p) => !isOutsideWorkspace(p) && !state.contentFlags[p],
  );
  if (paths.length === 0) return;
  const now = ws.git.lsTree(tree, paths);
  for (const p of paths) {
    const blob = now.get(p) ?? null;
    if (blob !== state.lastKnown[p]) recordDrift(ctx, p, state.lastKnown[p] ?? null, blob);
  }
}

function recordDrift(ctx: Ctx, storePath: string, before: Blob, after: Blob): void {
  const other = findOtherSession(ctx, storePath, after);
  const author: DriftAuthor = other ? 'other-chat' : 'user';
  ctx.session.append(ctx.state, {
    type: 'drift',
    turn: ctx.turn,
    path: storePath,
    before,
    after,
    author,
    ...(other ? { otherSession: other } : {}),
  });
}

/** A recent session whose latest content for this path is `blob`. */
function findOtherSession(ctx: Ctx, storePath: string, blob: Blob): string | undefined {
  if (!blob) return undefined;
  const cutoff = ctx.now.getTime() - 24 * 3_600_000;
  for (const id of ctx.ws.sessionIds()) {
    if (id === safeId(ctx.input.sessionId)) continue;
    const other = ctx.ws.session(id);
    if (other.mtimeMs() < cutoff) continue;
    if (other.loadState().lastKnown[storePath] === blob) return id;
  }
  return undefined;
}

function onTask(ctx: Ctx, key: string): void {
  const { input } = ctx;
  ctx.session.append(ctx.state, {
    type: 'task',
    key,
    turn: ctx.turn,
    taskId: input.taskId,
    subject: truncate(input.taskSubject ?? input.taskId ?? 'Task', 300),
    status: input.event === 'TaskCompleted' ? 'completed' : 'created',
  });
}

function onTodos(ctx: Ctx, key: string): void {
  const { old, next } = todoChanges(ctx.input);
  const prev = new Map(old.map((t) => [t.content, t.status]));
  for (const t of next) {
    if (prev.get(t.content) === t.status) continue;
    const status =
      t.status === 'completed'
        ? 'completed'
        : t.status === 'in_progress'
          ? 'in_progress'
          : 'created';
    ctx.session.append(ctx.state, {
      type: 'task',
      key: `${key}:${hash(t.content)}`,
      turn: ctx.turn,
      taskId: `todo:${hash(t.content)}`,
      subject: truncate(t.content, 300),
      status,
    });
  }
}

/**
 * Files that changed during the prompt without a tool call the recorder saw
 * (MCP tools, background processes, or the user typing meanwhile): the
 * prompt's start and end snapshots differ where this chat's record does not.
 */
function recordExternalChanges(ctx: Ctx, key: string, turn: number): void {
  const { state, ws, session } = ctx;
  const start = state.turnTree;
  delete state.turnTree;
  if (!start || !canSnapshot(ws.root)) return;
  try {
    const end = ws.git.snapshot();
    state.lastTree = end;
    const policy = ws.policy();
    for (const ch of ws.git.diffTrees(start, end)) {
      if (ch.path in state.lastKnown) {
        // A file this chat changed, edited by someone else: drift, as before.
        const known = state.lastKnown[ch.path] ?? null;
        if (known !== ch.after && !state.contentFlags[ch.path])
          recordDrift(ctx, ch.path, known, ch.after);
        continue;
      }
      // Another chat's own change, not this prompt's.
      if (findOtherSession(ctx, ch.path, ch.after)) continue;
      const before = ch.before;
      const flag = ch.after
        ? classifyFile(absolutePath(ch.path, ws.root), ch.path, policy)
        : undefined;
      session.append(state, {
        type: 'file_change',
        key: `${key}:${ch.path}`,
        turn,
        toolUseId: `external:${turn}`,
        tool: 'Other',
        author: 'external',
        path: ch.path,
        ...(ch.oldPath ? { oldPath: ch.oldPath } : {}),
        before,
        after: ch.after,
        ...(flag ? { flags: { content: flag } } : {}),
      });
    }
  } catch (err) {
    ws.logError('external changes', err);
  }
}

function onStop(ctx: Ctx, key: string): void {
  const { state, input } = ctx;
  recordExternalChanges(ctx, `${key}:ext`, ctx.turn);
  const started = state.turnStartedAt[String(ctx.turn)];
  ctx.session.append(state, {
    type: 'turn_end',
    key,
    turn: ctx.turn,
    promptId: input.promptId,
    ...(input.lastAssistantMessage
      ? { summary: truncate(input.lastAssistantMessage, SUMMARY_LIMIT) }
      : {}),
    ...(started ? { durationMs: Math.max(0, ctx.now.getTime() - Date.parse(started)) } : {}),
  });
}

// ---------------------------------------------------------------------------
// Detached maintenance: warm the shadow index, retention, pending expiry, gc.

export function warmup(root: string, env: NodeJS.ProcessEnv, now = Date.now()): void {
  const ws = new WorkspaceStore(root, env);
  ws.init();
  const cfg = ws.config();
  ws.lock(
    () => {
      if (canSnapshot(ws.root)) ws.git.snapshot();
      expirePending(ws, now);
      ws.pruneSessions(cfg.retentionDays ?? 30, now);
    },
    { timeoutMs: 60_000, staleMs: 180_000 },
  );
  const stamp = path.join(ws.dir, 'gc-stamp.json');
  const last = readJson<{ at: number }>(stamp)?.at ?? 0;
  if (now - last > 7 * 86_400_000) {
    ws.lock(() => ws.collectGarbage(), { timeoutMs: 60_000, staleMs: 900_000 });
    writeJsonAtomic(stamp, { at: now });
  }
}

export function expirePending(ws: WorkspaceStore, now = Date.now()): void {
  let names: string[];
  try {
    names = readdirSync(ws.pendingDir);
  } catch {
    return;
  }
  for (const n of names) {
    const f = path.join(ws.pendingDir, n);
    try {
      if (now - statSync(f).mtimeMs > PENDING_TTL_MS) rmSync(f, { force: true });
    } catch {
      // Raced with another process.
    }
  }
}
