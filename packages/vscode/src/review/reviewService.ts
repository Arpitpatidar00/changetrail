import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  absolutePath,
  applyHunk,
  gitBlobIds,
  headBlobIds,
  headCommit,
  hunkNewRange,
  isClaudeOrigin,
  isOutsideWorkspace,
  splitLines,
  stripBom,
  withEol,
  type Rejection,
  type ReviewState,
} from '@changetrail/core';
import type { ChatModel, FileState, PendingHunk } from '../model/chatModel';
import { settings } from '../util/settings';
import { log } from '../util/log';

/** How often to look for a new commit while changes wait for review. */
const COMMIT_CHECK_MS = 5_000;

/** Prompts (turns) whose Claude edits make up a pending change. */
function claudeTurns(ph: PendingHunk): number[] {
  return [...new Set(ph.origins.filter(isClaudeOrigin).flatMap((o) => (o.turn ? [o.turn] : [])))];
}

/**
 * Accept/Reject semantics (plan §9.4):
 * - Accept moves the review base; the file on disk does not change.
 * - Reject undoes what is still to review. A file with nothing accepted and
 *   none of your own edits is restored to its exact baseline bytes; otherwise
 *   only its pending changes are undone (an undoable edit), so what you
 *   accepted and your own edits stay.
 */
export class ReviewService implements vscode.Disposable {
  /** Last HEAD seen per project root, to act once per new commit. */
  private readonly seenHead = new Map<string, string>();
  private commitTimer: NodeJS.Timeout | undefined;
  private checking = false;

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

  /** The current state of a file (actions may have changed it since `f` was read). */
  private current(f: FileState): FileState | undefined {
    return this.model.fileForUri(f.uri);
  }

  /** Moves the review base by applying these pending changes to it. */
  private async acceptHunks(file: FileState, hunks: readonly PendingHunk[]): Promise<void> {
    const active = this.model.active;
    if (!active || hunks.length === 0) return;
    let lines = splitLines(stripBom(file.baseText ?? ''));
    // Bottom-up, so each hunk's position in the base is still valid.
    for (const ph of hunks.toSorted((a, b) => b.hunk.oldStart - a.hunk.oldStart))
      lines = applyHunk(lines, ph.hunk);
    const sha = await active.root.blobs.hashText(lines.join(''));
    await this.updateReview((r) => {
      r.files[file.entry.path] = { reviewBase: sha, updatedAt: new Date().toISOString() };
    });
    await this.model.recomputeUri(file.uri);
  }

  async acceptHunk(f: FileState, hunkId: string, version?: number): Promise<boolean> {
    const found = await this.fresh(f, hunkId, version);
    if (!found) return false;
    await this.acceptHunks(found.file, [found.ph]);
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
    if (found.file.liveText === null) {
      void vscode.window.showInformationMessage(
        'ChangeTrail: this file no longer exists. Use "Reject file" to restore it.',
      );
      return false;
    }
    return this.rejectHunks(found.file, [found.ph], note);
  }

  /** Undoes these pending changes in one undoable edit, keeping the document's EOL. */
  private async rejectHunks(
    file: FileState,
    hunks: readonly PendingHunk[],
    note?: string,
  ): Promise<boolean> {
    if (file.liveText === null || hunks.length === 0) return false;
    const doc = await vscode.workspace.openTextDocument(file.uri);
    const wasDirty = doc.isDirty;
    const text = doc.getText();
    if (stripBom(text) !== stripBom(file.liveText)) {
      // A clean document can lag behind a write to disk (it reloads on the
      // file watcher's schedule): the disk is the truth then, so reject there.
      if (!wasDirty && (await this.rejectOnDisk(file, hunks))) {
        await this.recordRejections(file, hunks, note);
        return true;
      }
      // Unsaved edits changed it under us; recompute and let the user retry.
      await this.model.recomputeUri(file.uri);
      return false;
    }
    const liveLines = splitLines(stripBom(text));
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const edit = new vscode.WorkspaceEdit();
    for (const ph of hunks) {
      const { start, end } = hunkNewRange(liveLines, ph.hunk);
      edit.replace(
        doc.uri,
        new vscode.Range(doc.positionAt(start), doc.positionAt(end)),
        withEol(ph.hunk.removed, eol).join(''),
      );
    }
    if (!(await vscode.workspace.applyEdit(edit))) {
      void vscode.window.showErrorMessage('ChangeTrail: could not apply the reject edit.');
      return false;
    }
    if (!wasDirty) await doc.save();
    await this.recordRejections(file, hunks, note);
    return true;
  }

