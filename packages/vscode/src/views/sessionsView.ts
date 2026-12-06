import * as vscode from 'vscode';
import { buildView, sessionTitle, type SessionMeta } from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';
import type { RootStore, Workspaces } from '../store/workspaces';
import { relTime } from '../util/format';

interface SessionNode {
  root: RootStore;
  meta: SessionMeta;
}

export class SessionsView implements vscode.TreeDataProvider<SessionNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SessionNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<SessionNode>;
  private readonly subs: vscode.Disposable[];
  /** File counts per session, cached by lastEventAt (other chats aren't diffed). */
  private readonly counts = new Map<string, { at: string; files: number; ended: boolean }>();
  private readonly tick: NodeJS.Timeout;

  constructor(
    private readonly model: ChatModel,
    private readonly workspaces: Workspaces,
  ) {
    this.view = vscode.window.createTreeView('changetrail.sessions', { treeDataProvider: this });
    this.subs = [model.onDidChange(() => this.emitter.fire(undefined))];
    // Relative times and the live dot age even without events.
    this.tick = setInterval(() => this.emitter.fire(undefined), 60_000);
  }

  getChildren(node?: SessionNode): SessionNode[] {
    if (node) return [];
    return this.workspaces.sessions().slice(0, 50);
  }

  private summary(n: SessionNode): { files: number; ended: boolean } {
    const hit = this.counts.get(n.meta.sessionId);
    if (hit && hit.at === n.meta.lastEventAt) return hit;
    const s = n.root.store.session(n.meta.sessionId);
    const v = buildView(n.meta, s.readEvents());
    const next = { at: n.meta.lastEventAt, files: v.files.length, ended: v.ended };
    this.counts.set(n.meta.sessionId, next);
    return next;
  }

  getTreeItem(n: SessionNode): vscode.TreeItem {
    const isActive = this.model.active?.meta.sessionId === n.meta.sessionId;
    const title = sessionTitle(n.meta, 60);
    const item = new vscode.TreeItem(title);
    item.id = `${n.root.root}|${n.meta.sessionId}`;
    const { files, ended } = this.summary(n);
    const live = this.model.isLive(n.meta) && !ended;
    let desc = `${relTime(n.meta.lastEventAt)} · ${files} file${files === 1 ? '' : 's'}`;
    if (isActive) {
      const t = this.model.totals();
      desc += t.toReview ? ` · ${t.toReview} to review` : t.files ? ' · reviewed' : '';
    }
    item.description = desc;
    // Green dot = live; filled = the chat the other views show; outline = other chats.
    item.iconPath = live
      ? new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor('charts.green'))
      : new vscode.ThemeIcon(isActive ? 'circle-filled' : 'circle-outline');
    if (isActive && this.model.pinnedId) item.description = `pinned · ${desc}`;
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${title.replace(/[\\`*_[\]<>]/g, '\\$&')}**\n\n`);
    md.appendMarkdown(
      `${live ? 'Live' : ended || n.meta.endedAt ? 'Ended' : 'Idle'} · started ${new Date(n.meta.startedAt).toLocaleString()}\n\n`,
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
