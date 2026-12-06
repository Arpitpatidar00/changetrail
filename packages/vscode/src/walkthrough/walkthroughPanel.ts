import * as vscode from 'vscode';
import { isClaudeOrigin, lineContent, sessionTitle, truncate } from '@changetrail/core';
import type { ChatModel, FileState, PendingHunk } from '../model/chatModel';
import type { ReviewService } from '../review/reviewService';
import { chipText, hunkLineRange } from '../editor/decorations';

interface StepRef {
  file: FileState;
  ph: PendingHunk;
}

/** Message the webview renders. Untrusted text goes through textContent only. */
interface StepMessage {
  type: 'step';
  title: string;
  index: number;
  total: number;
  file: string;
  status: string;
  chips: string;
  turn?: number;
  prompt?: string;
  summary?: string;
  fileStats: string;
  removed: string[];
  added: string[];
}

const MAX_LINES = 200;

/** Pending changes across files, in the order Claude made them. */
export function orderedSteps(files: FileState[]): StepRef[] {
  const steps: Array<StepRef & { key: [number, number, number] }> = [];
  for (const file of files) {
    for (const ph of file.pending) {
      const seqs = ph.origins.filter(isClaudeOrigin).map((o) => o.seq ?? Number.MAX_SAFE_INTEGER);
      const seq = seqs.length ? Math.min(...seqs) : Number.MAX_SAFE_INTEGER;
      steps.push({ file, ph, key: [seq, file.entry.firstSeq, ph.hunk.newStart] });
    }
  }
  steps.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2]);
  return steps;
}

export class WalkthroughPanel implements vscode.Disposable {
  private static current: WalkthroughPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly subs: vscode.Disposable[] = [];
  private index = 0;
  private busy = false;

  static show(
    ctx: vscode.ExtensionContext,
    model: ChatModel,
    review: ReviewService,
    files: () => FileState[],
  ): void {
    if (WalkthroughPanel.current) {
      WalkthroughPanel.current.panel.reveal(vscode.ViewColumn.Beside, true);
      WalkthroughPanel.current.render();
      return;
    }
    WalkthroughPanel.current = new WalkthroughPanel(ctx, model, review, files);
  }

  private constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly model: ChatModel,
    private readonly review: ReviewService,
    private readonly files: () => FileState[],
  ) {
    const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(
      'changetrail.walkthrough',
      'ChangeTrail Walkthrough',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: false },
    );
    this.panel.iconPath = vscode.Uri.joinPath(media, 'changetrail.svg');
    this.panel.webview.html = this.html(media);
    this.subs.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.panel.webview.onDidReceiveMessage(
        (m: { type: string; note?: string }) => void this.onMessage(m),
      ),
      model.onDidChange(() => {
        if (!this.busy) this.render(false);
      }),
    );
  }

  private html(media: vscode.Uri): string {
    const w = this.panel.webview;
    const css = w.asWebviewUri(vscode.Uri.joinPath(media, 'walkthrough.css'));
    const js = w.asWebviewUri(vscode.Uri.joinPath(media, 'walkthrough.js'));
    const csp = `default-src 'none'; style-src ${w.cspSource}; script-src ${w.cspSource}; font-src ${w.cspSource};`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>ChangeTrail Walkthrough</title>
</head>
<body>
<main id="app" aria-live="polite"><p class="muted">Loading…</p></main>
<script src="${js}"></script>
</body>
</html>`;
  }

  private steps(): StepRef[] {
    return orderedSteps(this.files());
  }

  /** Sends the current step to the webview; optionally reveals it in the editor. */
  render(reveal = true): void {
    const steps = this.steps();
    const active = this.model.active;
    if (!active || steps.length === 0) {
      void this.panel.webview.postMessage({
        type: 'done',
        title: active ? sessionTitle(active.meta, 80) : '',
      });
      return;
    }
    this.index = Math.max(0, Math.min(this.index, steps.length - 1));
    const { file, ph } = steps[this.index]!;
    const claude = ph.origins.find(isClaudeOrigin);
    const turn = active.view.turns.find((t) => t.turn === (claude?.turn ?? file.entry.firstTurn));
    const msg: StepMessage = {
      type: 'step',
      title: sessionTitle(active.meta, 80),
      index: this.index,
      total: steps.length,
      file: file.entry.path,
      status: file.status,
      chips: chipText(ph.origins),
      turn: turn?.turn,
      prompt: turn?.prompt ? truncate(turn.prompt, 600) : undefined,
      summary: turn?.summary ? truncate(turn.summary, 1200) : undefined,
      fileStats: `+${file.totals.added} −${file.totals.removed}`,
      removed: ph.hunk.removed.slice(0, MAX_LINES).map(lineContent),
      added: ph.hunk.added.slice(0, MAX_LINES).map(lineContent),
    };
    void this.panel.webview.postMessage(msg);
    if (reveal) void this.reveal(file, ph);
  }

  private async reveal(file: FileState, ph: PendingHunk): Promise<void> {
    if (file.liveText === null) return;
    const doc = await vscode.workspace.openTextDocument(file.uri);
    const range = hunkLineRange(doc, ph);
    await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: true,
      preview: true,
      selection: new vscode.Selection(range.start, range.start),
    });
    vscode.window.visibleTextEditors
      .find((e) => e.document === doc)
      ?.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private async onMessage(m: { type: string; note?: string }): Promise<void> {
    if (this.busy) return;
    const steps = this.steps();
    const step = steps[this.index];
    this.busy = true;
    try {
      switch (m.type) {
        case 'ready':
          break;
        case 'prev':
          this.index = Math.max(0, this.index - 1);
          break;
        case 'skip':
          this.index = Math.min(steps.length - 1, this.index + 1);
          break;
        case 'accept':
          // The accepted step leaves the list, so the same index is the next one.
          if (step) await this.review.acceptHunk(step.file, step.ph.id);
          break;
        case 'reject':
          if (step) await this.review.rejectHunk(step.file, step.ph.id, undefined, m.note);
          break;
        case 'close':
          this.panel.dispose();
          return;
      }
    } finally {
      this.busy = false;
    }
    this.render();
  }

  dispose(): void {
    WalkthroughPanel.current = undefined;
    for (const s of this.subs) s.dispose();
    this.panel.dispose();
  }
}
