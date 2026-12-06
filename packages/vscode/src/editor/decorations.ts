import * as vscode from 'vscode';
import { lineContent, originLabel, truncate, type Origin } from '@changetrail/core';
import type { ChatModel, FileState, PendingHunk } from '../model/chatModel';
import { BASE_SCHEME } from './contentProvider';

const added = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  backgroundColor: new vscode.ThemeColor('changetrail.addedLineBackground'),
  overviewRulerColor: new vscode.ThemeColor('changetrail.addedGutter'),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
});

const removedAbove = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  borderWidth: '2px 0 0 0',
  borderStyle: 'solid',
  borderColor: new vscode.ThemeColor('changetrail.removedForeground'),
  overviewRulerColor: new vscode.ThemeColor('changetrail.removedForeground'),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
});

const removedBelow = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  borderWidth: '0 0 2px 0',
  borderStyle: 'solid',
  borderColor: new vscode.ThemeColor('changetrail.removedForeground'),
  overviewRulerColor: new vscode.ThemeColor('changetrail.removedForeground'),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
});

const note = vscode.window.createTextEditorDecorationType({});

/** Line span (0-based, inclusive) a pending hunk occupies in the live document. */
export function hunkLineRange(doc: vscode.TextDocument, ph: PendingHunk): vscode.Range {
  const h = ph.hunk;
  if (h.newLines === 0) {
    const line = Math.min(h.newStart, Math.max(0, doc.lineCount - 1));
    return new vscode.Range(line, 0, line, 0);
  }
  const last = Math.min(h.newStart + h.newLines - 1, doc.lineCount - 1);
  return new vscode.Range(h.newStart, 0, last, doc.lineAt(last).text.length);
}

function removedSummary(ph: PendingHunk): string {
  const n = ph.hunk.oldLines;
  const first = lineContent(ph.hunk.removed[0] ?? '').trim();
  return `${n} line${n === 1 ? '' : 's'} removed${first ? ` — ${truncate(first, 60)}` : ''}`;
}

export function chipText(origins: readonly Origin[], turn?: boolean): string {
  const labels = [
    ...new Set(origins.map((o) => `${turn && o.turn ? `T${o.turn} · ` : ''}${originLabel(o)}`)),
  ];
  return labels.join(', ');
}

/** Decorates chat changes in normal editors ("highlights" mode). */
export class DecorationController implements vscode.Disposable, vscode.HoverProvider {
  private readonly subs: vscode.Disposable[] = [];

  constructor(private readonly model: ChatModel) {
    this.subs.push(
      model.onDidChange(() => this.updateAll()),
      vscode.window.onDidChangeVisibleTextEditors(() => this.updateAll()),
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      vscode.languages.registerHoverProvider({ scheme: 'file' }, this),
    );
    this.updateAll();
  }

  /** Editors that are the modified side of a diff (its left side is our base doc). */
  private inDiff(editor: vscode.TextEditor): boolean {
    return vscode.window.visibleTextEditors.some(
      (e) =>
        e !== editor &&
        e.viewColumn === editor.viewColumn &&
        (e.document.uri.scheme === BASE_SCHEME || e.document.uri.scheme === 'git'),
    );
  }

  updateAll(): void {
    for (const editor of vscode.window.visibleTextEditors) this.update(editor);
    this.updateContext();
  }

  private updateContext(): void {
    const ed = vscode.window.activeTextEditor;
    const f = ed && this.model.fileForUri(ed.document.uri);
    void vscode.commands.executeCommand(
      'setContext',
      'changetrail.editorHasChanges',
      !!f && f.pending.length > 0,
    );
  }

