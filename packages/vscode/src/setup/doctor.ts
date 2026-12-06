import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import {
  pluginRecorderScripts,
  recorderEntries,
  selfTestRecorder,
  sessionTitle,
  storeHome,
} from '@changetrail/core';
import type { Workspaces } from '../store/workspaces';
import {
  claudeDir,
  claudeSettingsFile,
  claudeVersion,
  findNode,
  gitVersion,
  nodeVersion,
  registrations,
} from './environment';
import { log } from '../util/log';
import { relTime } from '../util/format';

interface Check {
  ok: boolean | 'warn';
  label: string;
  fix?: string;
}

export async function runDoctor(workspaces: Workspaces): Promise<void> {
  const checks = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'ChangeTrail Doctor' },
    () => collect(workspaces),
  );
  const lines = checks.map(
    (c) =>
      `${c.ok === true ? '✓' : c.ok === 'warn' ? '!' : '✗'} ${c.label}${c.fix ? `\n    → ${c.fix}` : ''}`,
  );
  const report = [
    `ChangeTrail Doctor · ${new Date().toISOString()}`,
    `VS Code ${vscode.version} (${vscode.env.appName}, ${vscode.env.uriScheme}) · ${process.platform}`,
    ...lines,
  ].join('\n');
  log.info(`\n${report}`);
  const bad = checks.filter((c) => c.ok === false).length;
  const warn = checks.filter((c) => c.ok === 'warn').length;
  const msg = bad
    ? `ChangeTrail Doctor: ${bad} problem${bad === 1 ? '' : 's'} found.`
    : warn
      ? `ChangeTrail Doctor: OK with ${warn} warning${warn === 1 ? '' : 's'}.`
      : 'ChangeTrail Doctor: everything looks good.';
  const action = await (
    bad ? vscode.window.showErrorMessage : vscode.window.showInformationMessage
  )(msg, 'Show report', 'Copy diagnostics');
  if (action === 'Show report') log.show();
  if (action === 'Copy diagnostics') await vscode.env.clipboard.writeText(report);
}

async function collect(workspaces: Workspaces): Promise<Check[]> {
  const checks: Check[] = [];
  const [claude, git, node] = await Promise.all([claudeVersion(), gitVersion(), findNode()]);
  checks.push(
    claude
      ? { ok: true, label: `Claude Code ${claude}` }
      : {
          ok: 'warn',
          label: 'claude not found on PATH',
          fix: 'Fine if you only use the Claude Code panel.',
        },
  );

  const reg = registrations();
  if (reg.plugin && reg.settingsHooks)
    checks.push({
      ok: 'warn',
      label: 'Recorder registered twice (plugin + settings.json)',
      fix: 'Events are deduplicated; remove one with "ChangeTrail: Install recorder".',
    });
  else if (reg.plugin || reg.settingsHooks)
    checks.push({
      ok: true,
      label: `Recorder registered via ${reg.plugin ? 'plugin' : 'settings.json hooks'}`,
    });
  else
    checks.push({
      ok: false,
      label: 'Recorder not registered',
      fix: 'Run "ChangeTrail: Install recorder". If you installed the plugin, check /plugin and /hooks in Claude Code.',
    });

  checks.push(...recorderRuns(node));

  if (node) {
    const v = await nodeVersion(node);
    const major = Number(/v(\d+)/.exec(v ?? '')?.[1] ?? 0);
    checks.push(
      major >= 20
        ? { ok: true, label: `node ${v} (${node})` }
        : { ok: false, label: `node ${v ?? '?'} at ${node}`, fix: 'ChangeTrail needs Node ≥ 20.' },
    );
  } else
    checks.push({
      ok: false,
      label: 'node not found',
      fix: 'Install Node ≥ 20; hooks run `node`.',
    });

  const gm = /(\d+)\.(\d+)/.exec(git ?? '');
  const gitOk = !!gm && (Number(gm[1]) > 2 || (Number(gm[1]) === 2 && Number(gm[2]) >= 37));
  checks.push(
    gitOk
      ? { ok: true, label: git! }
      : { ok: false, label: `git ${git ?? 'not found'}`, fix: 'ChangeTrail needs git ≥ 2.37.' },
  );

  const home = storeHome();
  try {
    accessSync(existsSync(home) ? home : path.dirname(home), constants.W_OK);
    checks.push({ ok: true, label: `Store writable: ${home}` });
  } catch {
    checks.push({ ok: false, label: `Store not writable: ${home}` });
  }

  for (const root of workspaces.all()) {
    const store = root.store;
    if (store.config().paused)
      checks.push({
        ok: 'warn',
        label: `Recording paused for ${root.root}`,
        fix: 'Run "ChangeTrail: Pause / resume recording".',
      });
    const fsm = store.git.isInitialized()
      ? safeConfig(path.join(store.git.gitDir, 'config'))
      : undefined;
    if (fsm !== undefined)
      checks.push({
        ok: true,
        label: `Shadow repo ready (fsmonitor ${fsm.includes('fsmonitor = true') ? 'on' : 'off'})`,
      });
    const latest = root.sessions()[0];
    if (latest)
      checks.push({
        ok: true,
        label: `Last event ${relTime(latest.lastEventAt)} ago in ${path.basename(root.root)} ("${sessionTitle(latest, 40)}")`,
      });
    else
      checks.push({
        ok: 'warn',
        label: `No chats recorded for ${root.root} yet`,
        fix: 'Start a Claude Code chat in this folder after installing the recorder.',
      });
    for (const file of [store.errorsLog, path.join(home, 'errors.log')]) {
      try {
        if (statSync(file).mtimeMs < Date.now() - 86_400_000) continue;
        const tail = readFileSync(file, 'utf8').trim().split('\n').slice(-3).join('\n    ');
        checks.push({ ok: 'warn', label: `Recent recorder errors (${file}):\n    ${tail}` });
      } catch {
        // No log.
      }
    }
  }
  return checks;
}

/** Runs every registered recorder the way Claude Code would; catches one that cannot load. */
function recorderRuns(node: string | undefined): Check[] {
  let hooks: unknown;
  try {
    hooks = (JSON.parse(readFileSync(claudeSettingsFile(), 'utf8')) as { hooks?: unknown }).hooks;
  } catch {
    hooks = undefined;
  }
  const runs = [
    ...recorderEntries(hooks),
    ...(node
      ? pluginRecorderScripts(claudeDir()).map((script) => ({ command: node, script }))
      : []),
  ];
  return runs.map(({ command, script }) => {
    const err = selfTestRecorder(command, script);
    return err
      ? {
          ok: false,
          label: `Recorder fails to run (${script}): ${err}`,
          fix: 'Run "ChangeTrail: Install recorder" again to reinstall it.',
        }
      : { ok: true, label: `Recorder runs: ${script}` };
  });
}

function safeConfig(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}
