import { existsSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  ensureDir,
  legacyHome,
  mergeRecorderHooks,
  RECORDER_FILE,
  recorderEntries,
  recorderHooks,
  removeRecorderHooks,
  storeHome,
  writeFileAtomic,
} from '@changetrail/core';
import { claudeSettingsFile, findNode, registrations } from './environment';
import { log } from '../util/log';

const MARKETPLACE_SETTING = 'pluginMarketplace';
/** The public GitHub repo doubles as the Claude Code plugin marketplace. */
const DEFAULT_MARKETPLACE = 'Arpitpatidar00/changetrail';

/** Stable location for the recorder used by the settings.json fallback. */
export function installedRecorderPath(): string {
  return path.join(path.dirname(storeHome()), RECORDER_FILE);
}

/** Writes the extension's bundled recorder to the stable location; true if it changed. */
function copyRecorder(ctx: vscode.ExtensionContext): boolean {
  const target = installedRecorderPath();
  const next = readFileSync(vscode.Uri.joinPath(ctx.extensionUri, 'dist', RECORDER_FILE).fsPath);
  if (existsSync(target) && readFileSync(target).equals(next)) return false;
  ensureDir(path.dirname(target));
  // Atomic: a hook may be starting the recorder right now.
  writeFileAtomic(target, next);
  return true;
}

/**
 * Keeps a settings.json registration working across extension updates:
 * refreshes the installed recorder and moves hooks that still point at an
 * older script (recorder.js, which a `"type": "module"` package.json above it
 * breaks) to the current one. Touches only the recorder's own entries.
 */
export function repairRecorderInstall(ctx: vscode.ExtensionContext): void {
  const file = claudeSettingsFile();
  let settings: { hooks?: unknown };
  try {
    settings = JSON.parse(readFileSync(file, 'utf8')) as { hooks?: unknown };
  } catch {
    return;
  }
  const entries = recorderEntries(settings.hooks);
  const target = installedRecorderPath();
  // Only an install made by "Install recorder" (a copy under ~/.changetrail,
  // or ~/.chatdiff before the rename) is ours to maintain.
  const homes = [path.dirname(target), legacyHome()];
  const ours = entries.filter((e) => homes.includes(path.dirname(e.script)));
  if (ours.length === 0) return;
  if (copyRecorder(ctx)) log.info(`Updated ${target}`);
  if (ours.every((e) => e.script === target)) return;
  const node = ours[0]!.command;
  void editSettings(
    (hooks) => mergeRecorderHooks(hooks, recorderHooks(node, target)),
    'ChangeTrail updated its Claude Code hooks. Start a new Claude Code chat to record it.',
  ).then(() => {
    for (const e of ours) if (e.script !== target) rmSync(e.script, { force: true });
    try {
      rmdirSync(legacyHome()); // Only if empty: never deletes recordings.
    } catch {
      // Not empty or already gone.
    }
  });
}

export async function installRecorder(ctx: vscode.ExtensionContext): Promise<void> {
  const reg = registrations();
  const marketplace = vscode.workspace
    .getConfiguration('changetrail')
    .get<string>(MARKETPLACE_SETTING, '');
  type Item = vscode.QuickPickItem & { action: 'plugin' | 'settings' | 'remove' | 'manual' };
  const items: Item[] = [];
  if (marketplace) {
    items.push({
      label: '$(extensions) Install the Claude Code plugin',
      description: 'recommended',
      detail: `Opens Claude Code's plugin dialog (${marketplace}).`,
      action: 'plugin',
    });
  }
  items.push(
    {
      label: '$(settings-gear) Register hooks in ~/.claude/settings.json',
      description: marketplace ? '' : 'recommended',
      detail:
        'Works in the terminal, the VS Code panel and the Desktop app. Backs up the file first.',
      action: 'settings',
    },
    {
      label: '$(terminal) Install the plugin from a terminal…',
      detail: 'Shows the /plugin commands to run in Claude Code.',
      action: 'manual',
    },
  );
  if (reg.settingsHooks)
    items.push({ label: '$(trash) Remove hooks from settings.json', action: 'remove' });
  const status =
    reg.plugin && reg.settingsHooks
      ? 'Registered twice (plugin + settings): events are deduplicated, but one is enough.'
      : reg.plugin
        ? 'The plugin is enabled.'
        : reg.settingsHooks
          ? 'Hooks are registered in settings.json.'
          : 'Not registered yet.';
  const pick = await vscode.window.showQuickPick(items, {
    title: `Install the ChangeTrail recorder · ${status}`,
  });
  if (!pick) return;
  switch (pick.action) {
    case 'plugin': {
      const q = new URLSearchParams({ plugin: 'changetrail', marketplace });
      await vscode.env.openExternal(
        vscode.Uri.parse(
          `${vscode.env.uriScheme}://anthropic.claude-code/install-plugin?${q.toString()}`,
        ),
      );
      return;
    }
    case 'manual': {
      const repo = marketplace || DEFAULT_MARKETPLACE;
      const text = `/plugin marketplace add ${repo}\n/plugin install changetrail@changetrail`;
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage(
        `Run these in Claude Code (copied): ${text.replace('\n', '  then  ')}`,
      );
      return;
    }
    case 'remove':
      await editSettings(
        (hooks) => removeRecorderHooks(hooks),
        'Removed the ChangeTrail hooks from settings.json.',
      );
      return;
    case 'settings':
      await installIntoSettings(ctx);
      return;
  }
}

async function installIntoSettings(ctx: vscode.ExtensionContext): Promise<void> {
  if (registrations().plugin) {
    const go = await vscode.window.showWarningMessage(
      'The ChangeTrail plugin is already enabled. Registering hooks too records each event twice (deduplicated). Continue?',
      { modal: true },
      'Continue',
    );
    if (!go) return;
  }
  const node = await findNode();
  if (!node) {
    void vscode.window.showErrorMessage(
      'ChangeTrail needs Node.js ≥ 20 to record chats, and none was found. Install Node, then try again.',
    );
    return;
  }
  const target = installedRecorderPath();
  const ok = await vscode.window.showInformationMessage(
    `Register the ChangeTrail recorder in ${claudeSettingsFile()}?`,
    {
      modal: true,
      detail: `Hooks run: ${node} ${target}\nThe current file is backed up first. Other hooks are kept.`,
    },
    'Register hooks',
  );
  if (!ok) return;
  copyRecorder(ctx);
  await editSettings(
    (hooks) => mergeRecorderHooks(hooks, recorderHooks(node, target)),
    'ChangeTrail recorder registered. Start a new Claude Code chat (or /hooks to reload) to record it.',
  );
}

async function editSettings(change: (hooks: unknown) => unknown, done: string): Promise<void> {
  const file = claudeSettingsFile();
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8');
    try {
      settings = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      void vscode.window.showErrorMessage(
        `ChangeTrail: ${file} is not valid JSON; fix it first (nothing was changed).`,
      );
      return;
    }
    writeFileAtomic(`${file}.changetrail-backup-${Date.now()}`, raw);
  }
  const hooks = change(settings.hooks);
  if (hooks && Object.keys(hooks as object).length) settings.hooks = hooks;
  else delete settings.hooks;
  ensureDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(settings, null, 2)}\n`);
  log.info(`Updated ${file}`);
  void vscode.window.showInformationMessage(done);
}
