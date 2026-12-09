import path from 'node:path';
import * as vscode from 'vscode';
import { isOutsideWorkspace, truncate, type TurnEntry } from '@changetrail/core';
import type { ChatModel, FileState } from '../model/chatModel';
import { settings } from '../util/settings';
import { fmtDuration } from '../util/format';

export type ChangesNode =
  | {
      kind: 'group';
      id: string;
      label: string;
      description?: string;
      tooltip?: vscode.MarkdownString;
      files: FileState[];
      collapsed: boolean;
      icon?: string;
      /** Set on a prompt's group: its files are shown with that prompt's changes. */
      turn?: number;
    }
  | { kind: 'file'; file: FileState; parent?: string; turn?: number };

export interface ChangesFilters {
  toReviewOnly: boolean;
  claudeOnly: boolean;
}

const STATUS_WORD = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed' } as const;

export class ChangesView implements vscode.TreeDataProvider<ChangesNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ChangesNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<ChangesNode>;
  private readonly sub: vscode.Disposable;
  filters: ChangesFilters;

  constructor(
    private readonly model: ChatModel,
    private readonly state: vscode.Memento,
  ) {
    this.filters = state.get<ChangesFilters>('changetrail.filters', {
      toReviewOnly: false,
      claudeOnly: false,
    });
    this.view = vscode.window.createTreeView('changetrail.changes', {
      treeDataProvider: this,
      showCollapseAll: true,
      canSelectMany: true,
    });
    this.sub = model.onDidChange(() => this.refresh());
    this.refresh();
  }

  setFilters(next: Partial<ChangesFilters>): void {
    this.filters = { ...this.filters, ...next };
    void this.state.update('changetrail.filters', this.filters);
    this.refresh();
  }

  refresh(): void {
    const t = this.model.totals();
    const active = this.model.active;
    void vscode.commands.executeCommand('setContext', 'changetrail.hasChanges', t.files > 0);
    void vscode.commands.executeCommand('setContext', 'changetrail.hasPending', t.toReview > 0);
    this.view.badge = t.toReview
      ? { value: t.toReview, tooltip: `${t.toReview} file${t.toReview === 1 ? '' : 's'} to review` }
      : undefined;
    const filters = [
      this.filters.toReviewOnly && 'to review',
      this.filters.claudeOnly && 'Claude only',
    ].filter(Boolean);
    // What is left, like the Review card; whole-chat totals are on each file's hover.
    const left = t.toReview
      ? `${t.toReview} to review +${t.pendingAdded} −${t.pendingRemoved}`
      : 'all reviewed';
    this.view.description = active
      ? `${left} · ${t.files} file${t.files === 1 ? '' : 's'}${filters.length ? ` · ${filters.join(', ')}` : ''}`
      : undefined;
    this.emitter.fire(undefined);
  }

  /** Files after filters, in view order (used for next/prev navigation too). */
  visibleFiles(): FileState[] {
    return this.model.fileStates().filter((f) => {
      if (this.filters.toReviewOnly && !this.model.isPending(f)) return false;
      if (this.filters.claudeOnly && f.pending.length === 0 && f.hiddenMine > 0 && !f.content)
        return false;
      return true;
    });
  }

  getChildren(node?: ChangesNode): ChangesNode[] {
    if (node?.kind === 'group')
      return node.files.map((file) => ({ kind: 'file', file, parent: node.id, turn: node.turn }));
    if (node) return [];
    const files = this.visibleFiles();
    const s = settings();
    if (s.groupBy === 'flat') return files.map((file) => ({ kind: 'file', file }));
    if (s.groupBy === 'folder') return this.byFolder(files);
    return this.byTurn(files, s.hideFormatting);
  }

  private byFolder(files: FileState[]): ChangesNode[] {
    const groups = new Map<string, FileState[]>();
    for (const f of files) {
      const dir = isOutsideWorkspace(f.entry.path)
        ? 'Outside workspace'
        : path.posix.dirname(f.entry.path);
      groups.set(dir, [...(groups.get(dir) ?? []), f]);
    }
    return [...groups.entries()]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([dir, fs]) => ({
        kind: 'group',
        id: `dir:${dir}`,
        label: dir === '.' ? '(root)' : dir,
        description: this.countLabel(fs),
        files: fs,
        collapsed: false,
        icon: 'folder',
      }));
  }

  private byTurn(files: FileState[], hideFormatting: boolean): ChangesNode[] {
    const view = this.model.active?.view;
    const turns = new Map<number, TurnEntry>((view?.turns ?? []).map((t) => [t.turn, t]));
    const byTurn = new Map<number, FileState[]>();
    const formatting = new Map<string, FileState[]>();
    const other = new Map<number, FileState[]>();
    const generated: FileState[] = [];
    const outside: FileState[] = [];
    for (const f of files) {
      if (isOutsideWorkspace(f.entry.path)) outside.push(f);
      else if (hideFormatting && f.entry.formatterOnly) {
        const cmd = f.entry.changes[0]?.command ?? 'formatter';
        formatting.set(cmd, [...(formatting.get(cmd) ?? []), f]);
      } else if (hideFormatting && f.entry.generated) generated.push(f);
      else {
        // Changed only outside Claude's tool calls: its own group per prompt.
        const target = f.entry.authors.every((a) => a === 'external') ? other : byTurn;
        // A file changed by several prompts is listed under each of them.
        for (const n of f.entry.turns.length ? f.entry.turns : [f.entry.firstTurn]) {
          if (this.filters.toReviewOnly && !f.pendingTurns.has(n)) continue;
          target.set(n, [...(target.get(n) ?? []), f]);
          if (!byTurn.has(n)) byTurn.set(n, []);
        }
      }
    }
    const nodes: ChangesNode[] = [];
    for (const [n, fs] of [...byTurn.entries()].toSorted(([a], [b]) => a - b)) {
      const t = turns.get(n);
      if (fs.length === 0) {
        const ext = other.get(n);
        if (ext?.length) nodes.push(this.otherGroup(n, ext));
        continue;
      }
      const prompt = (t?.prompt ?? '').replace(/\s+/g, ' ').trim();
      const tip = new vscode.MarkdownString();
      tip.appendMarkdown(
        `**Turn ${n}**${t?.durationMs ? ` · ${fmtDuration(t.durationMs)}` : ''}\n\n`,
      );
      if (prompt) tip.appendMarkdown(`**You:** ${escapeMd(truncate(prompt, 600))}\n\n`);
      if (t?.summary) tip.appendMarkdown(`**Claude:** ${escapeMd(truncate(t.summary, 1200))}`);
      nodes.push({
        kind: 'group',
        id: `turn:${n}`,
        label: `T${n}${prompt ? ` "${truncate(prompt, 60)}"` : ''}`,
        description: `${t?.durationMs ? `${fmtDuration(t.durationMs)} · ` : ''}${this.countLabel(fs, n)}`,
        tooltip: tip,
        files: fs,
        collapsed: false,
        icon: 'comment',
        turn: n,
      });
      const ext = other.get(n);
      if (ext?.length) nodes.push(this.otherGroup(n, ext));
    }
    for (const [cmd, fs] of formatting) {
      nodes.push({
        kind: 'group',
        id: `fmt:${cmd}`,
        label: `Formatting · Bash: ${truncate(cmd, 50)}`,
        description: this.countLabel(fs),
        files: fs,
        collapsed: true,
        icon: 'symbol-color',
      });
    }
    if (generated.length) {
      nodes.push({
        kind: 'group',
        id: 'generated',
        label: 'Generated / lockfiles',
        description: this.countLabel(generated),
        files: generated,
        collapsed: true,
        icon: 'gear',
      });
    }
    if (outside.length) {
      nodes.push({
        kind: 'group',
        id: 'outside',
        label: 'Outside workspace',
        description: this.countLabel(outside),
        files: outside,
        collapsed: false,
        icon: 'link-external',
      });
    }
    return nodes;
  }

  getTreeItem(node: ChangesNode): vscode.TreeItem {
    if (node.kind === 'group') {
      const item = new vscode.TreeItem(
        node.label,
        node.collapsed
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.Expanded,
      );
      item.id = node.id;
      item.description = node.description;
      item.tooltip = node.tooltip;
      item.iconPath = node.icon ? new vscode.ThemeIcon(node.icon) : undefined;
      const pending =
        node.turn === undefined
          ? node.files.some((f) => this.model.isPending(f))
          : node.files.some((f) => this.pendingIn(f, node.turn));
      item.contextValue = `${node.turn === undefined ? 'group' : 'turn'}${pending ? '-pending' : ''}`;
      return item;
    }
    const f = node.file;
    const item = new vscode.TreeItem(f.uri, vscode.TreeItemCollapsibleState.None);
    item.id = `${node.parent ?? ''}|${f.entry.path}`;
    item.label = path.basename(f.entry.path);
    const dir = isOutsideWorkspace(f.entry.path)
      ? path.dirname(f.entry.path)
      : path.posix.dirname(f.entry.path);
    const t = node.turn === undefined ? undefined : f.turnStats.get(node.turn);
    const pending = this.pendingIn(f, node.turn);
    // What is left to review; the chat's (and the prompt's) totals are in the tooltip.
    const left = this.model.pendingStats(f, node.turn);
    const counts = f.content ? f.content : pending ? `+${left.added} −${left.removed}` : '✓';
    const warn = pending && f.attention.length ? '⚠ ' : '';
    item.description = `${warn}${counts}  ${dir === '.' ? '' : truncate(dir, 40)}`.trimEnd();
    item.tooltip = fileTooltip(f, pending, node.turn, t);
    item.contextValue = [
      'file',
      pending ? 'pending' : 'reviewed',
      f.restorable ? 'restorable' : '',
      node.turn === undefined ? '' : 'inturn',
    ]
      .filter(Boolean)
      .join('-');
    item.command = {
      command: 'changetrail.openFile',
      title: 'Open changes',
      arguments: [f.uri.toString()],
    };
    return item;
  }

  /** Files a prompt changed outside the tool calls ChangeTrail saw. */
  private otherGroup(n: number, files: FileState[]): ChangesNode {
    return {
      kind: 'group',
      id: `other:${n}`,
      label: `T${n} · Other changes`,
      description: this.countLabel(files, n),
      tooltip: new vscode.MarkdownString(
        'Files that changed while this prompt ran, but not through a tool call ChangeTrail saw: an MCP tool, a background process (dev server, code generator), or you editing meanwhile.',
      ),
      files,
      collapsed: false,
      icon: 'question',
      turn: n,
    };
  }

  /** `2 of 5 to review`, or `5 files ✓` once all are reviewed. */
  private countLabel(files: FileState[], turn?: number): string {
    const left = files.filter((f) => this.pendingIn(f, turn)).length;
    if (left === 0) return `${files.length} file${files.length === 1 ? '' : 's'} ✓`;
    return `${left} of ${files.length} to review`;
  }

  /** Whether the file has changes to review (from this prompt, under a prompt's group). */
  private pendingIn(f: FileState, turn: number | undefined): boolean {
    if (!this.model.isPending(f)) return false;
    return turn === undefined || f.pendingTurns.has(turn);
  }

  getParent(node: ChangesNode): ChangesNode | undefined {
    if (node.kind !== 'file' || !node.parent) return undefined;
    return this.getChildren().find((n) => n.kind === 'group' && n.id === node.parent);
  }

  dispose(): void {
    this.sub.dispose();
    this.view.dispose();
    this.emitter.dispose();
  }
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_[\]<>]/g, '\\$&');
}

