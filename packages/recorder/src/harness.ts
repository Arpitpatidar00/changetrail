/**
 * Test harness: simulates Claude Code hook deliveries around real file
 * effects in a temp project, using the real recorder and shadow git.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  blobReader,
  buildView,
  cleanGitEnv,
  safeRealpath,
  summarizeSession,
  WorkspaceStore,
  type FileDiff,
  type SessionView,
} from '@changetrail/core';
import { parseHookInput } from './payload.js';
import { handle, type HandleResult } from './recorder.js';

export interface HarnessOptions {
  git?: boolean;
  sessionId?: string;
  home?: string;
  root?: string;
}

let seq = 0;

export class Harness {
  readonly home: string;
  readonly root: string;
  sessionId: string;
  promptId = 'p0';
  private readonly ownsDirs: boolean;

  constructor(opts: HarnessOptions = {}) {
    this.ownsDirs = !opts.home;
    this.home = opts.home ?? mkdtempSync(path.join(tmpdir(), 'changetrail-h-home-'));
    this.root = safeRealpath(opts.root ?? mkdtempSync(path.join(tmpdir(), 'changetrail-h-root-')));
    this.sessionId = opts.sessionId ?? `sess-${++seq}`;
    if (opts.git !== false && !opts.root) this.sh('git', ['init', '-q']);
  }

  get env(): NodeJS.ProcessEnv {
    return { CHANGETRAIL_HOME: this.home, CLAUDE_PROJECT_DIR: this.root };
  }

  get ws(): WorkspaceStore {
    return new WorkspaceStore(this.root, this.env);
  }

  /** Another chat in the same project and store. */
  fork(sessionId: string): Harness {
    return new Harness({ home: this.home, root: this.root, sessionId });
  }

  cleanup(): void {
    if (!this.ownsDirs) return;
    rmSync(this.home, { recursive: true, force: true });
    rmSync(this.root, { recursive: true, force: true });
  }

  sh(cmd: string, args: string[]): string {
    const r = spawnSync(cmd, args, {
      cwd: this.root,
      env: {
        ...cleanGitEnv(),
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  }

  file(rel: string, content?: string | Buffer): string {
    const abs = path.join(this.root, rel);
    if (content !== undefined) {
      spawnSync('mkdir', ['-p', path.dirname(abs)]);
      writeFileSync(abs, content);
    }
    return abs;
  }

  read(rel: string): Buffer {
    return readFileSync(path.join(this.root, rel));
  }

  hook(event: string, fields: Record<string, unknown> = {}): HandleResult {
    const payload = {
      session_id: this.sessionId,
      transcript_path: `/tmp/${this.sessionId}.jsonl`,
      cwd: this.root,
      prompt_id: this.promptId,
      hook_event_name: event,
      ...fields,
    };
    const input = parseHookInput(JSON.stringify(payload));
    if (!input) throw new Error('bad payload');
    return handle(input, { env: this.env, spawnWarmup: () => undefined });
  }

  start(source = 'startup'): void {
    this.hook('SessionStart', { source });
  }

  prompt(text: string, promptId = `p${++seq}`): HandleResult {
    this.promptId = promptId;
    return this.hook('UserPromptSubmit', { prompt: text });
  }

  stop(summary = 'Done.'): void {
    this.hook('Stop', { last_assistant_message: summary, stop_hook_active: false });
  }

  /** A file tool call: Pre, the effect, Post. */
  tool(
    tool: 'Edit' | 'Write' | 'MultiEdit' | 'NotebookEdit',
    rel: string,
    effect: () => void,
    extra: Record<string, unknown> = {},
  ): string {
    const id = `toolu_${++seq}`;
    const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path';
    const input = { [key]: path.join(this.root, rel) };
    this.hook('PreToolUse', { tool_name: tool, tool_input: input, tool_use_id: id, ...extra });
    effect();
    this.hook('PostToolUse', {
      tool_name: tool,
      tool_input: input,
      tool_use_id: id,
      tool_response: {},
      ...extra,
    });
    return id;
  }

  edit(rel: string, content: string | Buffer, extra: Record<string, unknown> = {}): string {
    return this.tool('Edit', rel, () => this.file(rel, content), extra);
  }

  write(rel: string, content: string | Buffer, extra: Record<string, unknown> = {}): string {
    return this.tool('Write', rel, () => this.file(rel, content), extra);
  }

  bash(
    command: string,
    effect: () => void = () => undefined,
    opts: { fail?: boolean; extra?: Record<string, unknown> } = {},
  ): string {
    const id = `toolu_${++seq}`;
    const input = { command, description: 'x' };
    this.hook('PreToolUse', {
      tool_name: 'Bash',
      tool_input: input,
      tool_use_id: id,
      ...opts.extra,
    });
    effect();
    if (opts.fail) {
      this.hook('PostToolUseFailure', {
        tool_name: 'Bash',
        tool_input: input,
        tool_use_id: id,
        error: 'Exit code 1',
        ...opts.extra,
      });
    } else {
      this.hook('PostToolUse', {
        tool_name: 'Bash',
        tool_input: input,
        tool_use_id: id,
        tool_response: { stdout: '' },
        ...opts.extra,
      });
    }
    return id;
  }

  view(): SessionView {
    const s = this.ws.session(this.sessionId);
    const meta = s.meta();
    if (!meta) throw new Error('no session');
    return buildView(meta, s.readEvents());
  }

  files(): FileDiff[] {
    return summarizeSession(this.view(), this.root, blobReader(this.ws.git));
  }

  /** What "Reject file" writes: the exact baseline bytes. */
  baselineBytes(rel: string): Buffer | null {
    const entry = this.view().files.find((f) => f.path === rel || f.oldPath === rel);
    if (!entry) throw new Error(`no entry for ${rel}`);
    return entry.baseline ? this.ws.git.catFile(entry.baseline) : null;
  }
}
