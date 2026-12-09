/**
 * The store is the only contract between the recorder and the viewer.
 * Every persisted record carries `v: 1`; readers refuse newer versions.
 */

export const STORE_VERSION = 1 as const;

/** Shadow-git blob sha; `null` means the file was absent. */
export type Blob = string | null;

export type SessionSource = 'startup' | 'resume' | 'clear' | 'compact' | 'fork' | 'unknown';

export interface SessionMeta {
  v: 1;
  sessionId: string;
  /** Absolute project root (realpath). */
  root: string;
  /** First prompt (≤ 80 chars) unless Claude Code provides a title. */
  title?: string;
  /** Set by the user (Rename chat); wins over `title`. The recorder keeps it as is. */
  userTitle?: string;
  source: SessionSource;
  startedAt: string;
  lastEventAt: string;
  endedAt?: string;
  branch?: string;
  headAtStart?: string;
  transcriptPath?: string;
}

export type ContentFlag = 'secret' | 'binary' | 'too-large';
/**
 * `external`: a file that changed during a prompt without a tool call the
 * recorder saw (an MCP tool, a background process, or the user), found by
 * comparing snapshots at the prompt's start and end.
 */
export type ChangeAuthor = 'claude-edit' | 'claude-bash' | 'external';
export type DriftAuthor = 'user' | 'other-chat' | 'unknown';

interface Base {
  v: 1;
  seq: number;
  ts: string;
  turn: number;
  promptId?: string;
  /** Idempotency key of the hook delivery that produced this event. */
  key?: string;
}

export interface TurnStartEvent extends Base {
  type: 'turn_start';
  prompt: string;
}

export interface TurnEndEvent extends Base {
  type: 'turn_end';
  summary?: string;
  durationMs?: number;
}

export interface FileChangeEvent extends Base {
  type: 'file_change';
  toolUseId: string;
  tool: string;
  author: ChangeAuthor;
  /** Workspace-relative POSIX path, or absolute when outside the root. */
  path: string;
  /** Previous path when this change is a rename. */
  oldPath?: string;
  before: Blob;
  after: Blob;
  /** Bash command, ≤ 300 chars. */
  command?: string;
  agent?: { id?: string; type?: string };
  flags?: { shared?: boolean; content?: ContentFlag; failed?: boolean };
}

export interface DriftEvent extends Base {
  type: 'drift';
  path: string;
  before: Blob;
  after: Blob;
  author: DriftAuthor;
  /** Session that produced `after`, when author is other-chat. */
  otherSession?: string;
}

export interface TaskEvent extends Base {
  type: 'task';
  taskId?: string;
  subject: string;
  status: 'created' | 'in_progress' | 'completed';
}

export interface SessionEndEvent extends Base {
  type: 'session_end';
  reason?: string;
}

export type ChatEvent =
  TurnStartEvent | TurnEndEvent | FileChangeEvent | DriftEvent | TaskEvent | SessionEndEvent;

/** Distributes Omit over the union so each variant keeps its own fields. */
export type NewEvent = ChatEvent extends infer E
  ? E extends ChatEvent
    ? Omit<E, 'v' | 'seq' | 'ts' | 'turn'> & { turn?: number }
    : never
  : never;

/** Recorder cache. Always rebuildable from events.jsonl. */
export interface SessionState {
  v: 1;
  seq: number;
  turn: number;
  /** prompt_id → turn */
  promptTurns: Record<string, number>;
  /** Turn start timestamps, for turn durations. */
  turnStartedAt: Record<string, string>;
  lastTree?: string;
  /** Snapshot at the current prompt's start, for changes no tool call reported. */
  turnTree?: string;
  /** First-touch content per path. */
  baseline: Record<string, Blob>;
  /** Content after this chat's latest change per path. */
  lastKnown: Record<string, Blob>;
  /** Paths whose stored blobs are placeholders (content not stored). */
  contentFlags: Record<string, ContentFlag>;
  /** Idempotency keys (bounded ring). */
  seen: string[];
  /** Rejections already sent to Claude (reject notes). */
  injectedUpTo: number;
}

export interface ReviewFileState {
  reviewBase: Blob;
  updatedAt: string;
}

export interface Rejection {
  ts: string;
  path: string;
  startLine: number;
  removed: string;
  restored: string;
  note?: string;
}

/** Written only by the extension. */
export interface ReviewState {
  v: 1;
  files: Record<string, ReviewFileState>;
  rejections: Rejection[];
}

/** Workspace-level settings the extension mirrors for the recorder. */
export interface WorkspaceConfig {
  v: 1;
  paused?: boolean;
  injectRejectNotes?: boolean;
  storePrompts?: boolean;
  secretGlobs?: string[];
  maxFileSizeMB?: number;
  retentionDays?: number;
}

export function emptyState(): SessionState {
  return {
    v: STORE_VERSION,
    seq: 0,
    turn: 0,
    promptTurns: {},
    turnStartedAt: {},
    baseline: {},
    lastKnown: {},
    contentFlags: {},
    seen: [],
    injectedUpTo: 0,
  };
}

export function emptyReview(): ReviewState {
  return { v: STORE_VERSION, files: {}, rejections: [] };
}

export class StoreVersionError extends Error {
  constructor(readonly found: unknown) {
    super(
      `ChangeTrail store version ${String(found)} is newer than this build understands. Update ChangeTrail.`,
    );
    this.name = 'StoreVersionError';
  }
}

/** Throws when a record was written by a newer ChangeTrail. */
export function assertVersion(record: { v?: unknown } | null | undefined): void {
  if (record && typeof record.v === 'number' && record.v > STORE_VERSION) {
    throw new StoreVersionError(record.v);
  }
}