function fileTooltip(
  f: FileState,
  pending: boolean,
  turn?: number,
  turnStats?: { added: number; removed: number },
): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const name = f.entry.oldPath ? `${f.entry.oldPath} → ${f.entry.path}` : f.entry.path;
  md.appendMarkdown(`**${escapeMd(name)}** · ${STATUS_WORD[f.status]}\n\n`);
  if (f.content) md.appendMarkdown(`Content not stored (${f.content}).\n\n`);
  else {
    if (turnStats) md.appendMarkdown(`+${turnStats.added} −${turnStats.removed} in T${turn} · `);
    md.appendMarkdown(
      `+${f.totals.added} −${f.totals.removed} in this chat · ${pending ? `${f.pending.length} to review` : 'reviewed'}\n\n`,
    );
  }
  md.appendMarkdown(
    `Turns: ${f.entry.turns.map((t) => `T${t}`).join(', ')} · ${f.entry.changes.length} step${f.entry.changes.length === 1 ? '' : 's'}`,
  );
  const authors = f.entry.authors.map((a) =>
    a === 'claude-bash' ? 'Claude·Bash' : a === 'external' ? 'Other' : 'Claude·Edit',
  );
  md.appendMarkdown(` · ${authors.join(', ')}`);
  if (f.entry.agentTypes.length) md.appendMarkdown(` · subagent: ${f.entry.agentTypes.join(', ')}`);
  if (pending && f.attention.length)
    md.appendMarkdown(
      `\n\n$(warning) **Needs attention:** ${f.attention.map((a) => escapeMd(a.label)).join(' · ')}`,
    );
  if (f.hiddenMine)
    md.appendMarkdown(
      `\n\n${f.hiddenMine} change${f.hiddenMine === 1 ? '' : 's'} you made yourself (not listed).`,
    );
  const other = f.entry.drifts.find((d) => d.author === 'other-chat');
  if (other) md.appendMarkdown('\n\n$(warning) Also changed by another chat.');
  md.supportThemeIcons = true;
  return md;
}
