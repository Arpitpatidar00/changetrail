import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { hasRecorderHooks } from '@chatdiff/core';

export function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
}

export function claudeSettingsFile(): string {
  return path.join(claudeDir(), 'settings.json');
}

function run(cmd: string, args: string[], timeout = 5000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (err, stdout) =>
      resolve(err ? undefined : stdout.trim()),
    );
  });
}

/**
 * The extension host runs Electron, not Node, and a Dock-launched editor has
 * a minimal PATH. Resolve `node` the way the user's login shell would.
 */
export async function findNode(): Promise<string | undefined> {
  if (process.platform !== 'win32') {
    const shell = process.env.SHELL || '/bin/zsh';
    const viaShell = await run(shell, ['-lc', 'command -v node'], 8000);
    const candidate = viaShell?.split('\n').pop()?.trim();
    if (candidate && existsSync(candidate)) return candidate;
  } else {
    const where = await run('where', ['node']);
    const first = where?.split(/\r?\n/)[0];
    if (first && existsSync(first)) return first;
  }
  for (const p of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'])
    if (existsSync(p)) return p;
  return undefined;
}

export async function nodeVersion(nodePath: string): Promise<string | undefined> {
  return run(nodePath, ['--version']);
}

export async function gitVersion(): Promise<string | undefined> {
  return run('git', ['--version']);
}

export async function claudeVersion(): Promise<string | undefined> {
  const direct = await run('claude', ['--version']);
  if (direct) return direct;
  if (process.platform === 'win32') return undefined;
  return run(process.env.SHELL || '/bin/zsh', ['-lc', 'claude --version'], 8000);
}

export interface Registration {
  plugin: boolean;
  settingsHooks: boolean;
}

/** Where the recorder is registered: enabled plugin and/or settings.json hooks. */
export function registrations(): Registration {
  try {
    const s = JSON.parse(readFileSync(claudeSettingsFile(), 'utf8')) as {
      hooks?: unknown;
      enabledPlugins?: Record<string, boolean>;
    };
    return {
      plugin: Object.entries(s.enabledPlugins ?? {}).some(
        ([k, v]) => v && k.startsWith('chatdiff@'),
      ),
      settingsHooks: hasRecorderHooks(s.hooks),
    };
  } catch {
    return { plugin: false, settingsHooks: false };
  }
}