  /**
   * Undoes the changes in the file on disk, when it still holds exactly the
   * text they were computed from. Keeps the BOM and the file's line endings.
   */
  private async rejectOnDisk(file: FileState, hunks: readonly PendingHunk[]): Promise<boolean> {
    let disk: string;
    try {
      disk = (await readFile(file.uri.fsPath)).toString('utf8');
    } catch {
      return false;
    }
    if (disk !== file.liveText) return false;
    const bom = disk.startsWith('\uFEFF') ? '\uFEFF' : '';
    const eol = disk.includes('\r\n') ? '\r\n' : '\n';
    let lines = splitLines(stripBom(disk));
    // Bottom-up, so each change's position is still valid.
    for (const ph of hunks.toSorted((a, b) => b.hunk.newStart - a.hunk.newStart)) {
      const h = ph.hunk;
      lines = [
        ...lines.slice(0, h.newStart),
        ...withEol(h.removed, eol),
        ...lines.slice(h.newStart + h.newLines),
      ];
    }
    try {
      await writeFile(file.uri.fsPath, bom + lines.join(''));
    } catch (err) {
      log.error(`Reject on disk ${file.entry.path}`, err);
      return false;
    }
    return true;
  }

  private async recordRejections(
    file: FileState,
    hunks: readonly PendingHunk[],
    note?: string,
  ): Promise<void> {
    const ts = new Date().toISOString();
    const rejections: Rejection[] = hunks.map((ph) => ({
      ts,
      path: file.entry.path,
      startLine: ph.hunk.newStart + 1,
      removed: ph.hunk.added.join('').slice(0, 4000),
      restored: ph.hunk.removed.join('').slice(0, 4000),
      ...(note ? { note } : {}),
    }));
    await this.updateReview((r) => {
      r.rejections.push(...rejections);
    });
    await this.model.recomputeUri(file.uri);
  }

