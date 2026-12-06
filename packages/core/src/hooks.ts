import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { LEGACY_NAME } from './paths.js';

/**
 * The bundled recorder's file name. `.cjs`, never `.js`: Node decides a `.js`
 * file's module type from the nearest package.json, so a `"type": "module"`
 * one above it (in ~, say) would load the CommonJS bundle as ESM and crash
 * every hook before it could log anything.
 */
export const RECORDER_FILE = 'recorder.cjs';

/** Tools whose edits the recorder captures. */
export const RECORDED_TOOLS = 'Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell';

export interface HookCommand {
  type: 'command';
  command: string;
  args: string[];
  timeout: number;
}

export interface HookMatcher {
  matcher?: string;
  hooks: HookCommand[];
}

export type HookConfig = Record<string, HookMatcher[]>;

/**
 * The recorder's hook registration, shared by the plugin (hooks.json) and the
 * settings.json fallback so the two can never drift.
 */
export function recorderHooks(command: string, script: string): HookConfig {
  const cmd = (timeout: number): HookCommand[] => [
    { type: 'command', command, args: [script], timeout },
  ];
  return {
    SessionStart: [{ hooks: cmd(10) }],
    UserPromptSubmit: [{ hooks: cmd(10) }],
    PreToolUse: [{ matcher: RECORDED_TOOLS, hooks: cmd(30) }],
    PostToolUse: [{ matcher: `${RECORDED_TOOLS}|TodoWrite`, hooks: cmd(30) }],
    PostToolUseFailure: [{ matcher: RECORDED_TOOLS, hooks: cmd(30) }],
    TaskCreated: [{ hooks: cmd(10) }],
    TaskCompleted: [{ hooks: cmd(10) }],
    Stop: [{ hooks: cmd(10) }],
    SessionEnd: [{ hooks: cmd(2) }],
  };
}

/** A Claude Code plugin key (`name@marketplace`) of this recorder, under either name. */
export function isOurPlugin(key: string): boolean {
  return key.startsWith('changetrail@') || key.startsWith(`${LEGACY_NAME}@`);
}

/** Current and older recorder file names, so re-registering replaces old entries. */
const MARK = /recorder\.c?js/;

function isOurs(h: unknown): boolean {
  const s = JSON.stringify(h ?? {});
  return MARK.test(s) && (s.includes('changetrail') || s.includes(LEGACY_NAME));
}

export interface RecorderEntry {
  command: string;
  script: string;
}

/** The distinct `command script` pairs of the recorder's hooks in a settings.json `hooks` object. */
export function recorderEntries(hooks: unknown): RecorderEntry[] {
  const seen = new Map<string, RecorderEntry>();
  for (const ms of Object.values((hooks ?? {}) as HookConfig)) {
    if (!Array.isArray(ms)) continue;
    for (const h of ms.flatMap((m) => m.hooks ?? [])) {
      if (!isOurs(h)) continue;
      const script = h.args?.find((a) => MARK.test(a)) ?? '';
      seen.set(`${h.command}\0${script}`, { command: h.command, script });
    }
  }
  return [...seen.values()];
}

/** Recorder scripts of the installed ChangeTrail plugin(s), from Claude Code's plugin registry. */
export function pluginRecorderScripts(claudeDir: string): string[] {
  try {
    const reg = JSON.parse(
      readFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), 'utf8'),
    ) as { plugins?: Record<string, Array<{ installPath?: string }>> };
    return Object.entries(reg.plugins ?? {})
      .filter(([k]) => isOurPlugin(k))
      .flatMap(([, installs]) => installs.map((i) => i.installPath ?? ''))
      .filter(Boolean)
      .map(
        (dir) =>
          [RECORDER_FILE, 'recorder.js']
            .map((f) => path.join(dir, 'dist', f))
            .find((f) => existsSync(f)) ?? path.join(dir, 'dist', RECORDER_FILE),
      );
  } catch {
    return [];
  }
}

/**
 * Runs the recorder the way a hook would (`--selftest`), so a recorder that
 * cannot even load shows up here instead of failing silently in every chat.
 * Returns undefined when it works, else what went wrong.
 */
export function selfTestRecorder(command: string, script: string): string | undefined {
  if (!existsSync(script)) return `missing: ${script}`;
  const r = spawnSync(command, [script, '--selftest'], { encoding: 'utf8', timeout: 10_000 });
  if (r.error) return r.error.message;
  if (r.status === 0 && r.stdout.trim() === 'ok') return undefined;
  const err = (r.stderr || r.stdout || `exit ${String(r.status)}`).trim().split('\n');
  return err.find((l) => /Error/.test(l))?.trim() ?? err[0];
}

/** Adds the recorder to a settings.json `hooks` object; idempotent. */
export function mergeRecorderHooks(existing: unknown, ours: HookConfig): HookConfig {
  const out: HookConfig = JSON.parse(JSON.stringify(existing ?? {})) as HookConfig;
  const cleaned = removeRecorderHooks(out);
  for (const [event, matchers] of Object.entries(ours)) {
    cleaned[event] = [...(cleaned[event] ?? []), ...matchers];
  }
  return cleaned;
}

/** Removes only the recorder's entries, keeping every other hook. */
export function removeRecorderHooks(existing: unknown): HookConfig {
  const out: HookConfig = JSON.parse(JSON.stringify(existing ?? {})) as HookConfig;
  for (const [event, matchers] of Object.entries(out)) {
    if (!Array.isArray(matchers)) continue;
    const kept = matchers
      .map((m) => ({ ...m, hooks: (m.hooks ?? []).filter((h) => !isOurs(h)) }))
      .filter((m) => m.hooks.length > 0);
    if (kept.length) out[event] = kept;
    else delete out[event];
  }
  return out;
}

export function hasRecorderHooks(hooks: unknown): boolean {
  return Object.values((hooks ?? {}) as HookConfig).some(
    (ms) => Array.isArray(ms) && ms.some((m) => (m.hooks ?? []).some(isOurs)),
  );
}
