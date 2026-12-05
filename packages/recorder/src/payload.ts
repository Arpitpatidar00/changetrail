/**
 * Tolerant view of Claude Code hook input. Field names are verified against
 * fixtures/claude-code-2.1.308; anything missing degrades to `undefined`.
 */

export interface HookInput {
  event: string;
  sessionId: string;
  cwd?: string;
  transcriptPath?: string;
  promptId?: string;
  source?: string;
  prompt?: string;
  toolName?: string;
  toolUseId?: string;
  toolInput: Record<string, unknown>;
  toolResponse: unknown;
  agentId?: string;
  agentType?: string;
  lastAssistantMessage?: string;
  reason?: string;
  taskId?: string;
  taskSubject?: string;
  sessionTitle?: string;
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export function parseHookInput(raw: string): HookInput | undefined {
  let j: Record<string, unknown>;
  try {
    j = obj(JSON.parse(raw));
  } catch {
    return undefined;
  }
  const event = str(j.hook_event_name);
  const sessionId = str(j.session_id);
  if (!event || !sessionId) return undefined;
  return {
    event,
    sessionId,
    cwd: str(j.cwd),
    transcriptPath: str(j.transcript_path),
    promptId: str(j.prompt_id),
    source: str(j.source),
    prompt: typeof j.prompt === 'string' ? j.prompt : undefined,
    toolName: str(j.tool_name),
    toolUseId: str(j.tool_use_id),
    toolInput: obj(j.tool_input),
    toolResponse: j.tool_response,
    agentId: str(j.agent_id),
    agentType: str(j.agent_type),
    lastAssistantMessage: str(j.last_assistant_message),
    reason: str(j.reason),
    taskId: str(j.task_id),
    taskSubject: str(j.task_subject) ?? str(j.subject),
    sessionTitle: str(j.session_title),
  };
}

export const FILE_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** NotebookEdit uses `notebook_path`; the others `file_path`. */
export function toolFilePath(input: HookInput): string | undefined {
  return (
    str(input.toolInput.file_path) ??
    str(input.toolInput.notebook_path) ??
    str(input.toolInput.path)
  );
}

export function toolCommand(input: HookInput): string | undefined {
  return str(input.toolInput.command);
}

export interface Todo {
  content: string;
  status: string;
}

/** TodoWrite: `tool_response.{oldTodos,newTodos}`, falling back to `tool_input.todos`. */
export function todoChanges(input: HookInput): { old: Todo[]; next: Todo[] } {
  const toTodos = (v: unknown): Todo[] =>
    Array.isArray(v)
      ? v
          .map((t) => obj(t))
          .filter((t) => typeof t.content === 'string')
          .map((t) => ({ content: String(t.content), status: String(t.status ?? 'pending') }))
      : [];
  const resp = obj(input.toolResponse);
  const next = toTodos(resp.newTodos ?? input.toolInput.todos);
  return { old: toTodos(resp.oldTodos), next };
}

/** Edit/Write responses carry the pre-edit text: a fallback when Pre was missed. */
export function originalFileFromResponse(input: HookInput): string | null | undefined {
  const r = obj(input.toolResponse);
  if ('originalFile' in r) return typeof r.originalFile === 'string' ? r.originalFile : null;
  if ('original_file' in r) return typeof r.original_file === 'string' ? r.original_file : null;
  return undefined;
}
