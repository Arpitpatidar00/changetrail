import * as vscode from 'vscode';
import { migrateLegacyStore } from '@changetrail/core';
import { ChatModel } from './model/chatModel';
import { ReviewService } from './review/reviewService';
import { Workspaces } from './store/workspaces';
import { BASE_SCHEME, BLOB_SCHEME, ChatContentProvider } from './editor/contentProvider';
import { DecorationController } from './editor/decorations';
import { ChatCodeLensProvider } from './editor/codeLens';
import { ChangesView } from './views/changesView';
import { SessionsView } from './views/sessionsView';
import { TimelineView } from './views/timelineView';
import { TasksView } from './views/tasksView';
import { ChatFileDecorations, StatusBar } from './views/statusAndBadges';
import { ReviewView } from './views/reviewView';
import { ChatScm } from './scm/chatScm';
import { registerCommands } from './commands';
import { recorderConfig, settings } from './util/settings';
import { log } from './util/log';
import { repairRecorderInstall } from './setup/install';
import { registrations } from './setup/environment';

/** Returned from activate() for integration tests. */
export interface ChangeTrailApi {
  model: ChatModel;
  workspaces: Workspaces;
  review: ReviewService;
  changes: ChangesView;
  reviewCard: ReviewView;
  scm: ChatScm;
}

export function activate(ctx: vscode.ExtensionContext): ChangeTrailApi {
  const t0 = performance.now();
  // Recordings from before the rename (~/.chatdiff/v1) move over once.
  migrateLegacyStore();
  const workspaces = new Workspaces();
  const model = new ChatModel(workspaces);
  const review = new ReviewService(model);
  const content = new ChatContentProvider(model, workspaces);
  const changes = new ChangesView(model, ctx.workspaceState);
  const scm = new ChatScm(model);
  const reviewCard = new ReviewView(ctx, model);

  /** Mirrors recorder-relevant settings into each existing store's config.json. */
  const syncConfig = () => {
    const s = settings();
    for (const root of workspaces.all()) {
      if (!root.store.exists()) continue;
      const cur = root.store.config();
      const next = recorderConfig(s, cur.paused);
      if (JSON.stringify(cur) !== JSON.stringify(next)) root.store.writeConfig(next);
    }
  };

  ctx.subscriptions.push(
    workspaces,
    model,
    content,
    changes,
    scm,
    reviewCard,
    review,
    review.startCommitWatch(),
    // Blobs never change, so their registration gets no onDidChange (an event
    // for changetrail-base URIs on it would only be logged and ignored).
    vscode.workspace.registerTextDocumentContentProvider(BLOB_SCHEME, {
      provideTextDocumentContent: (uri) => content.provideTextDocumentContent(uri),
    }),
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, content),
    new DecorationController(model),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, new ChatCodeLensProvider(model)),
    new SessionsView(model, workspaces, ctx.workspaceState),
    new TimelineView(model),
    new TasksView(model),
    new StatusBar(model),
    new ChatFileDecorations(model),
    workspaces.onDidChange(syncConfig),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('changetrail')) syncConfig();
    }),
    { dispose: () => log.dispose() },
  );
  registerCommands({ ctx, model, review, workspaces, changes, scm, syncConfig });
  syncConfig();
  // Off the activation path: file IO on ~/.claude, never fatal.
  setTimeout(() => {
    try {
      repairRecorderInstall(ctx);
    } catch (err) {
      log.error('Could not check the recorder install', err);
    }
    void offerRecorderInstall(ctx, workspaces);
  }, 0);
  log.info(
    `ChangeTrail ${String(ctx.extension.packageJSON.version)} activated in ${(performance.now() - t0).toFixed(0)} ms (${workspaces.all().length} root(s))`,
  );
  return { model, workspaces, review, changes, reviewCard, scm };
}

export function deactivate(): void {
  // Disposables registered on the context clean up everything.
}

const OFFERED_INSTALL = 'changetrail.offeredRecorderInstall';

/**
 * First run: nothing is recorded until the recorder's hooks are in Claude
 * Code. Asks once, and only when there is no recorder and no recording.
 */
async function offerRecorderInstall(
  ctx: vscode.ExtensionContext,
  workspaces: Workspaces,
): Promise<void> {
  if (ctx.globalState.get(OFFERED_INSTALL)) return;
  const reg = registrations();
  if (reg.plugin || reg.settingsHooks || workspaces.sessions().length > 0) return;
  await ctx.globalState.update(OFFERED_INSTALL, true);
  const pick = await vscode.window.showInformationMessage(
    'ChangeTrail records what each Claude Code chat changes so you can review it here. Install the recorder to start (one click; your other Claude Code settings are kept).',
    'Install recorder',
    'Later',
  );
  if (pick === 'Install recorder')
    await vscode.commands.executeCommand('changetrail.installRecorder');
}
