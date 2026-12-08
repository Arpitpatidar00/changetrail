import path from 'node:path';
import * as vscode from 'vscode';
import {
  commit,
  draftCommitMessage,
  exportMarkdown,
  isOutsideWorkspace,
  stageChatChanges,
  stagedPaths,
  type StageItem,
} from '@changetrail/core';
import type { ChatModel, FileState, PendingHunk } from '../model/chatModel';
import { settings, updateSetting } from '../util/settings';
import { log } from '../util/log';

type StageMode = 'all' | 'accepted';

/** Review bases are stored without a BOM; restore it when the original had one. */
function keepBom(original: string | null, text: string | null): string | null {
  if (text === null || !original?.startsWith('\uFEFF') || text.startsWith('\uFEFF')) return text;
  return `\uFEFF${text}`;
}

function stageItems(files: FileState[], mode: StageMode): StageItem[] {
  return files
    .filter((f) => !isOutsideWorkspace(f.entry.path))
    .map((f): StageItem => {
      if (f.content)
        return { path: f.entry.path, baseText: null, targetText: null, wholeOnly: true };
      const target = mode === 'all' ? f.liveText : keepBom(f.baselineText, f.baseText);
      return {
        path: f.entry.path,
        ...(f.entry.oldPath ? { oldPath: f.entry.oldPath } : {}),
        baseText: f.baselineText,
        targetText: target,
      };
    })
    .filter((i) => i.wholeOnly || i.baseText !== i.targetText || i.oldPath);
}

/** Stages this chat's changes in the real git index. Returns staged paths. */
export async function stageChat(
  model: ChatModel,
  preset?: StageMode,
): Promise<string[] | undefined> {
  const active = model.active;
  if (!active) return undefined;
  const remembered = settings().stageChanges;
  let mode = preset ?? (remembered === 'ask' ? undefined : remembered);
  if (!mode) {
    const always = 'Remember this choice (setting: ChangeTrail › Stage Changes)';
    const pick = await vscode.window.showQuickPick(
      [
        {
          label: 'All changes from this chat',
          description: 'baseline → current files',
          mode: 'all' as const,
        },
        {
          label: 'Only accepted changes',
          description: 'what you accepted in ChangeTrail',
          mode: 'accepted' as const,
        },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        {
          label: '$(pass) All changes, from now on',
          detail: always,
          mode: 'all' as const,
          keep: true,
        },
        {
          label: '$(pass) Only accepted changes, from now on',
          detail: always,
          mode: 'accepted' as const,
          keep: true,
        },
      ],
      { title: 'Stage chat changes' },
    );
    mode = pick && 'mode' in pick ? pick.mode : undefined;
    if (mode && pick && 'keep' in pick) await updateSetting('stageChanges', mode);
  }
  if (!mode) return undefined;
  const items = stageItems(model.fileStates(), mode);
  if (items.length === 0) {
    void vscode.window.showInformationMessage(
      mode === 'accepted' ? 'ChangeTrail: nothing accepted yet.' : 'ChangeTrail: nothing to stage.',
    );
    return [];
  }
  const r = stageChatChanges(active.root.root, items);
  log.info(
    `Staged ${r.patched.length} as patches, ${r.whole.length} whole, ${r.failed.length} failed`,
  );
  if (r.failed.length) {
    void vscode.window.showErrorMessage(
      `ChangeTrail: could not stage ${r.failed.map((f) => f.path).join(', ')}. See "ChangeTrail: Show logs".`,
    );
    for (const f of r.failed) log.error(`Stage ${f.path}`, f.error);
  }
  if (r.whole.length) {
    void vscode.window.showWarningMessage(
      `ChangeTrail: ${r.whole.length} file${r.whole.length === 1 ? '' : 's'} staged as whole files (the git index had moved on): ${r.whole.slice(0, 5).join(', ')}`,
    );
  } else if (!r.failed.length) {
    void vscode.window.setStatusBarMessage(
      `$(check) Staged ${r.patched.length} file${r.patched.length === 1 ? '' : 's'} from this chat`,
      4000,
    );
  }
  return [...r.patched, ...r.whole];
}

