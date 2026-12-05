import * as vscode from 'vscode';
import { sessionTitle, truncate } from '@chatdiff/core';
import type { ChatModel } from '../model/chatModel';

/** `$(diff) 20 files +1345 −768 · 12 to review` → opens the Changes view. */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(
    'chatdiff.status',
    vscode.StatusBarAlignment.Left,
    50,
  );
  private readonly sub: vscode.Disposable;

  constructor(private readonly model: ChatModel) {
    this.item.name = 'ChatDiff';
    this.item.command = 'chatdiff.changes.focus';
    this.sub = model.onDidChange(() => this.update());
    this.update();
  }

  private update(): void {
    const active = this.model.active;
    const t = this.model.totals();
    if (!active || t.files === 0) {
      this.item.hide();
      return;
    }
    this.item.text = `$(diff) ${t.files} file${t.files === 1 ? '' : 's'} +${t.added} −${t.removed}${t.toReview ? ` · ${t.toReview} to review` : ' · reviewed'}`;
    this.item.tooltip = `ChatDiff: "${truncate(sessionTitle(active.meta), 80)}"\nClick to review this chat's changes.`;
    this.item.show();
  }

  dispose(): void {
    this.sub.dispose();
    this.item.dispose();
  }
}

/** Badge + color on the active chat's files in Explorer and editor tabs. */
export class ChatFileDecorations implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.emitter.event;
  private shown = new Set<string>();
  private readonly subs: vscode.Disposable[];

  constructor(private readonly model: ChatModel) {
    this.subs = [
      vscode.window.registerFileDecorationProvider(this),
      model.onDidChange(() => this.update()),
    ];
  }

  private update(): void {
    const next = new Set(this.model.fileStates().map((f) => f.uri.toString()));
    const changed = new Set([...this.shown, ...next]);
    this.shown = next;
    this.emitter.fire([...changed].map((u) => vscode.Uri.parse(u)));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const f = this.model.fileForUri(uri);
    if (!f || !this.model.active) return undefined;
    const pending = this.model.isPending(f);
    return {
      badge: pending ? '◆' : '✓',
      tooltip: `Changed by Claude in "${truncate(sessionTitle(this.model.active.meta), 60)}"${pending ? ` · ${f.pending.length} to review` : ' · reviewed'}`,
      color: pending ? new vscode.ThemeColor('chatdiff.fileBadgeForeground') : undefined,
      propagate: false,
    };
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}
