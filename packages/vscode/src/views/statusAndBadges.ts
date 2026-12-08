import * as vscode from 'vscode';
import { sessionTitle, truncate } from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';

/**
 * What is left to review in the chat (`$(diff) 3 to review +12 −4`, or
 * `$(check) reviewed`); whole-chat totals are in the tooltip. Opens the Changes view.
 */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(
    'changetrail.status',
    vscode.StatusBarAlignment.Left,
    50,
  );
  private readonly sub: vscode.Disposable;

  constructor(private readonly model: ChatModel) {
    this.item.name = 'ChangeTrail';
    this.item.command = 'changetrail.changes.focus';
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
    this.item.text = t.toReview
      ? `$(diff) ${t.toReview} to review +${t.pendingAdded} −${t.pendingRemoved}`
      : '$(check) reviewed';
    this.item.tooltip = [
      `ChangeTrail: "${truncate(sessionTitle(active.meta), 80)}"`,
      t.toReview
        ? `${t.toReview} file${t.toReview === 1 ? '' : 's'} to review (+${t.pendingAdded} −${t.pendingRemoved})`
        : 'All changes reviewed',
      `This chat: ${t.files} file${t.files === 1 ? '' : 's'} changed +${t.added} −${t.removed}`,
      "Click to review this chat's changes.",
    ].join('\n');
    this.item.show();
  }

  dispose(): void {
    this.sub.dispose();
    this.item.dispose();
  }
}

/** Badge + color on the active chat's files still to review, in Explorer and editor tabs. */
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
    const next = new Set(
      this.model
        .fileStates()
        .filter((f) => this.model.isPending(f))
        .map((f) => f.uri.toString()),
    );
    const changed = new Set([...this.shown, ...next]);
    this.shown = next;
    this.emitter.fire([...changed].map((u) => vscode.Uri.parse(u)));
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const f = this.model.fileForUri(uri);
    // Reviewed files get no badge: only what still needs a look stands out.
    if (!f || !this.model.active || !this.model.isPending(f)) return undefined;
    const n = f.pending.length;
    return {
      badge: '◆',
      tooltip: `Changed by Claude in "${truncate(sessionTitle(this.model.active.meta), 60)}" · ${n ? `${n} change${n === 1 ? '' : 's'}` : 'changes'} to review`,
      color: new vscode.ThemeColor('changetrail.fileBadgeForeground'),
      propagate: false,
    };
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.emitter.dispose();
  }
}
