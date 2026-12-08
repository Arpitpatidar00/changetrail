import path from 'node:path';
import * as vscode from 'vscode';
import {
  absolutePath,
  diffTexts,
  isFormatterCommand,
  stats,
  stripBom,
  truncate,
  type FileChangeEvent,
  type Step,
  type TurnEntry,
} from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';
import { fmtDuration } from '../util/format';

type Node =
  | { kind: 'turn'; turn: TurnEntry }
  | { kind: 'summary'; turn: TurnEntry }
  | { kind: 'step'; step: Step; turn: number }
  | { kind: 'change'; change: FileChangeEvent; step: Step };

/** Turns → steps → per-step diffs, in the order Claude made them. */
export class TimelineView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<Node>;
  private readonly sub: vscode.Disposable;
  private readonly stepStats = new Map<string, string>();

  constructor(private readonly model: ChatModel) {
    this.view = vscode.window.createTreeView('changetrail.timeline', {
      treeDataProvider: this,
      showCollapseAll: true,
    });
    this.sub = model.onDidChange(() => this.emitter.fire(undefined));
  }

  async getChildren(node?: Node): Promise<Node[]> {
    const active = this.model.active;
    if (!active) return [];
    if (!node) return active.view.turns.toReversed().map((turn) => ({ kind: 'turn', turn }));
    if (node.kind === 'turn') {
      await Promise.all(node.turn.steps.flatMap((s) => s.changes).map((c) => this.computeStats(c)));
      const steps: Node[] = node.turn.steps.map((step) => ({
        kind: 'step',
        step,
        turn: node.turn.turn,
      }));
      return node.turn.summary ? [{ kind: 'summary', turn: node.turn }, ...steps] : steps;
    }
    if (node.kind === 'step' && node.step.changes.length > 1) {
      return node.step.changes.map((change) => ({ kind: 'change', change, step: node.step }));
    }
    return [];
  }

  /** +/− of one recorded change (before → after), cached by blob pair. */
  private async computeStats(c: FileChangeEvent): Promise<void> {
    const key = `${c.before}:${c.after}`;
    if (this.stepStats.has(key) || !this.model.active) return;
    if (c.flags?.content) {
      this.stepStats.set(key, c.flags.content);
      return;
    }
    const blobs = this.model.active.root.blobs;
    const [a, b] = await Promise.all([blobs.text(c.before), blobs.text(c.after)]);
    const s = stats(diffTexts(stripBom(a ?? ''), stripBom(b ?? '')));
    this.stepStats.set(key, `+${s.added} −${s.removed}`);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    switch (node.kind) {
      case 'turn': {
        const t = node.turn;
        const prompt = (t.prompt ?? '').replace(/\s+/g, ' ').trim();
        const item = new vscode.TreeItem(
          `T${t.turn} ${prompt ? `"${truncate(prompt, 70)}"` : ''}`,
          vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = `turn:${t.turn}`;
        const files = new Set(t.steps.flatMap((s) => s.changes.map((c) => c.path))).size;
        const state = this.turnState(t);
        item.description = `${state === 'stopped' ? 'stopped · ' : ''}${t.durationMs ? `${fmtDuration(t.durationMs)} · ` : ''}${t.steps.length} step${t.steps.length === 1 ? '' : 's'} · ${files} file${files === 1 ? '' : 's'}`;
        const md = new vscode.MarkdownString();
        if (prompt) md.appendMarkdown(`**You:** ${esc(truncate(prompt, 800))}\n\n`);
        if (t.summary) md.appendMarkdown(`**Claude:** ${esc(truncate(t.summary, 1500))}`);
        if (state === 'stopped')
          md.appendMarkdown(
            `${t.summary || prompt ? '\n\n' : ''}_Ended without Claude's summary: the prompt was stopped, or Claude Code did not report its end._`,
          );
        item.tooltip = md;
        item.iconPath = new vscode.ThemeIcon(
          state === 'running' ? 'loading~spin' : state === 'stopped' ? 'debug-stop' : 'comment',
        );
        return item;
      }
      case 'summary': {
        const item = new vscode.TreeItem(
          `Claude: ${truncate((node.turn.summary ?? '').replace(/\s+/g, ' '), 120)}`,
        );
        item.id = `summary:${node.turn.turn}`;
        item.tooltip = new vscode.MarkdownString(esc(node.turn.summary ?? ''));
        item.iconPath = new vscode.ThemeIcon('sparkle');
        return item;
      }
      case 'step': {
        const s = node.step;
        const multi = s.changes.length > 1;
        const first = s.changes[0]!;
        const label = s.command
          ? `Bash: ${truncate(s.command, 60)}`
          : `${s.tool} ${path.basename(first.path)}`;
        const item = new vscode.TreeItem(
          label,
          multi ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
        );
        item.id = `step:${s.toolUseId}`;
        const st = multi
          ? `${s.changes.length} files`
          : (this.stepStats.get(`${first.before}:${first.after}`) ?? '');
        item.description = [st, s.agentType && `subagent: ${s.agentType}`, s.failed && 'failed']
          .filter(Boolean)
          .join(' · ');
        item.iconPath = new vscode.ThemeIcon(
          s.command ? (isFormatterCommand(s.command) ? 'symbol-color' : 'terminal') : 'edit',
        );
        item.tooltip = s.command
          ? new vscode.MarkdownString().appendCodeblock(s.command, 'sh')
          : first.path;
        if (!multi) item.command = stepCommand(first, s);
        return item;
      }
      case 'change': {
        const c = node.change;
        const item = new vscode.TreeItem(path.basename(c.path));
        item.id = `change:${node.step.toolUseId}:${c.path}`;
        item.description = `${this.stepStats.get(`${c.before}:${c.after}`) ?? ''}  ${path.posix.dirname(c.path)}`;
        if (this.model.active)
          item.resourceUri = vscode.Uri.file(absolutePath(c.path, this.model.active.root.root));
        item.command = stepCommand(c, node.step);
        return item;
      }
    }
  }

  /**
   * `running` only for the newest turn of a live chat; a turn that never got its
   * end (Stop does not fire on interrupt) is `stopped`, not spinning forever.
   */
  private turnState(t: TurnEntry): 'running' | 'stopped' | 'done' {
    if (t.interrupted) return 'stopped';
    if (t.endedAt) return 'done';
    const active = this.model.active;
    const newest = active?.view.turns.at(-1)?.turn === t.turn;
    return active && newest && this.model.isLive(active.meta, active.view) ? 'running' : 'stopped';
  }

  dispose(): void {
    this.sub.dispose();
    this.view.dispose();
    this.emitter.dispose();
  }
}

function stepCommand(c: FileChangeEvent, s: Step): vscode.Command {
  return {
    command: 'changetrail.openStepDiff',
    title: 'Open step diff',
    arguments: [c.path, c.before, c.after, `T${s.turn} · ${s.command ? 'Bash' : s.tool}`],
  };
}

function esc(s: string): string {
  return s.replace(/[\\`*_[\]<>]/g, '\\$&');
}
