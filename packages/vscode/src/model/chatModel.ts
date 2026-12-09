import { readFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import {
  absolutePath,
  buildView,
  fileAttention,
  hunkAttention,
  mergeAttention,
  diffTexts,
  fileStatus,
  hunkId,
  hunkOrigins,
  isPromptOrigin,
  isOutsideWorkspace,
  isWhitespaceOnly,
  stats,
  stripBom,
  traceProvenance,
  versionChain,
  type Attention,
  type Blob,
  type ContentFlag,
  type DiffStats,
  type FileEntry,
  type FileStatus,
  type Hunk,
  type Origin,
  type Provenance,
  type ReviewState,
  type SessionMeta,
  type SessionView,
} from '@changetrail/core';
import type { RootStore, Workspaces } from '../store/workspaces';
import { settings } from '../util/settings';
import { log } from '../util/log';

/** Files over this many lines get the diff editor only (no inline decorations). */
export const LARGE_FILE_LINES = 20_000;
/** A chat is "live" while it has had activity this recently and has not ended. */
const LIVE_MS = 5 * 60_000;

export interface PendingHunk {
  hunk: Hunk;
  id: string;
  origins: Origin[];
  whitespaceOnly: boolean;
  /** Why this change needs a closer look (tests, silenced checks, …). */
  attention: Attention[];
}

export interface FileState {
  entry: FileEntry;
  uri: vscode.Uri;
  /** Content the chat started from (`null` = absent). */
  baselineText: string | null;
  /** What has been reviewed so far (accepted state); defaults to the baseline. */
  reviewBase: Blob;
  baseText: string | null;
  liveText: string | null;
  /** Editor document version the hunks were computed against (-1 = disk). */
  liveVersion: number;
  status: FileStatus;
  /** Chat totals: baseline → live. */
  totals: DiffStats;
  /** Changes still to review: base → live (provenance-filtered). */
  pending: PendingHunk[];
  /** Pending changes you made yourself (hidden when treatMyEditsAsReviewed). */
  hiddenMine: number;
  /** Claude's +/− per prompt (turn), for files changed in more than one prompt. */
  turnStats: Map<number, DiffStats>;
  /** Prompts (turns) with changes in this file still to review. */
  pendingTurns: Set<number>;
  /** Needs-attention flags of the changes still to review, and of the file itself. */
  attention: Attention[];
  content?: ContentFlag;
  restorable: boolean;
  large: boolean;
}

export interface ActiveChat {
  root: RootStore;
  meta: SessionMeta;
  view: SessionView;
  review: ReviewState;
}

/**
 * The single source of truth for the UI: the active chat and the review
 * state of each file it changed. Views and editors only read from here.
 */
export class ChatModel implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires after any recompute; views refresh from here. */
  readonly onDidChange = this.emitter.event;
  private readonly fileEmitter = new vscode.EventEmitter<string>();
  /** Fires with an absolute path when one file's state changed. */
  readonly onDidChangeFile = this.fileEmitter.event;

  active: ActiveChat | undefined;
  pinnedId: string | undefined;
  private files = new Map<string, FileState>();
  private generation = 0;
  /** The newest refresh, so a superseded one can wait for it. */
  private latestRefresh: Promise<void> = Promise.resolve();
  /** Bumped on every review write, so a refresh that read an older one starts over. */
  private reviewVersion = 0;
  private readonly subs: vscode.Disposable[] = [];
  private readonly docTimers = new Map<string, NodeJS.Timeout>();
  private refreshTimer: NodeJS.Timeout | undefined;
  /** Diff stats per blob pair (blobs never change). */
  private readonly statsCache = new Map<string, DiffStats>();
  /** Last computed state per file and what it was computed from (see computeFile). */
  private readonly memo = new Map<
    string,
    { key: string; liveText: string | null; state: FileState | undefined }
  >();

  constructor(private readonly workspaces: Workspaces) {
    this.subs.push(
      workspaces.onDidChange(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocChange(e.document)),
      vscode.workspace.onDidSaveTextDocument((d) => this.recomputeUri(d.uri)),
      vscode.workspace.onDidCloseTextDocument((d) => this.recomputeUri(d.uri)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('changetrail')) this.scheduleRefresh(0);
      }),
    );
    this.scheduleRefresh(0);
  }

  // ---------------------------------------------------------------- queries

  get hasSessions(): boolean {
    return this.workspaces.sessions().length > 0;
  }

  /** Files with a net change, in first-touch order. */
  fileStates(): FileState[] {
    return [...this.files.values()].toSorted((a, b) => a.entry.firstSeq - b.entry.firstSeq);
  }

  fileForUri(uri: vscode.Uri): FileState | undefined {
    if (uri.scheme !== 'file') return undefined;
    return this.files.get(uri.fsPath);
  }

  fileForPath(storePath: string): FileState | undefined {
    if (!this.active) return undefined;
    return this.files.get(absolutePath(storePath, this.active.root.root));
  }

  /**
   * +/− of the changes still to review; with `turn`, only those that prompt
   * made (a file without line history counts whole for each of its prompts).
   */
  pendingStats(f: FileState, turn?: number): DiffStats {
    const hunks = f.pending.filter((ph) => {
      if (turn === undefined) return true;
      const turns = ph.origins.filter(isPromptOrigin).flatMap((o) => (o.turn ? [o.turn] : []));
      return turns.length ? turns.includes(turn) : f.entry.turns.includes(turn);
    });
    return stats(hunks.map((ph) => ph.hunk));
  }

  isPending(f: FileState): boolean {
    if (f.content) return f.reviewBase !== f.entry.lastAfter;
    return f.pending.length > 0;
  }

  /** Whole-chat +/− and file count, and what is still to review. */
  totals(): DiffStats & {
    files: number;
    toReview: number;
    pendingAdded: number;
    pendingRemoved: number;
  } {
    let added = 0;
    let removed = 0;
    let toReview = 0;
    let pendingAdded = 0;
    let pendingRemoved = 0;
    for (const f of this.files.values()) {
      added += f.totals.added;
      removed += f.totals.removed;
      if (!this.isPending(f)) continue;
      toReview++;
      const p = this.pendingStats(f);
      pendingAdded += p.added;
      pendingRemoved += p.removed;
    }
    return { added, removed, files: this.files.size, toReview, pendingAdded, pendingRemoved };
  }

  isLive(meta: SessionMeta, view?: SessionView): boolean {
    if (meta.endedAt || view?.ended) return false;
    return Date.now() - Date.parse(meta.lastEventAt) < LIVE_MS;
  }

  // --------------------------------------------------------------- commands

  /** Pins a chat; `undefined` returns to following the most recent one. */
  select(sessionId: string | undefined): void {
    this.pinnedId = sessionId;
    void vscode.commands.executeCommand('setContext', 'changetrail.pinned', !!sessionId);
    this.scheduleRefresh(0);
  }

  scheduleRefresh(delay = 100): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), delay);
  }

  /**
   * Reloads the active chat from the store and recomputes every file. Resolves
   * once the newest state is in place, even if a later refresh superseded this one.
   */
  refresh(): Promise<void> {
    this.latestRefresh = this.reload(++this.generation);
    return this.latestRefresh;
  }

  private async reload(gen: number): Promise<void> {
    const reviewSeen = this.reviewVersion;
    try {
      const all = this.workspaces.sessions();
      const autoFollow = settings().autoFollowActiveChat;
      const chosen =
        (this.pinnedId && all.find((s) => s.meta.sessionId === this.pinnedId)) ||
        (autoFollow || !this.active
          ? all[0]
          : (all.find((s) => s.meta.sessionId === this.active?.meta.sessionId) ?? all[0]));
      void vscode.commands.executeCommand('setContext', 'changetrail.hasSessions', all.length > 0);
      if (!chosen) {
        this.active = undefined;
        this.files.clear();
        this.emitter.fire();
        return;
      }
      if (this.active?.meta.sessionId !== chosen.meta.sessionId) this.memo.clear();
      const session = chosen.root.store.session(chosen.meta.sessionId);
      const view = buildView(chosen.meta, session.readEvents());
      const review = session.review();
      const next = new Map<string, FileState>();
      const results = await Promise.all(
        view.files.map((entry) => this.computeFile(chosen.root, entry, review)),
      );
      if (gen !== this.generation) return this.latestRefresh; // Superseded: wait for the newer one.
      if (this.reviewVersion !== reviewSeen) return this.refresh(); // Review changed meanwhile.
      for (const fs of results) if (fs) next.set(fs.uri.fsPath, fs);
      this.active = { root: chosen.root, meta: chosen.meta, view, review };
      this.files = next;
      this.emitter.fire();
      for (const p of next.keys()) this.fileEmitter.fire(p);
    } catch (err) {
      log.error('Refreshing chat', err);
    }
  }

  private onDocChange(doc: vscode.TextDocument): void {
    if (!this.files.has(doc.uri.fsPath)) return;
    const key = doc.uri.fsPath;
    clearTimeout(this.docTimers.get(key));
    this.docTimers.set(
      key,
      setTimeout(() => void this.recomputeUri(doc.uri), 200),
    );
  }

  /** Recomputes one file against its live text (typing, save, accept/reject). */
  async recomputeUri(uri: vscode.Uri): Promise<void> {
    const prev = this.files.get(uri.fsPath);
    if (!prev || !this.active) return;
    const gen = this.generation;
    const fs = await this.computeFile(this.active.root, prev.entry, this.active.review);
    if (gen !== this.generation) return this.latestRefresh; // A refresh replaced the state.
    if (fs) this.files.set(uri.fsPath, fs);
    else this.files.delete(uri.fsPath);
    this.emitter.fire();
    this.fileEmitter.fire(uri.fsPath);
  }

  /** Applies a review-state change written by the review service. */
  setReview(review: ReviewState): void {
    this.reviewVersion++;
    if (this.active) this.active.review = review;
  }

  // ------------------------------------------------------------ computation

  private async liveText(abs: string): Promise<{ text: string | null; version: number }> {
    // Unsaved edits live only in the document; otherwise disk is the truth (an open,
    // clean document can lag behind an external write such as Reject file).
    const doc = vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'file' && d.uri.fsPath === abs,
    );
    if (doc?.isDirty) return { text: doc.getText(), version: doc.version };
    try {
      return { text: (await readFile(abs)).toString('utf8'), version: doc?.version ?? -1 };
    } catch {
      return { text: null, version: -1 };
    }
  }

  /**
   * A file's state, reused when nothing it depends on changed: its recorded
   * history, its review base, its live text and the provenance setting. Every
   * recorded event refreshes the chat, so in a big chat this skips re-diffing
   * all the files the event did not touch.
   */
  private async computeFile(
    root: RootStore,
    entry: FileEntry,
    review: ReviewState,
  ): Promise<FileState | undefined> {
    const abs = absolutePath(entry.path, root.root);
    const live = await this.liveText(abs);
    const reviewBase = reviewBaseOf(review, entry);
    const last = entry.changes.at(-1);
    const key = [
      root.root,
      entry.changes.length,
      entry.drifts.length,
      last?.seq,
      entry.drifts.at(-1)?.seq,
      entry.lastAfter,
      entry.oldPath,
      reviewBase,
      settings().treatMyEditsAsReviewed,
    ].join('|');
    const hit = this.memo.get(abs);
    if (hit && hit.key === key && hit.liveText === live.text) {
      return hit.state && { ...hit.state, entry, liveVersion: live.version };
    }
    const state = await this.computeFresh(root, entry, review, live);
    this.memo.set(abs, { key, liveText: live.text, state });
    return state;
  }

  private async computeFresh(
    root: RootStore,
    entry: FileEntry,
    review: ReviewState,
    live: { text: string | null; version: number },
  ): Promise<FileState | undefined> {
    const abs = absolutePath(entry.path, root.root);
    const uri = vscode.Uri.file(abs);
    const reviewBase = reviewBaseOf(review, entry);
    const status = fileStatus(entry.baseline, live.text === null ? null : 'live', entry.oldPath);
    const restorable = !entry.content && (entry.baseline !== null || live.text !== null);

    if (entry.content) {
      // Placeholder blobs: list the file, never diff it.
      if (entry.baseline === entry.lastAfter && !entry.oldPath) return undefined;
      return {
        entry,
        uri,
        baselineText: null,
        reviewBase,
        baseText: null,
        liveText: live.text,
        liveVersion: live.version,
        status,
        totals: { added: 0, removed: 0 },
        pending: [],
        hiddenMine: 0,
        turnStats: new Map(),
        pendingTurns: new Set(reviewBase !== entry.lastAfter ? entry.turns : []),
        attention:
          reviewBase !== entry.lastAfter ? fileAttention(entry.path, live.text === null) : [],
        content: entry.content,
        restorable: false,
        large: false,
      };
    }

    const baselineText = await root.blobs.text(entry.baseline);
    const baseText =
      reviewBase === entry.baseline ? baselineText : await root.blobs.text(reviewBase);
    const liveClean = stripBom(live.text ?? '');
    const totalHunks = diffTexts(stripBom(baselineText ?? ''), liveClean);
    const netChange =
      totalHunks.length > 0 || !!entry.oldPath || (baselineText === null) !== (live.text === null);
    if (!netChange) return undefined;

    const hunks = diffTexts(stripBom(baseText ?? ''), liveClean);
    const large = liveClean.length > 0 && countLines(liveClean) > LARGE_FILE_LINES;
    const origins = await this.lineOrigins(
      root,
      entry,
      live.text ?? '',
      hunks.length > 0 && !large,
    );
    const treatMine = settings().treatMyEditsAsReviewed;
    const pending: PendingHunk[] = [];
    let hiddenMine = 0;
    for (const h of hunks) {
      const o = origins ? hunkOrigins(h, origins.lines, origins.gaps) : [];
      if (treatMine && origins && o.length > 0 && !o.some(isPromptOrigin)) {
        hiddenMine++;
        continue;
      }
      pending.push({
        hunk: h,
        id: hunkId(h),
        origins: o,
        whitespaceOnly: isWhitespaceOnly(h),
        attention: hunkAttention(entry.path, h),
      });
    }
    const pendingTurns = new Set<number>();
    for (const ph of pending) {
      const turns = ph.origins.filter(isPromptOrigin).flatMap((o) => (o.turn ? [o.turn] : []));
      // No line history (large file): any of the file's prompts may own it.
      for (const t of turns.length ? turns : entry.turns) pendingTurns.add(t);
    }
    return {
      entry,
      uri,
      baselineText,
      reviewBase,
      baseText,
      liveText: live.text,
      liveVersion: live.version,
      status,
      totals: stats(totalHunks),
      pending,
      hiddenMine,
      turnStats: await this.turnStats(root, entry),
      pendingTurns,
      attention: pending.length
        ? mergeAttention([
            ...fileAttention(entry.path, live.text === null),
            ...pending.flatMap((ph) => ph.attention),
          ])
        : [],
      restorable,
      large,
    };
  }

  /** Claude's +/− in each prompt: first `before` → last `after` of that prompt. */
  private async turnStats(root: RootStore, entry: FileEntry): Promise<Map<number, DiffStats>> {
    const out = new Map<number, DiffStats>();
    if (entry.content || entry.turns.length < 2) return out;
    const span = new Map<number, { before: string | null; after: string | null }>();
    for (const c of entry.changes) {
      const s = span.get(c.turn);
      if (s) s.after = c.after;
      else span.set(c.turn, { before: c.before, after: c.after });
    }
    for (const [turn, { before, after }] of span) {
      const key = `${before}:${after}`;
      let s = this.statsCache.get(key);
      if (!s) {
        const [a, b] = await Promise.all([root.blobs.text(before), root.blobs.text(after)]);
        s = stats(diffTexts(stripBom(a ?? ''), stripBom(b ?? '')));
        this.statsCache.set(key, s);
      }
      out.set(turn, s);
    }
    return out;
  }

  /**
   * Provenance: which version introduced each live line (a small `git blame`),
   * and which version deleted lines where.
   */
  private async lineOrigins(
    root: RootStore,
    entry: FileEntry,
    liveText: string,
    wanted: boolean,
  ): Promise<Provenance | undefined> {
    if (!wanted) return undefined;
    const shas = new Set<string>();
    if (entry.baseline) shas.add(entry.baseline);
    for (const ev of [...entry.changes, ...entry.drifts]) {
      if (ev.before) shas.add(ev.before);
      if (ev.after) shas.add(ev.after);
    }
    const texts = new Map<string, string>();
    await Promise.all(
      [...shas].map(async (s) => texts.set(s, stripBom((await root.blobs.text(s)) ?? ''))),
    );
    const chain = versionChain(entry, (sha) => texts.get(sha) ?? '', stripBom(liveText));
    return traceProvenance(chain);
  }

  /** Whether a path belongs to the active chat's workspace. */
  isInWorkspace(f: FileState): boolean {
    return !isOutsideWorkspace(f.entry.path);
  }

  dispose(): void {
    clearTimeout(this.refreshTimer);
    for (const t of this.docTimers.values()) clearTimeout(t);
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
    this.fileEmitter.dispose();
  }
}

function countLines(text: string): number {
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

/**
 * What has been reviewed of a file: its review base, or the baseline when
 * nothing was. A base of `null` is real (an accepted deletion), not missing.
 */
function reviewBaseOf(review: ReviewState, entry: FileEntry): Blob {
  const r = review.files[entry.path];
  return r ? r.reviewBase : entry.baseline;
}
