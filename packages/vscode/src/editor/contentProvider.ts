import * as vscode from 'vscode';
import { stripBom, type Blob } from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';
import type { Workspaces } from '../store/workspaces';

/** Read-only blob at a given sha: `changetrail-blob:/abs/path/file.ts?root=…&sha=…`. */
export const BLOB_SCHEME = 'changetrail-blob';
/** Live review base of a chat file (updates on accept): `changetrail-base:/abs/path/file.ts`. */
export const BASE_SCHEME = 'changetrail-base';

export function blobUri(absPath: string, root: string, sha: Blob, label: string): vscode.Uri {
  const q = new URLSearchParams({ root, sha: sha ?? '', label });
  return vscode.Uri.file(absPath).with({ scheme: BLOB_SCHEME, query: q.toString() });
}

export function baseUri(absPath: string): vscode.Uri {
  return vscode.Uri.file(absPath).with({ scheme: BASE_SCHEME });
}

export class ChatContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly sub: vscode.Disposable;

  constructor(
    private readonly model: ChatModel,
    private readonly workspaces: Workspaces,
  ) {
    this.sub = model.onDidChangeFile((abs) => this.emitter.fire(baseUri(abs)));
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    if (uri.scheme === BASE_SCHEME) {
      const f = this.model.fileForUri(vscode.Uri.file(uri.fsPath));
      return stripBom(f?.baseText ?? '');
    }
    const q = new URLSearchParams(uri.query);
    const sha = q.get('sha');
    const root = this.workspaces.get(q.get('root') ?? '');
    if (!sha || !root) return '';
    return stripBom((await root.blobs.text(sha)) ?? '');
  }

  dispose(): void {
    this.sub.dispose();
    this.emitter.dispose();
  }
}
