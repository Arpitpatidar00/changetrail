import * as vscode from 'vscode';
import type { ChatModel } from '../model/chatModel';
import { chipText, hunkLineRange } from './decorations';

/**
 * "✓ Accept | ✕ Reject" above each pending change, as agent reviews show it.
 * Each carries the document version for the stale guard; the rest (original,
 * Ask Claude, authorship) is in the hover.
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
    if (!f || !this.model.active) return [];
    const uri = doc.uri.toString();
    const top = new vscode.Range(0, 0, 0, 0);
    // File-level actions live in the editor title bar; a top lens only when
    // per-change review is not possible.
    if (f.content && f.pending.length > 0)
      return [
        new vscode.CodeLens(top, { title: '$(info) Content not stored', command: '' }),
        new vscode.CodeLens(top, {
          title: 'Accept file',
          command: 'changetrail.acceptFile',
          arguments: [uri],
        }),
      ];
    if (f.large && f.pending.length > 0)
      return [
        new vscode.CodeLens(top, {
          title: `$(diff) ${f.pending.length} changes · open diff (large file)`,
          command: 'changetrail.openDiff',
          arguments: [uri],
        }),
      ];
    // "✓ Accept | ✕ Reject" above each change; VS Code draws the separator.
    const lenses: vscode.CodeLens[] = [];
    for (const ph of f.pending) {
      const r = hunkLineRange(doc, ph);
      const at = new vscode.Range(r.start.line, 0, r.start.line, 0);
      const args = [uri, ph.id, doc.version];
      const chips = chipText(ph.origins, true);
      if (ph.attention.length)
        lenses.push(
          new vscode.CodeLens(at, {
            title: `$(warning) ${ph.attention.map((a) => a.label).join(' · ')}`,
            command: '',
            tooltip: 'Needs attention: look at this change before trusting the rest',
          }),
        );
      lenses.push(
        new vscode.CodeLens(at, {
          title: '$(check) Accept',
          command: 'changetrail.acceptChange',
          arguments: args,
          tooltip: `Keep this change (Ctrl/Cmd+; Y)${chips ? ` · ${chips}` : ''}`,
        }),
        new vscode.CodeLens(at, {
          title: '$(close) Reject',
          command: 'changetrail.rejectChange',
          arguments: args,
          tooltip: 'Undo this change (Ctrl/Cmd+; N)',
        }),
      );
    }
    return lenses;
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
