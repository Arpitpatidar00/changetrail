import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { foldState, applyEvent } from './fold.js';
import {
  appendLine,
  appendRotating,
  ensureDir,
  fileSize,
  readJson,
  writeJsonAtomic,
} from './fsx.js';
import { DEFAULT_EXCLUDES, ShadowGit } from './git.js';
import { acquireLock, withLock, type LockOptions } from './lock.js';
import { safeId, safeRealpath, workspaceDir } from './paths.js';
import { DEFAULT_MAX_FILE_MB, DEFAULT_SECRET_GLOBS, type ContentPolicy } from './policy.js';
import {
  STORE_VERSION,
  assertVersion,
  emptyReview,
  emptyState,
  type ChatEvent,
  type NewEvent,
  type ReviewState,
  type SessionMeta,
  type SessionState,
  type WorkspaceConfig,
} from './schema.js';

interface PersistedState extends SessionState {
  /** events.jsonl size when this cache was written; a mismatch triggers a rebuild. */
  eventsBytes?: number;
}

export interface WorkspaceInfo {
  v: 1;
  root: string;
  createdAt: string;
}

/** Everything ChangeTrail stores for one project root. */
export class WorkspaceStore {
  readonly root: string;
  readonly dir: string;
  readonly git: ShadowGit;

  constructor(root: string, env: NodeJS.ProcessEnv = process.env) {
    this.root = safeRealpath(root);
    this.dir = workspaceDir(this.root, env);
    this.git = new ShadowGit({
      gitDir: path.join(this.dir, 'shadow.git'),
      workTree: this.root,
      indexFile: path.join(this.dir, 'index'),
    });
  }

  get sessionsDir(): string {
    return path.join(this.dir, 'sessions');
  }
  get pendingDir(): string {
    return path.join(this.dir, 'pending');
  }
  get lockDir(): string {
    return path.join(this.dir, 'lock');
  }
  get errorsLog(): string {
    return path.join(this.dir, 'errors.log');
  }
  get configFile(): string {
    return path.join(this.dir, 'config.json');
  }

  exists(): boolean {
    return fileSize(path.join(this.dir, 'workspace.json')) !== undefined;
  }

  /** Creates the store layout and shadow repo on first use. */
  init(): void {
    ensureDir(this.dir);
    const infoFile = path.join(this.dir, 'workspace.json');
    if (!readJson<WorkspaceInfo>(infoFile)) {
      writeJsonAtomic(infoFile, {
        v: STORE_VERSION,
        root: this.root,
        createdAt: new Date().toISOString(),
      });
    }
    this.git.ensureInit({
      excludes: DEFAULT_EXCLUDES,
      secretGlobs: this.policy().secretGlobs as string[],
      fsmonitor: false,
    });
  }

  config(): WorkspaceConfig {
    const cfg = readJson<WorkspaceConfig>(this.configFile);
    return cfg && cfg.v === STORE_VERSION ? cfg : { v: STORE_VERSION };
  }

  writeConfig(cfg: WorkspaceConfig): void {
    writeJsonAtomic(this.configFile, cfg);
  }

  policy(): ContentPolicy {
    const cfg = this.config();
    return {
      secretGlobs: cfg.secretGlobs?.length ? cfg.secretGlobs : DEFAULT_SECRET_GLOBS,
      maxFileBytes: (cfg.maxFileSizeMB ?? DEFAULT_MAX_FILE_MB) * 1024 * 1024,
    };
  }

  lock<T>(fn: () => T, opts?: LockOptions): T {
    return withLock(this.lockDir, fn, opts);
  }

  acquire(opts?: LockOptions): () => void {
    return acquireLock(this.lockDir, opts);
  }

  session(sessionId: string): SessionStore {
    return new SessionStore(this, sessionId);
  }

