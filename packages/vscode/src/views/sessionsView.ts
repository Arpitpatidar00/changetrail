import * as vscode from 'vscode';
import { buildView, estimateToReview, sessionTitle, type SessionMeta } from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';
import type { RootStore, Workspaces } from '../store/workspaces';
import { relTime } from '../util/format';

export interface SessionNode {
  root: RootStore;
  meta: SessionMeta;
}

/** Exact "to review" counts from when each chat was last the open one. */
const REVIEW_COUNTS = 'changetrail.reviewCounts';
type ReviewCounts = Record<string, { at: string; toReview: number }>;

export class SessionsView implements vscode.TreeDataProvider<SessionNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SessionNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<SessionNode>;
  private readonly subs: vscode.Disposable[];
  /** File counts per session, cached by lastEventAt (other chats aren't diffed). */
  private readonly counts = new Map<
    string,
    { at: string; reviewAt: number; files: number; ended: boolean; estimate: number }
  >();
  private readonly tick: NodeJS.Timeout;

  constructor(
    private readonly model: ChatModel,
    private readonly workspaces: Workspaces,
    private readonly state: vscode.Memento,
  ) {
    this.view = vscode.window.createTreeView('changetrail.sessions', { treeDataProvider: this });
    this.subs = [
      model.onDidChange(() => {
        this.rememberActive();
        this.emitter.fire(undefined);
      }),
    ];
    // Relative times and the live dot age even without events.
    this.tick = setInterval(() => this.emitter.fire(undefined), 60_000);
  }

  getChildren(node?: SessionNode): SessionNode[] {
    if (node) return [];
    return this.workspaces.sessions().slice(0, 50);
  }

  /** Saves the open chat's exact count, so the list stays right after switching chats. */
  private rememberActive(): void {
    const active = this.model.active;
    if (!active) return;
    const counts = this.state.get<ReviewCounts>(REVIEW_COUNTS, {});
    const next = { at: active.meta.lastEventAt, toReview: this.model.totals().toReview };
    const cur = counts[active.meta.sessionId];
    if (cur?.at === next.at && cur.toReview === next.toReview) return;
    // Keep the 200 most recent entries.
    const kept = Object.entries({ ...counts, [active.meta.sessionId]: next })
      .toSorted(([, a], [, b]) => b.at.localeCompare(a.at))
      .slice(0, 200);
    void this.state.update(REVIEW_COUNTS, Object.fromEntries(kept));
  }

  private summary(n: SessionNode): { files: number; ended: boolean; estimate: number } {
    const s = n.root.store.session(n.meta.sessionId);
    const reviewAt = s.reviewMtimeMs();
    const hit = this.counts.get(n.meta.sessionId);
    if (hit && hit.at === n.meta.lastEventAt && hit.reviewAt === reviewAt) return hit;
    const v = buildView(n.meta, s.readEvents());
    const next = {
      at: n.meta.lastEventAt,
      reviewAt,
      files: v.files.length,
      ended: v.ended,
      estimate: estimateToReview(v, s.review()),
    };
    this.counts.set(n.meta.sessionId, next);
    return next;
  }

  /** Files still to review: exact for the open chat or a remembered one, else estimated. */
  toReview(n: SessionNode): number {
    if (this.model.active?.meta.sessionId === n.meta.sessionId) return this.model.totals().toReview;
    const known = this.state.get<ReviewCounts>(REVIEW_COUNTS, {})[n.meta.sessionId];
    if (known && known.at === n.meta.lastEventAt) return known.toReview;
    return this.summary(n).estimate;
  }

  getTreeItem(n: SessionNode): vscode.TreeItem {
    const isActive = this.model.active?.meta.sessionId === n.meta.sessionId;
    const title = sessionTitle(n.meta, 60);
    const item = new vscode.TreeItem(title);
    item.id = `${n.root.root}|${n.meta.sessionId}`;
    const { files, ended } = this.summary(n);
    const live = this.model.isLive(n.meta) && !ended;
    const left = this.toReview(n);
    let desc = `${relTime(n.meta.lastEventAt)} · ${files} file${files === 1 ? '' : 's'}`;
    desc += left ? ` · ${left} to review` : files ? ' · reviewed' : '';
    item.description = desc;
    // Filled = the chat the other views show; outline = other chats.
    // Green = live; the badge color = changes still to review.
    const color = live
      ? new vscode.ThemeColor('charts.green')
      : left
        ? new vscode.ThemeColor('changetrail.fileBadgeForeground')
        : undefined;
    item.iconPath = new vscode.ThemeIcon(isActive ? 'circle-filled' : 'circle-outline', color);
    if (isActive && this.model.pinnedId) item.description = `pinned · ${desc}`;
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${title.replace(/[\\`*_[\]<>]/g, '\\$&')}**\n\n`);
    md.appendMarkdown(
      `${live ? 'Live' : ended || n.meta.endedAt ? 'Ended' : 'Idle'} · started ${new Date(n.meta.startedAt).toLocaleString()}\n\n`,
    );
    md.appendMarkdown(
      left
        ? `**${left} file${left === 1 ? '' : 's'} to review**\n\n`
        : files
          ? 'All changes reviewed\n\n'
          : '',
    );
    if (n.meta.branch) md.appendMarkdown(`Branch \`${n.meta.branch}\` · `);
    md.appendMarkdown(
      `Session \`${n.meta.sessionId.slice(0, 8)}\`${this.workspaces.all().length > 1 ? ` · ${n.root.root}` : ''}`,
    );
    if (isActive && this.model.pinnedId) md.appendMarkdown('\n\n$(pinned) Pinned');
    md.supportThemeIcons = true;
    item.tooltip = md;
    item.contextValue = 'session';
    item.command = {
      command: 'changetrail.selectChat',
      title: 'Show this chat',
      arguments: [n.meta.sessionId, true],
    };
    return item;
  }

  dispose(): void {
    clearInterval(this.tick);
    for (const s of this.subs) s.dispose();
    this.view.dispose();
    this.emitter.dispose();
  }
}
