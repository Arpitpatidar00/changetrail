import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { gitToplevel, safeRealpath, WorkspaceStore, type SessionMeta } from '@changetrail/core';
import { BlobService } from './blobs';
import { log } from '../util/log';

/** One project root with a ChangeTrail store (a workspace folder or its git toplevel). */
export class RootStore implements vscode.Disposable {
  readonly store: WorkspaceStore;
  readonly blobs: BlobService;
  private watcher: vscode.FileSystemWatcher | undefined;
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private timer: NodeJS.Timeout | undefined;

  constructor(readonly root: string) {
    this.store = new WorkspaceStore(root);
    this.blobs = new BlobService(this.store.git);
    this.watch();
  }

  /** (Re)starts watching the store; it may not exist until the first hook runs. */
  watch(): void {
    this.watcher?.dispose();
    const base = vscode.Uri.file(this.store.dir);
    this.watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(base, 'sessions/*/{events.jsonl,meta.json,review.json}'),
    );
    const fire = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.emitter.fire(), 150);
    };
    this.watcher.onDidChange(fire);
    this.watcher.onDidCreate(fire);
    this.watcher.onDidDelete(fire);
  }

  /** Cheap fingerprint of the store (dir listing + mtimes), for the poll fallback. */
  signature(): string {
    const dir = this.store.sessionsDir;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return 'none';
    }
    const parts = [String(names.length)];
    for (const n of names) {
      for (const f of ['events.jsonl', 'review.json', 'meta.json']) {
        try {
          const st = statSync(path.join(dir, n, f));
          parts.push(`${n}/${f}:${st.mtimeMs}:${st.size}`);
        } catch {
          // Not written yet.
        }
      }
    }
    return parts.join('|');
  }

  /** Forces a refresh (FS watchers can miss events on network drives). */
  poke(): void {
    this.emitter.fire();
  }

  sessions(): SessionMeta[] {
    try {
      return this.store.listSessions();
    } catch (err) {
      log.error(`Reading sessions for ${this.root}`, err);
      return [];
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watcher?.dispose();
    this.blobs.dispose();
    this.emitter.dispose();
  }
}

/** Tracks a store per open workspace folder. */
export class Workspaces implements vscode.Disposable {
  private readonly roots = new Map<string, RootStore>();
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.emitter.event;
  private readonly subs: vscode.Disposable[] = [];

  private readonly signatures = new Map<string, string>();
  private readonly poll: NodeJS.Timeout;

  constructor() {
    this.sync();
    this.subs.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.sync()));
    // Fallback for missed watcher events (store created after startup, network drives).
    this.poll = setInterval(() => this.checkSignatures(), 3_000);
  }

  private checkSignatures(): void {
    for (const [root, rs] of this.roots) {
      const sig = rs.signature();
      const prev = this.signatures.get(root);
      this.signatures.set(root, sig);
      if (prev !== undefined && prev !== sig) {
        if (prev === 'none') rs.watch();
        rs.poke();
      }
    }
  }

  private sync(): void {
    const wanted = new Set<string>();
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      if (f.uri.scheme !== 'file') continue;
      wanted.add(safeRealpath(gitToplevel(f.uri.fsPath) ?? f.uri.fsPath));
    }
    for (const [root, rs] of this.roots) {
      if (!wanted.has(root)) {
        rs.dispose();
        this.roots.delete(root);
      }
    }
    for (const root of wanted) {
      if (this.roots.has(root)) continue;
      const rs = new RootStore(root);
      rs.onDidChange(() => this.emitter.fire());
      this.roots.set(root, rs);
    }
    this.emitter.fire();
  }

  all(): RootStore[] {
    return [...this.roots.values()];
  }

  get(root: string): RootStore | undefined {
    return this.roots.get(root);
  }

  /** Every session across roots, most recent first. */
  sessions(): Array<{ root: RootStore; meta: SessionMeta }> {
    return this.all()
      .flatMap((root) => root.sessions().map((meta) => ({ root, meta })))
      .toSorted((a, b) => b.meta.lastEventAt.localeCompare(a.meta.lastEventAt));
  }

  refresh(): void {
    for (const r of this.roots.values()) r.watch();
    this.emitter.fire();
  }

  dispose(): void {
    clearInterval(this.poll);
    for (const r of this.roots.values()) r.dispose();
    this.roots.clear();
    this.emitter.dispose();
    for (const s of this.subs) s.dispose();
  }
}
