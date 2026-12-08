import { isFormatterCommand, isGeneratedPath } from './policy.js';
import type {
  Blob,
  ChangeAuthor,
  ChatEvent,
  ContentFlag,
  DriftEvent,
  FileChangeEvent,
  ReviewState,
  SessionMeta,
  TaskEvent,
} from './schema.js';

export type FileStatus = 'A' | 'M' | 'D' | 'R';

export interface FileEntry {
  path: string;
  /** Set when the chat renamed the file. */
  oldPath?: string;
  /** Content before this chat first touched the file (`null` = absent). */
  baseline: Blob;
  /** Content after this chat's latest change. */
  lastAfter: Blob;
  turns: number[];
  firstTurn: number;
  firstSeq: number;
  lastSeq: number;
  changes: FileChangeEvent[];
  drifts: DriftEvent[];
  authors: ChangeAuthor[];
  agentTypes: string[];
  content?: ContentFlag;
  /** Every change came from a formatter command. */
  formatterOnly: boolean;
  generated: boolean;
  /** The chat touched the file from another chat's or Bash's shared output. */
  shared: boolean;
}

export interface Step {
  seq: number;
  turn: number;
  toolUseId: string;
  tool: string;
  author: ChangeAuthor;
  command?: string;
  agentType?: string;
  changes: FileChangeEvent[];
  failed: boolean;
}

export interface TurnEntry {
  turn: number;
  promptId?: string;
  prompt?: string;
  startedAt?: string;
  endedAt?: string;
  summary?: string;
  durationMs?: number;
  /**
   * Closed without Claude Code's end-of-turn event: the prompt was interrupted
   * (Stop never fires then), or the end was not reported. `endedAt` is the
   * turn's last activity.
   */
  interrupted?: boolean;
  steps: Step[];
}

export interface TaskItem {
  id: string;
  subject: string;
  status: TaskEvent['status'];
  turn: number;
}

export interface SessionView {
  meta: SessionMeta;
  /** Files in first-touch order. */
  files: FileEntry[];
  turns: TurnEntry[];
  tasks: TaskItem[];
  lastSeq: number;
  ended: boolean;
}

export function fileStatus(baseline: Blob, current: Blob, oldPath?: string): FileStatus {
  if (oldPath) return 'R';
  if (baseline === null && current !== null) return 'A';
  if (baseline !== null && current === null) return 'D';
  return 'M';
}

