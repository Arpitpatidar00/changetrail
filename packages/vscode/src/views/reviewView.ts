import path from 'node:path';
import * as vscode from 'vscode';
import { sessionTitle } from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';

/**
 * One file row of the review card: a file with changes still to review.
 * `added`/`removed` count only those changes. Text only: the webview renders it via textContent.
 */
export interface ReviewRow {
  uri: string;
  name: string;
  dir: string;
  status: string;
  added: number;
  removed: number;
  pending: boolean;
  /** Needs-attention labels ("removes 2 assertions"). */
  attention: string[];
}

/** What the card shows; also returned by the extension API for tests. */
export interface ReviewSnapshot {
  title: string;
  /** Files the chat changed, and its line totals (baseline → now). */
  files: number;
  added: number;
  removed: number;
  /** Files with changes still to review, and the lines in those changes. */
  toReview: number;
  pendingAdded: number;
  pendingRemoved: number;
  /** Only the files still to review: accepted files leave the card. */
  rows: ReviewRow[];
  /** Files still to review that need a closer look. */
  attention: number;
}

/** Commands the card may run, and nothing else. */
const ACTIONS: Record<string, string> = {
  open: 'changetrail.openFile',
  acceptFile: 'changetrail.acceptFile',
  rejectFile: 'changetrail.rejectFile',
  acceptAll: 'changetrail.acceptAll',
  rejectAll: 'changetrail.rejectAll',
  review: 'changetrail.nextChange',
  walkthrough: 'changetrail.walkthrough',
  openAll: 'changetrail.openAllChanges',
};

export function reviewSnapshot(model: ChatModel): ReviewSnapshot | undefined {
  const active = model.active;
  if (!active) return undefined;
  const t = model.totals();
  let pendingAdded = 0;
  let pendingRemoved = 0;
  const rows = model
    .fileStates()
    .filter((f) => model.isPending(f))
    .map((f) => {
      const p = model.pendingStats(f);
      pendingAdded += p.added;
      pendingRemoved += p.removed;
      const dir = path.posix.dirname(f.entry.path);
      return {
        uri: f.uri.toString(),
        name: path.posix.basename(f.entry.path),
        dir: dir === '.' ? '' : dir,
        status: f.status,
        added: p.added,
        removed: p.removed,
        pending: true,
        attention: f.attention.map((a) => a.label),
      };
    });
  return {
    title: sessionTitle(active.meta, 80),
    files: t.files,
    added: t.added,
    removed: t.removed,
    toReview: t.toReview,
    pendingAdded,
    pendingRemoved,
    rows,
    attention: rows.filter((r) => r.attention.length > 0).length,
  };
}

/**
 * The review card: the files with changes still to review, their line counts,
 * Accept/Reject per file on hover, and Reject all / Accept all. Once everything
 * is reviewed it collapses to "All changes reviewed".
 */
export class ReviewView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly id = 'changetrail.review';
  private view: vscode.WebviewView | undefined;
  private readonly subs: vscode.Disposable[];

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly model: ChatModel,
  ) {
    this.subs = [
      vscode.window.registerWebviewViewProvider(ReviewView.id, this),
      model.onDidChange(() => this.post()),
    ];
  }

  snapshot(): ReviewSnapshot | undefined {
    return reviewSnapshot(this.model);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.ctx.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m: { type?: string; uri?: string }) => {
      if (m.type === 'ready') return this.post();
      const command = m.type ? ACTIONS[m.type] : undefined;
      if (!command) return;
      // A row's uri must be one of the chat's files, never an arbitrary path.
      const uri = m.uri && this.model.fileStates().some((f) => f.uri.toString() === m.uri);
      if (m.uri && !uri) return;
      void vscode.commands.executeCommand(command, ...(m.uri ? [m.uri] : []));
    });
    view.onDidChangeVisibility(() => this.post());
    view.onDidDispose(() => (this.view = undefined));
  }

  private post(): void {
    if (!this.view?.visible) return;
    void this.view.webview.postMessage({ type: 'state', state: this.snapshot() ?? null });
  }

  private html(w: vscode.Webview, media: vscode.Uri): string {
    const css = w.asWebviewUri(vscode.Uri.joinPath(media, 'review.css'));
    const js = w.asWebviewUri(vscode.Uri.joinPath(media, 'review.js'));
    const csp = `default-src 'none'; style-src ${w.cspSource}; script-src ${w.cspSource}; font-src ${w.cspSource};`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body>
<main id="app" aria-live="polite"></main>
<script src="${js}"></script>
</body>
</html>`;
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
  }
}