  /** Adds your reason to the latest rejection in this file (asked after the reject). */
  async noteLatestRejection(storePath: string, note: string): Promise<boolean> {
    let found = false;
    await this.updateReview((r) => {
      const last = r.rejections.findLast((x) => x.path === storePath);
      if (!last) return;
      last.note = note.trim().slice(0, 1000);
      found = true;
    });
    return found;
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

  /**
   * Accepts the changes one prompt made, in these files. A change that mixes
   * this prompt's edits with another prompt's stays pending (counted in `mixed`).
   */
  async acceptTurn(
    files: readonly FileState[],
    turn: number,
  ): Promise<{ accepted: number; mixed: number }> {
    let accepted = 0;
    let mixed = 0;
    for (const f0 of files) {
      const f = this.current(f0);
      if (!f?.pendingTurns.has(turn)) continue;
      const noHistory = f.content || f.pending.every((ph) => ph.origins.length === 0);
      if (noHistory) {
        // Without line history only a file this prompt alone changed can be accepted.
        if (f.entry.turns.length === 1) {
          await this.acceptFile(f);
          accepted += Math.max(1, f.pending.length);
        } else mixed += Math.max(1, f.pending.length);
        continue;
      }
      const mine = f.pending.filter((ph) => {
        const t = claudeTurns(ph);
        return t.length > 0 && t.every((x) => x === turn);
      });
      mixed += f.pending.filter((ph) => {
        const t = claudeTurns(ph);
        return t.includes(turn) && t.some((x) => x !== turn);
      }).length;
      if (mine.length === 0) continue;
      if (f.liveText === null && mine.length === f.pending.length) await this.acceptFile(f);
      else await this.acceptHunks(f, mine);
      accepted += mine.length;
    }
    return { accepted, mixed };
  }

  /** Whether rejecting this file restores it whole (exact baseline bytes). */
  private restoresWhole(f: FileState): boolean {
    return f.reviewBase === f.entry.baseline && f.hiddenMine === 0;
  }

  /** Undoes what is still to review in this file (see the class comment). */
  private async rejectRemaining(f: FileState): Promise<boolean> {
    if (!this.model.isPending(f)) return true;
    if (this.restoresWhole(f)) return this.restoreFile(f);
    if (f.content) return false;
    if (f.liveText !== null) return this.rejectHunks(f, f.pending);
    return this.restoreAccepted(f);
  }

  /** Reject file: asks first unless `confirmed`. */
  async rejectFile(f: FileState, confirmed = false): Promise<boolean> {
    if (!this.ensureTrusted()) return false;
    if (!this.model.active) return false;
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
      const whole = this.restoresWhole(f);
      const mine =
        f.entry.drifts.length > 0 ? ' Your own edits to it since then are discarded too.' : '';
      const msg = !whole
        ? `Reject the ${f.pending.length} change${f.pending.length === 1 ? '' : 's'} in ${name} still to review? What you accepted and your own edits stay.`
        : f.entry.baseline === null
          ? `Delete ${name}? Claude created it in this chat. It goes to the trash.`
          : `Restore ${name} to how it was before this chat?${mine}`;
      const ok = await vscode.window.showWarningMessage(
        msg,
        { modal: true },
        !whole ? 'Reject changes' : f.entry.baseline === null ? 'Delete file' : 'Restore file',
      );
      if (!ok) return false;
    }
    return this.rejectRemaining(f);
  }

