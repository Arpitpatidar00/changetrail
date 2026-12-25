import * as vscode from 'vscode';
import { sessionTitle, truncate } from '@changetrail/core';
import type { ChatModel, FileState } from '../model/chatModel';
import { settings } from '../util/settings';
import { baseUri } from '../editor/contentProvider';

/**
 * Source Control view "Claude chat": the files still to review, a commit box
 * that commits only this chat, and optional quick diff in the gutter. Reviewed
 * files are not listed: Git's own Changes list right above already has them.
 */
export class ChatScm implements vscode.Disposable, vscode.QuickDiffProvider {
  private sc: vscode.SourceControl | undefined;
  private toReview: vscode.SourceControlResourceGroup | undefined;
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

  /** Paths listed in the view now (for tests). */
  listedFiles(): string[] {
    return this.toReview?.resourceStates.map((r) => r.resourceUri.fsPath) ?? [];
  }

  private ensure(root: string, recreate: boolean): vscode.SourceControl {
    if (this.sc && this.root === root && !recreate) return this.sc;
    this.sc?.dispose();
    this.root = root;
    const sc = vscode.scm.createSourceControl('changetrail', 'Claude chat', vscode.Uri.file(root));
    sc.acceptInputCommand = { command: 'changetrail.commitChat', title: 'Commit chat changes' };
    if (settings().quickDiff) sc.quickDiffProvider = this;
    this.toReview = sc.createResourceGroup('toReview', 'To review');
    this.toReview.hideWhenEmpty = true;
    this.sc = sc;
    return sc;
  }

  private update(recreate = false): void {
    const active = this.model.active;
    if (!active || this.model.fileStates().length === 0) {
      this.sc?.dispose();
      this.sc = undefined;
      this.toReview = undefined;
      return;
    }
    const sc = this.ensure(active.root.root, recreate);
    const title = truncate(sessionTitle(active.meta), 60);
    sc.inputBox.placeholder = `Commit message for "${title}" (only this chat's changes)`;
    this.toReview!.resourceStates = this.model
      .fileStates()
      .filter((f) => this.model.isPending(f))
      .map(resourceState);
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

function resourceState(f: FileState): vscode.SourceControlResourceState {
  return {
    resourceUri: f.uri,
    command: {
      command: 'changetrail.openFile',
      title: 'Open changes',
      arguments: [f.uri.toString()],
    },
    decorations: {
      strikeThrough: f.status === 'D',
      tooltip: `${f.status} · +${f.totals.added} −${f.totals.removed} · T${f.entry.turns.join(', T')}`,
    },
    contextValue: f.restorable ? 'restorable' : '',
  };
}
