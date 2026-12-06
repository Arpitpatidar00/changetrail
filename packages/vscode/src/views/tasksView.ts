import * as vscode from 'vscode';
import type { TaskItem } from '@changetrail/core';
import type { ChatModel } from '../model/chatModel';

/** Claude's checklist (TaskCreate/TaskUpdate or TodoWrite) for the active chat. */
export class TasksView implements vscode.TreeDataProvider<TaskItem>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TaskItem | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly view: vscode.TreeView<TaskItem>;
  private readonly sub: vscode.Disposable;

  constructor(private readonly model: ChatModel) {
    this.view = vscode.window.createTreeView('changetrail.tasks', { treeDataProvider: this });
    this.sub = model.onDidChange(() => {
      const tasks = model.active?.view.tasks ?? [];
      const done = tasks.filter((t) => t.status === 'completed').length;
      this.view.description = tasks.length ? `${done}/${tasks.length} done` : undefined;
      this.emitter.fire(undefined);
    });
  }

  getChildren(node?: TaskItem): TaskItem[] {
    return node ? [] : (this.model.active?.view.tasks ?? []);
  }

  getTreeItem(t: TaskItem): vscode.TreeItem {
    const item = new vscode.TreeItem(t.subject);
    item.id = t.id;
    item.description = `T${t.turn}`;
    item.iconPath =
      t.status === 'completed'
        ? new vscode.ThemeIcon('pass-filled', new vscode.ThemeColor('testing.iconPassed'))
        : t.status === 'in_progress'
          ? new vscode.ThemeIcon('loading~spin')
          : new vscode.ThemeIcon('circle-large-outline');
    item.tooltip = `${t.subject} (${t.status.replace('_', ' ')})`;
    return item;
  }

  dispose(): void {
    this.sub.dispose();
    this.view.dispose();
    this.emitter.dispose();
  }
}
