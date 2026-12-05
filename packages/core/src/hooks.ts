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

const MARK = 'recorder.js';

function isOurs(h: unknown): boolean {
  const s = JSON.stringify(h ?? {});
  return s.includes(MARK) && (s.includes('chatdiff') || s.includes('.chatdiff'));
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
