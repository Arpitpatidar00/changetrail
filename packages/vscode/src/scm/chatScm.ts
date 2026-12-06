import * as vscode from 'vscode';
import { sessionTitle, truncate } from '@changetrail/core';
import type { ChatModel, FileState } from '../model/chatModel';
import { settings } from '../util/settings';
import { baseUri } from '../editor/contentProvider';

/**
 * Source Control view "Claude chat": To review / Reviewed groups, a commit
 * box that commits only this chat, and optional quick diff in the gutter.
 */
export class ChatScm implements vscode.Disposable, vscode.QuickDiffProvider {
  private sc: vscode.SourceControl | undefined;
  private toReview: vscode.SourceControlResourceGroup | undefined;
  private reviewed: vscode.SourceControlResourceGroup | undefined;
  private root: string | undefined;
  private readonly subs: vscode.Disposable[];

  constructor(private readonly model: ChatModel) {
    this.subs = [
      model.onDidChange(() => this.update()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('changetrail.quickDiff')) this.update(true);
      }),
    ];
  }

  get inputBox(): vscode.SourceControlInputBox | undefined {
    return this.sc?.inputBox;
  }

  private ensure(root: string, recreate: boolean): vscode.SourceControl {
    if (this.sc && this.root === root && !recreate) return this.sc;
    this.sc?.dispose();
    this.root = root;
    const sc = vscode.scm.createSourceControl('changetrail', 'Claude chat', vscode.Uri.file(root));
    sc.acceptInputCommand = { command: 'changetrail.commitChat', title: 'Commit chat changes' };
    if (settings().quickDiff) sc.quickDiffProvider = this;
    this.toReview = sc.createResourceGroup('toReview', 'To review');
    this.reviewed = sc.createResourceGroup('reviewed', 'Reviewed');
    this.toReview.hideWhenEmpty = true;
    this.reviewed.hideWhenEmpty = true;
    this.sc = sc;
    return sc;
  }

  private update(recreate = false): void {
    const active = this.model.active;
    if (!active || this.model.fileStates().length === 0) {
      this.sc?.dispose();
      this.sc = undefined;
      return;
    }
    const sc = this.ensure(active.root.root, recreate);
    const title = truncate(sessionTitle(active.meta), 60);
    sc.inputBox.placeholder = `Commit message for "${title}" (only this chat's changes)`;
    const files = this.model.fileStates();
    const state = (f: FileState): vscode.SourceControlResourceState => ({
      resourceUri: f.uri,
      command: {
        command: 'changetrail.openFile',
        title: 'Open changes',
        arguments: [f.uri.toString()],
      },
      decorations: {
        strikeThrough: f.status === 'D',
        faded: !this.model.isPending(f),
        tooltip: `${f.status} · +${f.totals.added} −${f.totals.removed} · T${f.entry.turns.join(', T')}`,
      },
      contextValue: f.restorable ? 'restorable' : '',
    });
    this.toReview!.resourceStates = files.filter((f) => this.model.isPending(f)).map(state);
    this.reviewed!.resourceStates = files.filter((f) => !this.model.isPending(f)).map(state);
    sc.count = this.toReview!.resourceStates.length;
  }

  provideOriginalResource(uri: vscode.Uri): vscode.Uri | undefined {
    return this.model.fileForUri(uri) ? baseUri(uri.fsPath) : undefined;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.sc?.dispose();
  }
}
