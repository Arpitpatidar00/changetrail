import path from 'node:path';
import * as vscode from 'vscode';
import { absolutePath, sessionTitle } from '@changetrail/core';
import type { ChatModel, FileState, PendingHunk } from './model/chatModel';
import type { ReviewService } from './review/reviewService';
import type { Workspaces } from './store/workspaces';
import type { ChangesNode, ChangesView } from './views/changesView';
import type { SessionNode } from './views/sessionsView';
import type { ChatScm } from './scm/chatScm';
import { baseUri, blobUri } from './editor/contentProvider';
import { hunkLineRange } from './editor/decorations';
import { askClaude, commitChat, exportSummary, hunkAt, stageChat } from './scm/handoff';
import { WalkthroughPanel } from './walkthrough/walkthroughPanel';
import { ReviewView } from './views/reviewView';
import { installRecorder } from './setup/install';
import { runDoctor } from './setup/doctor';
import { settings, updateSetting, type GroupBy } from './util/settings';
import { relTime } from './util/format';
import { log } from './util/log';

export interface Services {
  ctx: vscode.ExtensionContext;
  model: ChatModel;
  review: ReviewService;
  workspaces: Workspaces;
  changes: ChangesView;
  scm: ChatScm;
  syncConfig: () => void;
}

const INLINE_CONSENT = 'changetrail.inlineDiffConsent';
const OFFERED_REJECT_NOTES = 'changetrail.offeredRejectNotes';

/** Files a menu/lens/tree argument refers to: uri string, Uri, tree node or SCM resource. */
function filesOf(model: ChatModel, a: unknown): FileState[] {
  if (!a) return [];
  if (typeof a === 'string') {
    const f = model.fileForUri(vscode.Uri.parse(a));
    return f ? [f] : [];
  }
  if (a instanceof vscode.Uri) return [model.fileForUri(a)].filter(Boolean) as FileState[];
  const node = a as ChangesNode | vscode.SourceControlResourceState;
  if ('kind' in node) return node.kind === 'file' ? [node.file] : node.files;
  if ('resourceUri' in node)
    return [model.fileForUri(node.resourceUri)].filter(Boolean) as FileState[];
  return [];
}

async function revealHunk(file: FileState, ph: PendingHunk): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(file.uri);
  const range = hunkLineRange(doc, ph);
  const ed = await vscode.window.showTextDocument(doc, {
    selection: new vscode.Selection(range.start, range.start),
    preserveFocus: false,
  });
  ed.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}
const SAVED_DIFF_SETTINGS = 'changetrail.savedDiffSettings';

