import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  absolutePath,
  applyHunk,
  hunkNewRange,
  splitLines,
  stripBom,
  withEol,
  type Rejection,
  type ReviewState,
} from '@changetrail/core';
import type { ChatModel, FileState, PendingHunk } from '../model/chatModel';
import { log } from '../util/log';

/**
 * Accept/Reject semantics (plan §9.4):
 * - Accept moves the review base; the file on disk does not change.
 * - Reject edits the document (undoable) or, for whole files, writes the
 *   baseline bytes exactly.
 */
export class ReviewService {
  constructor(private readonly model: ChatModel) {}

  private ensureTrusted(): boolean {
    if (vscode.workspace.isTrusted) return true;
    void vscode.window.showWarningMessage(
      'ChangeTrail: review actions that change files are disabled in untrusted workspaces.',
    );
    return false;
  }

  /** Re-reads review.json, applies `mutate`, writes it back atomically. */
  private async updateReview(mutate: (r: ReviewState) => void): Promise<void> {
    const active = this.model.active;
    if (!active) return;
    const session = active.root.store.session(active.meta.sessionId);
    const review = session.review();
    mutate(review);
    session.writeReview(review);
    this.model.setReview(review);
  }

  /**
   * Stale guard: recomputes against the current text and looks the hunk up
   * again. Hunk ids hash position + content, so a match is the same change
   * even if the document version moved on.
   */
  private async fresh(
    f: FileState,
    hunkId: string,
    version?: number,
  ): Promise<{ file: FileState; ph: PendingHunk } | undefined> {
    if (version === undefined || version !== f.liveVersion) await this.model.recomputeUri(f.uri);
    const file = this.model.fileForUri(f.uri);
    const ph = file?.pending.find((p) => p.id === hunkId);
    if (!file || !ph) {
      void vscode.window.setStatusBarMessage(
        'ChangeTrail: that change moved; the view is up to date now.',
        3000,
      );
      return undefined;
    }
    return { file, ph };
  }

  async acceptHunk(f: FileState, hunkId: string, version?: number): Promise<boolean> {
    const found = await this.fresh(f, hunkId, version);
    if (!found) return false;
    const { file, ph } = found;
    const active = this.model.active!;
    const baseLines = splitLines(stripBom(file.baseText ?? ''));
    const nextBase = applyHunk(baseLines, ph.hunk).join('');
    const sha = await active.root.blobs.hashText(nextBase);
    await this.updateReview((r) => {
      r.files[file.entry.path] = { reviewBase: sha, updatedAt: new Date().toISOString() };
    });
    await this.model.recomputeUri(file.uri);
    return true;
  }

