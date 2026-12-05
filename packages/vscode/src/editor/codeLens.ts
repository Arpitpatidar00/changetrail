import * as vscode from 'vscode';
import { sessionTitle, truncate } from '@chatdiff/core';
import type { ChatModel } from '../model/chatModel';
import { chipText, hunkLineRange } from './decorations';

/**
 * Lenses above each pending change (✓ Accept · ✗ Reject · ↺ Original · 💬 Ask)
 * and one per file. Each carries the document version for the stale guard.
 */
export class ChatCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(private readonly model: ChatModel) {
    this.sub = model.onDidChange(() => this.emitter.fire());
  }

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    const f = this.model.fileForUri(doc.uri);
    const active = this.model.active;
    if (!f || !active || (f.pending.length === 0 && !f.content)) return [];
    const lenses: vscode.CodeLens[] = [];
    const top = new vscode.Range(0, 0, 0, 0);
    const turns = f.entry.turns.map((t) => `T${t}`).join(', ');
    const count = f.content
      ? 'content not stored'
      : `${f.pending.length} change${f.pending.length === 1 ? '' : 's'}`;
    const uri = doc.uri.toString();
    lenses.push(
      new vscode.CodeLens(top, {
        title: `$(diff) ${count} from "${truncate(sessionTitle(active.meta), 40)}" (${turns})`,
        command: '',
      }),
      new vscode.CodeLens(top, {
        title: 'Accept file',
        command: 'chatdiff.acceptFile',
        arguments: [uri],
      }),
    );
    if (f.restorable)
      lenses.push(
        new vscode.CodeLens(top, {
          title: 'Reject file',
          command: 'chatdiff.rejectFile',
          arguments: [uri],
        }),
      );
    if (f.large)
      lenses.push(
        new vscode.CodeLens(top, {
          title: 'Open diff (large file)',
          command: 'chatdiff.openDiff',
          arguments: [uri],
        }),
      );
    lenses.push(
      new vscode.CodeLens(top, {
        title: 'Next file ▸',
        command: 'chatdiff.nextFile',
        arguments: [uri],
      }),
    );
    if (f.large) return lenses;

    f.pending.forEach((ph, i) => {
      const r = hunkLineRange(doc, ph);
      const at = new vscode.Range(r.start.line, 0, r.start.line, 0);
      const args = [uri, ph.id, doc.version];
      const chips = chipText(ph.origins, true);
      lenses.push(
        new vscode.CodeLens(at, {
          title: '$(check) Accept',
          command: 'chatdiff.acceptChange',
          arguments: args,
          tooltip: 'Keep this change (Ctrl/Cmd+; Y)',
        }),
        new vscode.CodeLens(at, {
          title: '$(discard) Reject',
          command: 'chatdiff.rejectChange',
          arguments: args,
          tooltip: 'Undo this change (Ctrl/Cmd+; N)',
        }),
        new vscode.CodeLens(at, {
          title: '↺ Original',
          command: 'chatdiff.showOriginal',
          arguments: args,
          tooltip: 'Compare with the original',
        }),
        new vscode.CodeLens(at, {
          title: '$(comment-discussion) Ask Claude',
          command: 'chatdiff.askClaude',
          arguments: args,
        }),
        new vscode.CodeLens(at, {
          title: `${i + 1}/${f.pending.length}${chips ? ` · ${chips}` : ''}${ph.whitespaceOnly ? ' · whitespace' : ''}`,
          command: '',
        }),
      );
    });
    return lenses;
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