  sessionIds(): string[] {
    try {
      return readdirSync(this.sessionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  /** All sessions, most recent activity first. */
  listSessions(): SessionMeta[] {
    const metas: SessionMeta[] = [];
    for (const id of this.sessionIds()) {
      const meta = this.session(id).meta();
      if (meta) metas.push(meta);
    }
    return metas.sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
  }

  /** Every blob a session references: events and review bases. */
  sessionBlobs(sessionId: string): string[] {
    const s = this.session(sessionId);
    const blobs: string[] = [];
    for (const ev of s.readEvents()) {
      if (ev.type === 'file_change' || ev.type === 'drift') {
        if (ev.before) blobs.push(ev.before);
        if (ev.after) blobs.push(ev.after);
      }
    }
    for (const f of Object.values(s.review().files)) if (f.reviewBase) blobs.push(f.reviewBase);
    return blobs;
  }

  /** Pins every live session's blobs, drops refs of deleted sessions, then gc. */
  collectGarbage(): void {
    const prefix = 'refs/changetrail/sessions/';
    const live = new Set(this.sessionIds());
    for (const ref of this.git.listRefs(prefix)) {
      if (!live.has(ref.slice(prefix.length))) this.git.dropRef(ref);
    }
    for (const id of live) this.git.keepAlive(`${prefix}${id}`, this.sessionBlobs(id));
    this.git.gc();
  }

  logError(context: string, err: unknown): void {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    appendRotating(this.errorsLog, `${new Date().toISOString()} ${context} ${msg}`);
  }

  /** Deletes sessions whose last activity is older than `days`. */
  pruneSessions(days: number, now = Date.now()): string[] {
    const removed: string[] = [];
    for (const meta of this.listSessions()) {
      if (now - Date.parse(meta.lastEventAt) > days * 86_400_000) {
        rmSync(this.session(meta.sessionId).dir, { recursive: true, force: true });
        removed.push(meta.sessionId);
      }
    }
    return removed;
  }

  /**
   * Forgets one chat's recording (its blobs go at the next gc). Project files
   * are not touched. Takes the workspace lock, so no hook is mid-write.
   */
  deleteSession(sessionId: string): void {
    this.lock(() => rmSync(this.session(sessionId).dir, { recursive: true, force: true }));
  }

  /** Renames a chat; an empty title goes back to the automatic one. */
  renameSession(sessionId: string, title: string | undefined): boolean {
    return this.lock(() => {
      const s = this.session(sessionId);
      const m = s.meta();
      if (!m) return false;
      const t = title?.replace(/\s+/g, ' ').trim();
      if (t) m.userTitle = t.slice(0, 200);
      else delete m.userTitle;
      s.writeMeta(m);
      return true;
    });
  }
}

/** One chat's files: meta.json, events.jsonl, state.json, review.json. */
export class SessionStore {
  readonly dir: string;

  constructor(
    readonly workspace: WorkspaceStore,
    readonly sessionId: string,
  ) {
    this.dir = path.join(workspace.sessionsDir, safeId(sessionId));
  }

  get eventsFile(): string {
    return path.join(this.dir, 'events.jsonl');
  }
  get metaFile(): string {
    return path.join(this.dir, 'meta.json');
  }
  get stateFile(): string {
    return path.join(this.dir, 'state.json');
  }
  get reviewFile(): string {
    return path.join(this.dir, 'review.json');
  }

  meta(): SessionMeta | undefined {
    const m = readJson<SessionMeta>(this.metaFile);
    if (!m) return undefined;
    assertVersion(m);
    return m;
  }

  writeMeta(meta: SessionMeta): void {
    writeJsonAtomic(this.metaFile, meta);
  }

  /** Tolerates a torn last line (crash mid-append). */
  readEvents(): ChatEvent[] {
    let raw: string;
    try {
      raw = readFileSync(this.eventsFile, 'utf8');
    } catch {
      return [];
    }
    return parseEvents(raw);
  }

  /** Loads the cache, rebuilding it from the log when missing or out of date. */
  loadState(): SessionState {
    const cached = readJson<PersistedState>(this.stateFile);
    const size = fileSize(this.eventsFile) ?? 0;
    if (cached && cached.v === STORE_VERSION && (cached.eventsBytes ?? -1) === size) {
      delete cached.eventsBytes;
      return { ...emptyState(), ...cached };
    }
    const rebuilt = foldState(this.readEvents());
    if (cached) {
      rebuilt.lastTree = cached.lastTree;
      rebuilt.turnTree = cached.turnTree;
      rebuilt.injectedUpTo = cached.injectedUpTo ?? 0;
    }
    return rebuilt;
  }

  saveState(state: SessionState): void {
    const persisted: PersistedState = { ...state, eventsBytes: fileSize(this.eventsFile) ?? 0 };
    writeJsonAtomic(this.stateFile, persisted);
  }

  /**
   * Appends an event and folds it into `state`. Returns `undefined` when the
   * idempotency key was already recorded. Call under the workspace lock.
   */
  append(state: SessionState, partial: NewEvent): ChatEvent | undefined {
    if (partial.key && state.seen.includes(partial.key)) return undefined;
    const ev = {
      ...partial,
      v: STORE_VERSION,
      seq: state.seq + 1,
      ts: new Date().toISOString(),
      turn: partial.turn ?? state.turn,
    } as ChatEvent;
    appendLine(this.eventsFile, JSON.stringify(ev));
    applyEvent(state, ev);
    return ev;
  }

  review(): ReviewState {
    const r = readJson<ReviewState>(this.reviewFile);
    if (!r) return emptyReview();
    assertVersion(r);
    return { ...emptyReview(), ...r };
  }

  writeReview(review: ReviewState): void {
    writeJsonAtomic(this.reviewFile, review);
  }

  mtimeMs(): number {
    try {
      return statSync(this.eventsFile).mtimeMs;
    } catch {
      return 0;
    }
  }

  reviewMtimeMs(): number {
    try {
      return statSync(this.reviewFile).mtimeMs;
    } catch {
      return 0;
    }
  }
}

export function parseEvents(raw: string): ChatEvent[] {
  const events: ChatEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as ChatEvent;
      assertVersion(ev);
      if (typeof ev.seq === 'number' && typeof ev.type === 'string') events.push(ev);
    } catch (err) {
      if (err instanceof Error && err.name === 'StoreVersionError') throw err;
      // Torn line: skip.
    }
  }
  return events;
}