  async rejectHunk(
    f: FileState,
    hunkId: string,
    version?: number,
    note?: string,
  ): Promise<boolean> {
    if (!this.ensureTrusted()) return false;
    const found = await this.fresh(f, hunkId, version);
    if (!found) return false;
    const { file, ph } = found;
    if (file.liveText === null) {
      void vscode.window.showInformationMessage(
        'ChangeTrail: this file no longer exists. Use "Reject file" to restore it.',
      );
      return false;
    }
    const doc = await vscode.workspace.openTextDocument(file.uri);
    const wasDirty = doc.isDirty;
    const text = doc.getText();
    if (stripBom(text) !== stripBom(file.liveText)) {
      // The document changed under us; recompute and let the user retry.
      await this.model.recomputeUri(file.uri);
      return false;
    }
    const liveLines = splitLines(stripBom(text));
    const { start, end } = hunkNewRange(liveLines, ph.hunk);
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const replacement = withEol(ph.hunk.removed, eol).join('');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      doc.uri,
      new vscode.Range(doc.positionAt(start), doc.positionAt(end)),
      replacement,
    );
    if (!(await vscode.workspace.applyEdit(edit))) {
      void vscode.window.showErrorMessage('ChangeTrail: could not apply the reject edit.');
      return false;
    }
    if (!wasDirty) await doc.save();
    const rejection: Rejection = {
      ts: new Date().toISOString(),
      path: file.entry.path,
      startLine: ph.hunk.newStart + 1,
      removed: ph.hunk.added.join('').slice(0, 4000),
      restored: ph.hunk.removed.join('').slice(0, 4000),
      ...(note ? { note } : {}),
    };
    await this.updateReview((r) => {
      r.rejections.push(rejection);
    });
    await this.model.recomputeUri(file.uri);
    return true;
  }

  async acceptFile(f: FileState): Promise<void> {
    const active = this.model.active;
    if (!active) return;
    let reviewBase = f.entry.lastAfter;
    if (!f.content)
      reviewBase =
        f.liveText === null ? null : await active.root.blobs.hashText(stripBom(f.liveText));
    await this.updateReview((r) => {
      r.files[f.entry.path] = { reviewBase, updatedAt: new Date().toISOString() };
    });
    await this.model.recomputeUri(f.uri);
  }

  /** Restores the file to its baseline bytes. Asks first unless `confirmed`. */
  async rejectFile(f: FileState, confirmed = false): Promise<boolean> {
    if (!this.ensureTrusted()) return false;
    const active = this.model.active;
    if (!active) return false;
    if (!f.restorable) {
      void vscode.window.showWarningMessage(
        f.content
          ? `ChangeTrail: the content of ${path.basename(f.entry.path)} was not stored (${f.content}), so it cannot be restored.`
          : 'ChangeTrail: nothing to restore.',
      );
      return false;
    }
    const name = f.entry.oldPath ? `${f.entry.oldPath} → ${f.entry.path}` : f.entry.path;
    if (!confirmed) {
      const mine =
        f.hiddenMine > 0 || f.entry.drifts.length > 0
          ? ' Your own edits to it since then are discarded too.'
          : '';
      const msg =
        f.entry.baseline === null
          ? `Delete ${name}? Claude created it in this chat. It goes to the trash.`
          : `Restore ${name} to how it was before this chat?${mine}`;
      const ok = await vscode.window.showWarningMessage(
        msg,
        { modal: true },
        f.entry.baseline === null ? 'Delete file' : 'Restore file',
      );
      if (!ok) return false;
    }
    try {
      await this.revertOpenDocument(f.uri);
      if (f.entry.baseline === null) {
        if (f.liveText !== null) await vscode.workspace.fs.delete(f.uri, { useTrash: true });
      } else {
        const bytes = await active.root.blobs.bytes(f.entry.baseline);
        if (!bytes) throw new Error('baseline content is missing from the store');
        const target = f.entry.oldPath
          ? absolutePath(f.entry.oldPath, active.root.root)
          : f.uri.fsPath;
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, bytes);
        if (f.entry.oldPath && f.liveText !== null)
          await vscode.workspace.fs.delete(f.uri, { useTrash: true });
      }
    } catch (err) {
      log.error(`Reject file ${f.entry.path}`, err);
      void vscode.window.showErrorMessage(
        `ChangeTrail: could not restore ${name}: ${(err as Error).message}`,
      );
      return false;
    }
    await this.updateReview((r) => {
      delete r.files[f.entry.path];
      r.rejections.push({
        ts: new Date().toISOString(),
        path: f.entry.path,
        startLine: 1,
        removed: '',
        restored: '',
        note:
          f.entry.baseline === null
            ? 'The user deleted this file (you created it).'
            : 'The user restored the whole file to its state before this chat.',
      });
    });
    await this.model.recomputeUri(f.uri);
    return true;
  }

  /** Discards unsaved edits so the restored bytes are what the editor shows. */
  private async revertOpenDocument(uri: vscode.Uri): Promise<void> {
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    if (!doc?.isDirty) return;
    await vscode.window.showTextDocument(doc, { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
  }

  async acceptAll(files: FileState[]): Promise<void> {
    for (const f of files) if (this.model.isPending(f)) await this.acceptFile(f);
  }

  async rejectAll(files: FileState[]): Promise<void> {
    if (!this.ensureTrusted()) return;
    const restorable = files.filter((f) => f.restorable);
    if (restorable.length === 0) return;
    const created = restorable.filter((f) => f.entry.baseline === null).length;
    const detail = created
      ? ` ${created} file${created === 1 ? '' : 's'} Claude created will go to the trash.`
      : '';
    const ok = await vscode.window.showWarningMessage(
      `Reject every change in this chat? ${restorable.length} file${restorable.length === 1 ? '' : 's'} will be restored to how they were before it.${detail}`,
      { modal: true },
      'Reject all',
    );
    if (ok !== 'Reject all') return;
    for (const f of restorable) await this.rejectFile(f, true);
  }
}