  /** Restores the file to its exact baseline bytes (or trashes a file Claude created). */
  private async restoreFile(f: FileState): Promise<boolean> {
    const active = this.model.active;
    if (!active || !f.restorable) return false;
    const name = f.entry.oldPath ? `${f.entry.oldPath} → ${f.entry.path}` : f.entry.path;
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

  /** A file deleted after part of it was accepted comes back as accepted. */
  private async restoreAccepted(f: FileState): Promise<boolean> {
    if (f.baseText === null) return false;
    const bom = f.baselineText?.startsWith('﻿') && !f.baseText.startsWith('﻿');
    try {
      await mkdir(path.dirname(f.uri.fsPath), { recursive: true });
      await writeFile(f.uri.fsPath, `${bom ? '﻿' : ''}${f.baseText}`);
    } catch (err) {
      log.error(`Restore accepted ${f.entry.path}`, err);
      void vscode.window.showErrorMessage(
        `ChangeTrail: could not restore ${f.entry.path}: ${(err as Error).message}`,
      );
      return false;
    }
    await this.updateReview((r) => {
      r.rejections.push({
        ts: new Date().toISOString(),
        path: f.entry.path,
        startLine: 1,
        removed: '',
        restored: '',
        note: 'The user restored this file (you deleted it) to the version they had accepted.',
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

  /** Rejects what is still to review in these files; accepted changes stay. */
  async rejectAll(files: FileState[], confirmed = false): Promise<void> {
    if (!this.ensureTrusted()) return;
    const targets = files.filter(
      (f) => this.model.isPending(f) && (this.restoresWhole(f) ? f.restorable : !f.content),
    );
    if (targets.length === 0) return;
    if (!confirmed) {
      const created = targets.filter(
        (f) => this.restoresWhole(f) && f.entry.baseline === null && f.liveText !== null,
      ).length;
      const detail = created
        ? ` ${created} file${created === 1 ? '' : 's'} Claude created will go to the trash.`
        : '';
      const ok = await vscode.window.showWarningMessage(
        `Reject the changes still to review in ${targets.length} file${targets.length === 1 ? '' : 's'}? What you already accepted stays.${detail}`,
        { modal: true },
        'Reject all',
      );
      if (ok !== 'Reject all') return;
    }
    for (const f of targets) {
      const cur = this.current(f);
      if (cur) await this.rejectRemaining(cur);
    }
  }

  // ------------------------------------------------------------- commits

  /** Watches for new commits while changes wait for review. */
  startCommitWatch(): vscode.Disposable {
    this.commitTimer = setInterval(() => void this.syncCommitted(), COMMIT_CHECK_MS);
    return { dispose: () => clearInterval(this.commitTimer) };
  }

  /**
   * Committed changes count as reviewed: a pending file whose content is
   * exactly what HEAD has is marked reviewed. `userCommit` is set after
   * ChangeTrail's own Commit; otherwise this runs once per new HEAD and skips
   * commits made while Claude was working (Claude may have committed its own
   * changes, which nobody reviewed).
   */
  async syncCommitted(userCommit = false): Promise<number> {
    const active = this.model.active;
    if (!active || this.checking) return 0;
    if (!settings().treatCommittedAsReviewed || this.model.totals().toReview === 0) return 0;
    this.checking = true;
    try {
      const root = active.root.root;
      const head = headCommit(root);
      if (!head) return 0;
      if (!userCommit) {
        if (this.seenHead.get(root) === head.id) return 0;
        const during = this.commitDuringPrompt(head.time);
        if (during === 'maybe') return 0; // Decide once that prompt is over.
        this.seenHead.set(root, head.id);
        if (during === 'yes') return 0;
      } else this.seenHead.set(root, head.id);

      const candidates = this.model
        .fileStates()
        .filter(
          (f) =>
            this.model.isPending(f) &&
            !f.content &&
            f.liveText !== null &&
            !isOutsideWorkspace(f.entry.path),
        );
      if (candidates.length === 0) return 0;
      const ids = headBlobIds(
        root,
        candidates.map((f) => f.entry.path),
      );
      const committed = candidates.filter((f) => {
        const id = ids.get(f.entry.path);
        if (!id) return false;
        const algo = id.length === 64 ? 'sha256' : 'sha1';
        return gitBlobIds(Buffer.from(f.liveText!, 'utf8'), algo).includes(id);
      });
      if (committed.length === 0) return 0;
      const bases = await Promise.all(
        committed.map((f) => active.root.blobs.hashText(stripBom(f.liveText!))),
      );
      const now = new Date().toISOString();
      await this.updateReview((r) => {
        committed.forEach((f, i) => {
          r.files[f.entry.path] = { reviewBase: bases[i]!, updatedAt: now };
        });
      });
      for (const f of committed) await this.model.recomputeUri(f.uri);
      log.info(
        `Marked ${committed.length} committed file(s) reviewed (HEAD ${head.id.slice(0, 8)})`,
      );
      return committed.length;
    } catch (err) {
      log.error('Checking for committed changes', err);
      return 0;
    } finally {
      this.checking = false;
    }
  }

  /**
   * Whether a commit at `time` was made while one of the chat's prompts was
   * running (Claude may have committed its own changes). `maybe`: a prompt
   * that is still open and active could have made it.
   */
  private commitDuringPrompt(time: Date): 'yes' | 'no' | 'maybe' {
    const active = this.model.active;
    if (!active) return 'no';
    const t = time.getTime();
    // Commit times have one-second precision.
    for (const turn of active.view.turns) {
      if (!turn.startedAt || t < Date.parse(turn.startedAt) - 1000) continue;
      if (turn.endedAt) {
        if (t <= Date.parse(turn.endedAt)) return 'yes';
      } else if (this.model.isLive(active.meta, active.view)) return 'maybe';
      else if (t <= Date.parse(active.meta.lastEventAt)) return 'yes';
    }
    return 'no';
  }

  dispose(): void {
    clearInterval(this.commitTimer);
  }
}