  update(editor: vscode.TextEditor): void {
    const f = this.model.fileForUri(editor.document.uri);
    const clear = () => {
      for (const t of [added, removedAbove, removedBelow, note]) editor.setDecorations(t, []);
    };
    if (!f || f.large || f.pending.length === 0 || this.inDiff(editor)) return clear();
    const doc = editor.document;
    const addedRanges: vscode.DecorationOptions[] = [];
    const above: vscode.DecorationOptions[] = [];
    const below: vscode.DecorationOptions[] = [];
    const notes: vscode.DecorationOptions[] = [];
    for (const ph of f.pending) {
      const h = ph.hunk;
      if (h.newLines > 0) {
        const r = hunkLineRange(doc, ph);
        addedRanges.push({ range: r });
        if (h.oldLines > 0) {
          notes.push({
            range: new vscode.Range(
              r.start.line,
              Number.MAX_SAFE_INTEGER,
              r.start.line,
              Number.MAX_SAFE_INTEGER,
            ),
            renderOptions: {
              after: {
                contentText: `  ↺ replaced ${h.oldLines} line${h.oldLines === 1 ? '' : 's'}`,
                color: new vscode.ThemeColor('editorCodeLens.foreground'),
                fontStyle: 'italic',
              },
            },
          });
        }
      } else {
        const atEnd = h.newStart >= doc.lineCount;
        const line = Math.min(h.newStart, doc.lineCount - 1);
        const range = new vscode.Range(line, 0, line, 0);
        (atEnd ? below : above).push({ range });
        notes.push({
          range: new vscode.Range(line, Number.MAX_SAFE_INTEGER, line, Number.MAX_SAFE_INTEGER),
          renderOptions: {
            after: {
              contentText: `  ⌫ ${removedSummary(ph)}`,
              color: new vscode.ThemeColor('changetrail.removedForeground'),
              fontStyle: 'italic',
            },
          },
        });
      }
    }
    editor.setDecorations(added, addedRanges);
    editor.setDecorations(removedAbove, above);
    editor.setDecorations(removedBelow, below);
    editor.setDecorations(note, notes);
  }

  /** Hover on a changed line: what it replaced, who made it, and actions. */
  provideHover(doc: vscode.TextDocument, pos: vscode.Position): vscode.Hover | undefined {
    const f = this.model.fileForUri(doc.uri);
    if (!f || f.large) return undefined;
    const idx = f.pending.findIndex((ph) => {
      const r = hunkLineRange(doc, ph);
      return pos.line >= r.start.line && pos.line <= r.end.line;
    });
    const ph = f.pending[idx];
    if (!ph) return undefined;
    return new vscode.Hover(hoverMarkdown(f, ph, idx, doc), hunkLineRange(doc, ph));
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    for (const t of [added, removedAbove, removedBelow, note]) t.dispose();
  }
}

export function hoverMarkdown(
  f: FileState,
  ph: PendingHunk,
  idx: number,
  doc: vscode.TextDocument,
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = {
    enabledCommands: [
      'changetrail.acceptChange',
      'changetrail.rejectChange',
      'changetrail.showOriginal',
      'changetrail.askClaude',
    ],
  };
  md.supportHtml = false;
  const chips = chipText(ph.origins, true);
  md.appendMarkdown(
    `**ChangeTrail** · change ${idx + 1} of ${f.pending.length}${chips ? ` · ${chips}` : ''}\n\n`,
  );
  if (ph.hunk.oldLines > 0) {
    md.appendMarkdown(ph.hunk.newLines > 0 ? 'Replaced:\n' : 'Removed:\n');
    const shown = ph.hunk.removed.slice(0, 30).map(lineContent).join('\n');
    md.appendCodeblock(
      shown + (ph.hunk.removed.length > 30 ? `\n… ${ph.hunk.removed.length - 30} more` : ''),
      doc.languageId,
    );
  } else {
    md.appendMarkdown(`Added ${ph.hunk.newLines} line${ph.hunk.newLines === 1 ? '' : 's'}.\n\n`);
  }
  const args = encodeURIComponent(JSON.stringify([doc.uri.toString(), ph.id, doc.version]));
  md.appendMarkdown(
    `\n[$(check) Accept](command:changetrail.acceptChange?${args}) · [$(close) Reject](command:changetrail.rejectChange?${args}) · [↺ Original](command:changetrail.showOriginal?${args}) · [$(comment-discussion) Ask Claude](command:changetrail.askClaude?${args})`,
  );
  return md;
}