export function registerCommands(s: Services): void {
  const { ctx, model, review, changes } = s;

  const one = (a: unknown) => filesOf(model, a);
  /** Resolves the many argument shapes menus and lenses pass to file commands. */
  const filesFrom = (arg: unknown, multi?: unknown): FileState[] => {
    if (Array.isArray(multi) && multi.length > 1) return multi.flatMap(one);
    if (arg) return one(arg);
    const ed = vscode.window.activeTextEditor;
    return ed ? one(ed.document.uri) : [];
  };

  /** The hunk a lens/hover refers to, or the one at the cursor. */
  const hunkFrom = (
    uri?: string,
    id?: string,
  ): { file: FileState; ph: PendingHunk; version?: number } | undefined => {
    if (uri && id) {
      const file = model.fileForUri(vscode.Uri.parse(uri));
      const ph = file?.pending.find((p) => p.id === id);
      return file && ph ? { file, ph } : undefined;
    }
    const ed = vscode.window.activeTextEditor;
    const file = ed && model.fileForUri(ed.document.uri);
    if (!ed || !file) return undefined;
    const ph = hunkAt(file, ed.selection.active.line);
    return ph ? { file, ph, version: ed.document.version } : undefined;
  };

  const ordered = (): FileState[] => changes.visibleFiles();

  /** Jumps to the next/previous pending change across files, in view order. */
  const navigate = async (dir: 1 | -1): Promise<void> => {
    const files = ordered().filter((f) => f.pending.length > 0 && !f.large && f.liveText !== null);
    if (files.length === 0) {
      void vscode.window.setStatusBarMessage('$(check) ChangeTrail: nothing left to review', 3000);
      return;
    }
    const ed = vscode.window.activeTextEditor;
    const cur = ed ? files.findIndex((f) => f.uri.fsPath === ed.document.uri.fsPath) : -1;
    const line = ed?.selection.active.line ?? -1;
    let target: { file: FileState; ph: PendingHunk } | undefined;
    if (cur >= 0) {
      const f = files[cur]!;
      const ph =
        dir === 1
          ? f.pending.find((p) => p.hunk.newStart > line)
          : f.pending.toReversed().find((p) => p.hunk.newStart < line);
      if (ph) target = { file: f, ph };
    }
    if (!target) {
      const next = files[(cur + dir + files.length) % files.length] ?? files[0]!;
      const ph = dir === 1 ? next.pending[0]! : next.pending[next.pending.length - 1]!;
      target = { file: next, ph };
    }
    await showHunk(target.file, target.ph);
  };

  /**
   * After a reject: with reject notes on, an optional "Why?" that Claude sees
   * on the next prompt; with them off, offers once to turn them on.
   */
  const askWhyRejected = async (storePath: string): Promise<void> => {
    const cfg = settings();
    if (!cfg.askWhyOnReject) return;
    if (!cfg.injectRejectNotes) {
      if (ctx.globalState.get(OFFERED_REJECT_NOTES)) return;
      await ctx.globalState.update(OFFERED_REJECT_NOTES, true);
      const pick = await vscode.window.showInformationMessage(
        "ChangeTrail: tell Claude which changes you reject (and why), so it doesn't make them again on your next prompt?",
        'Turn on',
        'Not now',
      );
      if (pick === 'Turn on') await updateSetting('injectRejectNotes', true);
      return;
    }
    const why = await vscode.window.showInputBox({
      title: 'Why did you reject this change? (optional)',
      prompt:
        'Claude sees this on your next prompt, so it does not make the change again. Esc skips.',
      placeHolder: 'e.g. keep the old API; this function must stay synchronous',
    });
    if (why?.trim()) await review.noteLatestRejection(storePath, why);
  };

  const afterAction = async (file: FileState): Promise<void> => {
    if (!settings().autoAdvance) return;
    const fresh = model.fileForUri(file.uri);
    if (fresh && fresh.pending.length > 0) await navigate(1);
    else if (model.totals().toReview > 0) await navigate(1);
  };

  /**
   * One-column diff + diff CodeLens are global settings: ask once, remember
   * the old values. Returns whether diffs now render inline.
   */
  const ensureInlineDiffSettings = async (): Promise<boolean> => {
    const cfg = vscode.workspace.getConfiguration('diffEditor');
    if (cfg.get('renderSideBySide') === false && cfg.get('codeLens') === true) return true;
    const consent = ctx.globalState.get<string>(INLINE_CONSENT);
    if (consent === 'never') return false;
    if (!consent) {
      const pick = await vscode.window.showInformationMessage(
        'Review chat changes inline? Removed lines show in red and added lines in green, with ✓ Accept | ✕ Reject above each change.',
        {
          modal: true,
          detail:
            'This turns on two VS Code settings for all diffs: one-column diffs (diffEditor.renderSideBySide) and diff CodeLens (diffEditor.codeLens). Switching ChangeTrail to highlights mode puts them back.',
        },
        'Show inline',
        'Use highlights',
      );
      if (!pick) return false;
      await ctx.globalState.update(INLINE_CONSENT, pick === 'Show inline' ? 'yes' : 'never');
      if (pick !== 'Show inline') {
        await updateSetting('reviewMode', 'highlights');
        return false;
      }
    }
    await ctx.globalState.update(SAVED_DIFF_SETTINGS, {
      renderSideBySide: cfg.inspect('renderSideBySide')?.globalValue,
      codeLens: cfg.inspect('codeLens')?.globalValue,
    });
    await cfg.update('renderSideBySide', false, vscode.ConfigurationTarget.Global);
    await cfg.update('codeLens', true, vscode.ConfigurationTarget.Global);
    return true;
  };

  const restoreDiffSettings = async (): Promise<void> => {
    const saved = ctx.globalState.get<{ renderSideBySide?: boolean; codeLens?: boolean }>(
      SAVED_DIFF_SETTINGS,
    );
    if (!saved) return;
    const cfg = vscode.workspace.getConfiguration('diffEditor');
    await cfg.update('renderSideBySide', saved.renderSideBySide, vscode.ConfigurationTarget.Global);
    await cfg.update('codeLens', saved.codeLens, vscode.ConfigurationTarget.Global);
    await ctx.globalState.update(SAVED_DIFF_SETTINGS, undefined);
  };

  /** The chat's diff for a file; with `ph`, the cursor lands on that change. */
  const openDiff = async (f: FileState, ph?: PendingHunk): Promise<void> => {
    const name = path.basename(f.entry.path);
    let selection: vscode.Range | undefined;
    if (ph && f.liveText !== null) {
      const r = hunkLineRange(await vscode.workspace.openTextDocument(f.uri), ph);
      selection = new vscode.Range(r.start, r.start);
    }
    const right =
      f.liveText === null ? blobUri(f.uri.fsPath, model.active!.root.root, null, 'deleted') : f.uri;
    await vscode.commands.executeCommand(
      'vscode.diff',
      baseUri(f.uri.fsPath),
      right,
      `${name} (chat changes)`,
      { preview: true, selection },
    );
  };

  const openFile = async (f: FileState): Promise<void> => {
    if (f.content && f.liveText !== null) {
      await vscode.window.showTextDocument(f.uri, { preview: true });
      return;
    }
    const inline = settings().reviewMode === 'inlineDiff' && (await ensureInlineDiffSettings());
    if (inline || f.large || f.liveText === null) {
      await openDiff(f, f.pending[0]);
      return;
    }
    const first = f.pending[0];
    if (first) await revealHunk(f, first);
    else await vscode.window.showTextDocument(f.uri, { preview: true });
  };

  /** Shows one change where the user reviews: the inline diff, or the file itself. */
  const showHunk = async (f: FileState, ph: PendingHunk): Promise<void> => {
    const inline =
      !f.content && settings().reviewMode === 'inlineDiff' && (await ensureInlineDiffSettings());
    if (inline || f.large || f.liveText === null) await openDiff(f, ph);
    else await revealHunk(f, ph);
  };

  const reg = (id: string, fn: (...args: never[]) => unknown) =>
    ctx.subscriptions.push(
      vscode.commands.registerCommand(`changetrail.${id}`, async (...args: never[]) => {
        try {
          await fn(...args);
        } catch (err) {
          log.error(`Command ${id}`, err);
          void vscode.window.showErrorMessage(`ChangeTrail: ${(err as Error).message}`);
        }
      }),
    );

  // ----------------------------------------------------------------- chats
  /** Brings the chat's changes into view: the Review card, or a note when there are none. */
  const revealChat = async (): Promise<void> => {
    await model.refresh();
    await vscode.commands.executeCommand(`${ReviewView.id}.focus`);
    const t = model.totals();
    void vscode.window.setStatusBarMessage(
      t.files === 0
        ? '$(info) ChangeTrail: this chat has not changed any files'
        : `$(diff) ChangeTrail: ${t.files} file${t.files === 1 ? '' : 's'}, ${t.toReview} to review`,
      3000,
    );
  };

  /** `reveal` comes from clicking a chat in the Sessions view. */
  reg('selectChat', async (sessionId?: string, reveal?: boolean) => {
    let id = typeof sessionId === 'string' ? sessionId : undefined;
    if (!id) {
      const items = s.workspaces.sessions().map(({ meta }) => ({
        label: `${model.active?.meta.sessionId === meta.sessionId ? '$(eye) ' : ''}${sessionTitle(meta, 70)}`,
        description: `${relTime(meta.lastEventAt)} ago`,
        detail: meta.branch
          ? `branch ${meta.branch} · ${meta.sessionId.slice(0, 8)}`
          : meta.sessionId.slice(0, 8),
        id: meta.sessionId,
      }));
      const auto = {
        label: '$(sync) Follow the most recent chat',
        description: '',
        detail: undefined,
        id: '',
      };
      const pick = await vscode.window.showQuickPick([auto, ...items], {
        title: 'ChangeTrail: select chat',
        matchOnDetail: true,
      });
      if (!pick) return;
      id = pick.id || undefined;
    }
    // The newest chat means "follow": later chats still replace it.
    const newest = s.workspaces.sessions()[0]?.meta.sessionId;
    model.select(id === newest ? undefined : id);
    if (reveal === true) await revealChat();
  });
  reg('followActiveChat', () => model.select(undefined));
  reg('pinChat', (node?: { meta: { sessionId: string } }) =>
    model.select(node?.meta.sessionId ?? model.active?.meta.sessionId),
  );
  /** The chat a Chats-list item (or, without one, the open chat) refers to. */
  const chatFrom = (node?: SessionNode): SessionNode | undefined =>
    node?.meta && node.root
      ? node
      : model.active
        ? { root: model.active.root, meta: model.active.meta }
        : undefined;
  reg('renameChat', async (node?: SessionNode) => {
    const chat = chatFrom(node);
    if (!chat) return;
    const title = await vscode.window.showInputBox({
      title: 'Rename chat',
      prompt: 'Leave empty to go back to the automatic name.',
      value: sessionTitle(chat.meta, 200),
    });
    if (title === undefined) return;
    chat.root.store.renameSession(chat.meta.sessionId, title);
    s.workspaces.refresh();
    model.scheduleRefresh(0);
  });
  reg('deleteChat', async (node?: SessionNode) => {
    const chat = chatFrom(node);
    if (!chat) return;
    const live = model.isLive(chat.meta);
    const ok = await vscode.window.showWarningMessage(
      `Delete the recording of "${sessionTitle(chat.meta, 60)}"?`,
      {
        modal: true,
        detail: `Your project files are not changed. ChangeTrail forgets what this chat changed and what you reviewed in it.${live ? ' Claude is still working in it, so anything it changes next is recorded again.' : ''}`,
      },
      'Delete recording',
    );
    if (ok !== 'Delete recording') return;
    chat.root.store.deleteSession(chat.meta.sessionId);
    if (model.pinnedId === chat.meta.sessionId) model.select(undefined);
    s.workspaces.refresh();
    model.scheduleRefresh(0);
  });
  reg('refresh', async () => {
    s.workspaces.refresh();
    await model.refresh();
  });

  // ----------------------------------------------------------------- open
  reg('openFile', async (arg?: unknown) => {
    const [f] = filesFrom(arg);
    if (f) await openFile(f);
  });
  reg('openDiff', async (arg?: unknown) => {
    const [f] = filesFrom(arg);
    if (f) await openDiff(f);
  });
  reg(
    'openStepDiff',
    async (p: string, before: string | null, after: string | null, label: string) => {
      const active = model.active;
      if (!active) return;
      const abs = absolutePath(p, active.root.root);
      await vscode.commands.executeCommand(
        'vscode.diff',
        blobUri(abs, active.root.root, before, 'before'),
        blobUri(abs, active.root.root, after, 'after'),
        `${path.basename(p)} · ${label} (before ↔ after)`,
        { preview: true },
      );
    },
  );
  reg('openAllChanges', async () => {
    const active = model.active;
    if (!active) return;
    const resources = ordered().map((f) => {
      const original = f.entry.baseline
        ? blobUri(f.uri.fsPath, active.root.root, f.entry.baseline, 'baseline')
        : undefined;
      const modified = f.liveText === null ? undefined : f.uri;
      return [f.uri, original, modified] as [
        vscode.Uri,
        vscode.Uri | undefined,
        vscode.Uri | undefined,
      ];
    });
    await vscode.commands.executeCommand(
      'vscode.changes',
      `ChangeTrail: ${sessionTitle(active.meta, 50)}`,
      resources,
    );
  });
  reg('showOriginal', async (uri?: string, id?: string) => {
    const h = hunkFrom(uri, id);
    if (!h) return;
    await openDiff(h.file);
    const ed = vscode.window.activeTextEditor;
    if (ed && ed.document.uri.fsPath === h.file.uri.fsPath) {
      const r = hunkLineRange(ed.document, h.ph);
      ed.revealRange(r, vscode.TextEditorRevealType.InCenter);
    }
  });

  // --------------------------------------------------------------- review
  reg('acceptChange', async (uri?: string, id?: string, version?: number) => {
    const h = hunkFrom(uri, id);
    if (!h) return;
    if (await review.acceptHunk(h.file, h.ph.id, version ?? h.version)) await afterAction(h.file);
  });
  reg('rejectChange', async (uri?: string, id?: string, version?: number) => {
    const h = hunkFrom(uri, id);
    if (!h) return;
    if (!(await review.rejectHunk(h.file, h.ph.id, version ?? h.version))) return;
    await afterAction(h.file);
    void askWhyRejected(h.file.entry.path);
  });
  reg('acceptFile', async (arg?: unknown, multi?: unknown) => {
    const files = filesFrom(arg, multi);
    for (const f of files) await review.acceptFile(f);
    if (files.length === 1 && files[0]) await afterAction(files[0]);
  });
  reg('acceptInTurn', async (arg?: unknown, multi?: unknown) => {
    const nodes = (Array.isArray(multi) && multi.length > 1 ? multi : [arg]) as ChangesNode[];
    let accepted = 0;
    let mixed = 0;
    for (const node of nodes) {
      if (!node || !('kind' in node) || node.turn === undefined) continue;
      const r = await review.acceptTurn(node.kind === 'file' ? [node.file] : node.files, node.turn);
      accepted += r.accepted;
      mixed += r.mixed;
    }
    if (accepted)
      void vscode.window.setStatusBarMessage(
        `$(check) Accepted ${accepted} change${accepted === 1 ? '' : 's'} from this prompt`,
        3000,
      );
    if (mixed)
      void vscode.window.showInformationMessage(
        `ChangeTrail: ${mixed} change${mixed === 1 ? ' mixes' : 's mix'} this prompt's edits with another prompt's, so ${mixed === 1 ? 'it stays' : 'they stay'} to review. Accept ${mixed === 1 ? 'it' : 'them'} in the file.`,
      );
  });
  reg('rejectFile', async (arg?: unknown, multi?: unknown) => {
    const files = filesFrom(arg, multi);
    if (files.length > 1) await review.rejectAll(files);
    else if (files[0]) await review.rejectFile(files[0]);
  });
  reg('acceptAll', async () => {
    const files = ordered();
    const n = files.filter((f) => model.isPending(f)).length;
    if (n === 0) return;
    await review.acceptAll(files);
    void vscode.window.setStatusBarMessage(
      `$(check-all) Accepted ${n} file${n === 1 ? '' : 's'}`,
      3000,
    );
  });
  reg('rejectAll', () => review.rejectAll(ordered()));
  reg('nextChange', () => navigate(1));
  reg('previousChange', () => navigate(-1));
  reg('nextFile', async (uri?: string) => {
    const files = ordered().filter((f) => model.isPending(f));
    if (files.length === 0) return;
    const cur = uri ? files.findIndex((f) => f.uri.toString() === uri) : -1;
    await openFile(files[(cur + 1) % files.length]!);
  });
  reg('walkthrough', () => WalkthroughPanel.show(ctx, model, review, ordered));

  // ----------------------------------------------------------------- view
  reg('toggleReviewMode', async () => {
    const next = settings().reviewMode === 'highlights' ? 'inlineDiff' : 'highlights';
    await updateSetting('reviewMode', next);
    if (next === 'highlights') await restoreDiffSettings();
    else await ctx.globalState.update(INLINE_CONSENT, undefined);
    const ed = vscode.window.activeTextEditor;
    const f = ed && model.fileForUri(ed.document.uri);
    if (f) await openFile(f);
    void vscode.window.setStatusBarMessage(
      `ChangeTrail: ${next === 'highlights' ? 'highlights' : 'inline diff'} mode`,
      2500,
    );
  });
  reg('groupBy', async () => {
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: 'Turn',
          description: 'by the prompt that changed each file',
          value: 'turn' as GroupBy,
        },
        { label: 'Folder', value: 'folder' as GroupBy },
        { label: 'Flat', value: 'flat' as GroupBy },
      ],
      { title: 'Group changes by' },
    );
    if (pick) await updateSetting('groupBy', pick.value);
  });
  reg('filterToReview', () => changes.setFilters({ toReviewOnly: !changes.filters.toReviewOnly }));
  reg('filterClaudeOnly', () => changes.setFilters({ claudeOnly: !changes.filters.claudeOnly }));

  // ------------------------------------------------------------------ git
  reg('stageChat', (mode?: unknown) =>
    stageChat(model, mode === 'all' || mode === 'accepted' ? mode : undefined),
  );
  reg('commitChat', async () => {
    const box = s.scm.inputBox;
    if (await commitChat(model, box?.value)) {
      if (box) box.value = '';
      await review.syncCommitted(true);
    }
  });
  reg('exportSummary', () => exportSummary(model));
  reg('askClaude', async (uri?: string, id?: string) => {
    const h = hunkFrom(uri, id);
    const [f] = h ? [h.file] : filesFrom(undefined);
    if (f) await askClaude(model, f, h?.ph);
  });

  // ---------------------------------------------------------------- setup
  reg('installRecorder', () => installRecorder(ctx));
  reg('doctor', () => runDoctor(s.workspaces));
  reg('showLogs', () => log.show());
  reg('togglePause', async () => {
    const roots = s.workspaces.all();
    if (roots.length === 0) return;
    const paused = !roots.every((r) => r.store.config().paused);
    for (const r of roots) {
      r.store.init();
      r.store.writeConfig({ ...r.store.config(), paused });
    }
    s.syncConfig();
    void vscode.window.showInformationMessage(
      `ChangeTrail: recording ${paused ? 'paused' : 'resumed'} for this workspace.`,
    );
  });
}