/** Folds the event log into what the viewer shows. Pure and deterministic. */
export function buildView(meta: SessionMeta, events: readonly ChatEvent[]): SessionView {
  const files = new Map<string, FileEntry>();
  const renamedAway = new Set<string>();
  const turns = new Map<number, TurnEntry>();
  const steps = new Map<string, Step>();
  const tasks = new Map<string, TaskItem>();
  let lastSeq = 0;
  let ended = false;
  /** Latest event time per turn, to close turns that never got a turn_end. */
  const lastActivity = new Map<number, string>();
  const closeOpenTurns = (before: number) => {
    for (const t of turns.values()) {
      if (t.turn >= before || t.endedAt || !t.startedAt) continue;
      t.endedAt = lastActivity.get(t.turn) ?? t.startedAt;
      t.interrupted = true;
      const ms = Date.parse(t.endedAt) - Date.parse(t.startedAt);
      if (ms >= 0) t.durationMs = ms;
    }
  };

  const turnOf = (n: number): TurnEntry => {
    let t = turns.get(n);
    if (!t) {
      t = { turn: n, steps: [] };
      turns.set(n, t);
    }
    return t;
  };

  for (const ev of events) {
    lastSeq = Math.max(lastSeq, ev.seq);
    if (ev.type !== 'turn_start' && ev.type !== 'session_end') lastActivity.set(ev.turn, ev.ts);
    switch (ev.type) {
      case 'turn_start': {
        // A new prompt means every earlier one is over, reported or not.
        closeOpenTurns(ev.turn);
        const t = turnOf(ev.turn);
        t.prompt = ev.prompt;
        t.promptId = ev.promptId;
        t.startedAt = ev.ts;
        break;
      }
      case 'turn_end': {
        const t = turnOf(ev.turn);
        t.summary = ev.summary ?? t.summary;
        t.durationMs = ev.durationMs ?? t.durationMs;
        t.endedAt = ev.ts;
        break;
      }
      case 'file_change': {
        let entry = files.get(ev.path);
        if (!entry && ev.oldPath && files.has(ev.oldPath)) {
          // A rename carries the old entry's history (baseline, turns, changes) forward.
          entry = files.get(ev.oldPath)!;
          files.delete(ev.oldPath);
          entry.oldPath = entry.oldPath ?? ev.oldPath;
          entry.path = ev.path;
          entry.generated = isGeneratedPath(ev.path);
          files.set(ev.path, entry);
          renamedAway.add(ev.oldPath);
        }
        if (!entry) {
          if (ev.oldPath) renamedAway.add(ev.oldPath);
          entry = {
            path: ev.path,
            oldPath: ev.oldPath,
            baseline: ev.before,
            lastAfter: ev.after,
            turns: [],
            firstTurn: ev.turn,
            firstSeq: ev.seq,
            lastSeq: ev.seq,
            changes: [],
            drifts: [],
            authors: [],
            agentTypes: [],
            formatterOnly: true,
            generated: isGeneratedPath(ev.path),
            shared: false,
          };
          files.set(ev.path, entry);
        }
        entry.lastAfter = ev.after;
        entry.lastSeq = ev.seq;
        entry.changes.push(ev);
        if (!entry.turns.includes(ev.turn)) entry.turns.push(ev.turn);
        if (!entry.authors.includes(ev.author)) entry.authors.push(ev.author);
        if (ev.agent?.type && !entry.agentTypes.includes(ev.agent.type))
          entry.agentTypes.push(ev.agent.type);
        if (ev.flags?.content) entry.content = ev.flags.content;
        if (ev.flags?.shared) entry.shared = true;
        if (!(ev.author === 'claude-bash' && isFormatterCommand(ev.command)))
          entry.formatterOnly = false;

        let step = steps.get(ev.toolUseId);
        if (!step) {
          step = {
            seq: ev.seq,
            turn: ev.turn,
            toolUseId: ev.toolUseId,
            tool: ev.tool,
            author: ev.author,
            command: ev.command,
            agentType: ev.agent?.type,
            changes: [],
            failed: !!ev.flags?.failed,
          };
          steps.set(ev.toolUseId, step);
          turnOf(ev.turn).steps.push(step);
        }
        step.changes.push(ev);
        break;
      }
      case 'drift':
        files.get(ev.path)?.drifts.push(ev);
        break;
      case 'task': {
        const id = ev.taskId ?? ev.subject;
        const existing = tasks.get(id);
        if (existing) {
          existing.status = ev.status;
          if (ev.subject) existing.subject = ev.subject;
        } else tasks.set(id, { id, subject: ev.subject, status: ev.status, turn: ev.turn });
        break;
      }
      case 'session_end':
        ended = true;
        closeOpenTurns(Number.POSITIVE_INFINITY);
        break;
    }
  }

  // A file renamed away and never recreated is represented by its rename entry.
  for (const p of renamedAway) {
    const e = files.get(p);
    if (e && e.lastAfter === null) files.delete(p);
  }

  return {
    meta,
    files: [...files.values()].toSorted((a, b) => a.firstSeq - b.firstSeq),
    turns: [...turns.values()].toSorted((a, b) => a.turn - b.turn),
    tasks: [...tasks.values()],
    lastSeq,
    ended,
  };
}

/** Short title for a session: explicit title, else its first prompt. */
export function sessionTitle(meta: SessionMeta, maxLen = 80): string {
  const t = (meta.userTitle || meta.title || '').replace(/\s+/g, ' ').trim();
  if (!t) return `Chat ${meta.sessionId.slice(0, 8)}`;
  return t.length > maxLen ? `${t.slice(0, maxLen - 1)}…` : t;
}

/**
 * How many of a chat's files still need review, estimated from the store
 * alone (no diffing): a file with a net recorded change is reviewed once its
 * review base is the last recorded content. Used for chats that are not open;
 * the open chat's exact count comes from diffing the live files.
 */
export function estimateToReview(view: SessionView, review: ReviewState): number {
  return view.files.filter((f) => {
    const changed = f.baseline !== f.lastAfter || !!f.oldPath;
    return changed && review.files[f.path]?.reviewBase !== f.lastAfter;
  }).length;
}

export function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