/** Stages and commits exactly this chat's changes. */
export async function commitChat(model: ChatModel, messageFromBox?: string): Promise<boolean> {
  const active = model.active;
  if (!active) return false;
  const chatPaths = new Set(
    model.fileStates().flatMap((f) => [f.entry.path, f.entry.oldPath].filter(Boolean) as string[]),
  );
  const others = stagedPaths(active.root.root).filter((p) => !chatPaths.has(p));
  if (others.length) {
    const ok = await vscode.window.showWarningMessage(
      `${others.length} other file${others.length === 1 ? ' is' : 's are'} already staged (${others.slice(0, 3).join(', ')}${others.length > 3 ? ', …' : ''}). They would be committed too.`,
      { modal: true },
      'Commit them too',
    );
    if (!ok) return false;
  }
  const message = messageFromBox?.trim() || (await askCommitMessage(model, chatPaths));
  if (!message) return false;
  const staged = await stageChat(model);
  if (!staged?.length) return false;
  const r = commit(active.root.root, message);
  if (!r.ok) {
    void vscode.window.showErrorMessage(
      `ChangeTrail: commit failed: ${r.error ?? 'unknown error'}`,
    );
    return false;
  }
  void vscode.window.showInformationMessage(
    `ChangeTrail: committed ${staged.length} file${staged.length === 1 ? '' : 's'} from this chat.`,
  );
  return true;
}

/**
 * Asks for the subject line, prefilled with the chat's title. The body lists
 * what each prompt did (Claude's summaries) and is added below the subject.
 */
async function askCommitMessage(
  model: ChatModel,
  paths: ReadonlySet<string>,
): Promise<string | undefined> {
  const active = model.active;
  if (!active) return undefined;
  const [subject = '', ...rest] = draftCommitMessage(active.view, paths).split('\n');
  const body = rest.join('\n').trim();
  const n = body ? body.split('\n').length : 0;
  const typed = await vscode.window.showInputBox({
    title: 'Commit chat changes',
    prompt: n
      ? `Commit message. A line for each of the ${n} prompt${n === 1 ? '' : 's'} (from Claude's summaries) is added below it.`
      : 'Commit message',
    value: subject,
    validateInput: (v) => (v.trim() ? undefined : 'Enter a message'),
  });
  if (!typed?.trim()) return undefined;
  return body ? `${typed.trim()}\n\n${body}` : typed.trim();
}

/** Markdown summary for a PR: per turn, prompt, Claude's summary, files. */
export async function exportSummary(model: ChatModel): Promise<void> {
  const active = model.active;
  if (!active) return;
  const files = model
    .fileStates()
    .map((f) => ({ entry: f.entry, status: f.status, stats: f.totals }));
  const md = exportMarkdown(active.view, files);
  await vscode.env.clipboard.writeText(md);
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: md });
  await vscode.window.showTextDocument(doc, { preview: false });
  void vscode.window.setStatusBarMessage('$(markdown) Chat summary copied to the clipboard', 4000);
}

/**
 * Opens the Claude Code panel on this chat with a prompt about the change,
 * prefilled but not sent. Falls back to the clipboard.
 */
export async function askClaude(
  model: ChatModel,
  f: FileState,
  ph: PendingHunk | undefined,
): Promise<void> {
  const active = model.active;
  if (!active) return;
  const rel = f.entry.path;
  const lines = ph
    ? ph.hunk.newLines > 0
      ? `#L${ph.hunk.newStart + 1}-${ph.hunk.newStart + ph.hunk.newLines}`
      : `#L${ph.hunk.newStart + 1}`
    : '';
  const prompt = `@${rel}${lines} About this change you made: `;
  const hasClaude = !!vscode.extensions.getExtension('anthropic.claude-code');
  if (hasClaude) {
    const q = new URLSearchParams({ session: active.meta.sessionId, prompt });
    const uri = vscode.Uri.parse(
      `${vscode.env.uriScheme}://anthropic.claude-code/open?${q.toString()}`,
    );
    if (await vscode.env.openExternal(uri)) return;
  }
  await vscode.env.clipboard.writeText(prompt);
  void vscode.window.showInformationMessage(
    `ChangeTrail: prompt copied. Paste it into Claude Code${hasClaude ? '' : ' (the Claude Code extension is not installed)'}: ${path.basename(rel)}${lines}`,
  );
}

export function hunkAt(f: FileState, line: number): PendingHunk | undefined {
  return (
    f.pending.find(
      (p) => line >= p.hunk.newStart && line < p.hunk.newStart + Math.max(1, p.hunk.newLines),
    ) ?? f.pending.find((p) => p.hunk.newStart >= line)
  );
}
