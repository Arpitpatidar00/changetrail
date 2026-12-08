import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  blobReader,
  buildView,
  exportMarkdown,
  gitToplevel,
  hasRecorderHooks,
  isOurPlugin,
  pluginRecorderScripts,
  recorderEntries,
  safeRealpath,
  selfTestRecorder,
  sessionTitle,
  storeHome,
  summarizeSession,
  totals,
  truncate,
  unifiedPatch,
  WorkspaceStore,
  type FileDiff,
  type RecorderEntry,
  type SessionView,
} from '@changetrail/core';

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  color: boolean;
}

interface Args {
  cmd: string;
  positional: string[];
  flags: Map<string, string | true>;
}

const HELP = `changetrail: what did this Claude Code chat change?

Usage
  changetrail sessions                     list chats recorded for this project
  changetrail files   [--session <id>]     files a chat changed, with +/−
  changetrail diff    [path] [--session]   unified diff (baseline → current)
  changetrail log     [--session <id>]     turns and steps in order
  changetrail export  --md [--session]     Markdown summary for a PR
  changetrail doctor                       check the recorder setup
  changetrail pause | resume               pause recording for this project
  changetrail gc                           compact the store now

Options
  --session <id|latest>   chat to show (default: latest); id prefixes work
  --root <dir>            project root (default: git toplevel of cwd)
  --json                  machine-readable output
`;

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) flags.set(k, v);
      else if (argv[i + 1] && !argv[i + 1]!.startsWith('--') && ['session', 'root'].includes(k))
        flags.set(k, argv[++i]!);
      else flags.set(k, true);
    } else positional.push(a);
  }
  return { cmd: positional.shift() ?? 'help', positional, flags };
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const args = parseArgs(argv);
  const rootFlag = args.flags.get('root');
  const root = safeRealpath(
    typeof rootFlag === 'string' ? rootFlag : (gitToplevel(io.cwd) ?? io.cwd),
  );
  const ws = new WorkspaceStore(root, io.env);
  const json = args.flags.has('json');
  const c = colors(io.color);

  switch (args.cmd) {
    case 'help':
    case '--help':
    case '-h':
      io.out(HELP);
      return 0;
    case 'sessions': {
      const sessions = ws.listSessions();
      if (json) {
        io.out(`${JSON.stringify(sessions, null, 2)}\n`);
        return 0;
      }
      if (sessions.length === 0) {
        io.out(
          `No chats recorded for ${root}.\nRun \`changetrail doctor\` if you expected some.\n`,
        );
        return 0;
      }
      for (const m of sessions) {
        const view = loadView(ws, m.sessionId);
        const live = !view?.ended && Date.now() - Date.parse(m.lastEventAt) < 30 * 60_000;
        io.out(
          `${live ? c.green('●') : c.dim('○')} ${c.bold(m.sessionId.slice(0, 8))}  ${sessionTitle(m, 60)}  ` +
            `${c.dim(`${relTime(m.lastEventAt)} · ${view?.files.length ?? 0} files`)}\n`,
        );
      }
      return 0;
    }
    case 'files':
    case 'diff':
    case 'log':
    case 'export': {
      const id = resolveSession(ws, args.flags.get('session'));
      if (!id) {
        io.err(`No matching chat for ${root}.\n`);
        return 1;
      }
      const view = loadView(ws, id)!;
      const read = blobReader(ws.git);
      const files = summarizeSession(view, root, read);
      if (args.cmd === 'files') printFiles(io, view, files, json, c);
      else if (args.cmd === 'diff') printDiff(io, files, args.positional[0], c);
      else if (args.cmd === 'log') printLog(io, view, json, c);
      else io.out(exportMarkdown(view, files));
      return 0;
    }
    case 'doctor':
      return doctor(io, ws, root, c);
    case 'pause':
    case 'resume':
      ws.init();
      ws.writeConfig({ ...ws.config(), paused: args.cmd === 'pause' });
      io.out(`Recording ${args.cmd === 'pause' ? 'paused' : 'resumed'} for ${root}.\n`);
      return 0;
    case 'gc':
      if (!ws.exists()) return 0;
      ws.lock(() => ws.collectGarbage(), { timeoutMs: 60_000 });
      io.out('Store compacted.\n');
      return 0;
    default:
      io.err(`Unknown command: ${args.cmd}\n\n${HELP}`);
      return 2;
  }
}

function loadView(ws: WorkspaceStore, id: string): SessionView | undefined {
  const s = ws.session(id);
  const meta = s.meta();
  return meta ? buildView(meta, s.readEvents()) : undefined;
}

export function resolveSession(
  ws: WorkspaceStore,
  flag: string | true | undefined,
): string | undefined {
  const sessions = ws.listSessions();
  if (!flag || flag === true || flag === 'latest') return sessions[0]?.sessionId;
  return (
    sessions.find((m) => m.sessionId === flag)?.sessionId ??
    sessions.find((m) => m.sessionId.startsWith(flag))?.sessionId
  );
}

function printFiles(
  io: CliIo,
  view: SessionView,
  files: FileDiff[],
  json: boolean,
  c: Colors,
): void {
  if (json) {
    io.out(
      `${JSON.stringify(
        files.map((f) => ({
          path: f.entry.path,
          oldPath: f.entry.oldPath,
          status: f.status,
          added: f.stats.added,
          removed: f.stats.removed,
          turns: f.entry.turns,
          authors: f.entry.authors,
          content: f.entry.content,
        })),
        null,
        2,
      )}\n`,
    );
    return;
  }
  const t = totals(files);
  io.out(
    `${c.bold(sessionTitle(view.meta, 70))}\n${files.length} files  ${c.green(`+${t.added}`)} ${c.red(`−${t.removed}`)}\n\n`,
  );
  for (const f of files) {
    const name = f.entry.oldPath ? `${f.entry.oldPath} → ${f.entry.path}` : f.entry.path;
    const extra = f.entry.content ? c.yellow(` [${f.entry.content}: content not stored]`) : '';
    io.out(
      `${statusColor(f.status, c)}  ${c.green(`+${f.stats.added}`.padStart(6))} ${c.red(`−${f.stats.removed}`.padStart(6))}  ${name}` +
        `${c.dim(`  T${f.entry.turns.join(',T')}`)}${extra}\n`,
    );
  }
}

function printDiff(io: CliIo, files: FileDiff[], only: string | undefined, c: Colors): void {
  for (const f of files) {
    if (only && f.entry.path !== only && !f.entry.path.endsWith(`/${only}`)) continue;
    const patch = unifiedPatch(
      f.entry.path,
      f.entry.baseline === null ? null : (f.baseText ?? ''),
      f.liveText,
      f.entry.oldPath,
    );
    for (const line of patch.split('\n')) {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff '))
        io.out(`${c.bold(line)}\n`);
      else if (line.startsWith('+')) io.out(`${c.green(line)}\n`);
      else if (line.startsWith('-')) io.out(`${c.red(line)}\n`);
      else if (line.startsWith('@@')) io.out(`${c.cyan(line)}\n`);
      else if (line) io.out(`${line}\n`);
    }
  }
}

function printLog(io: CliIo, view: SessionView, json: boolean, c: Colors): void {
  if (json) {
    io.out(`${JSON.stringify(view.turns, null, 2)}\n`);
    return;
  }
  for (const t of view.turns) {
    const dur = `${t.durationMs ? ` · ${fmtDuration(t.durationMs)}` : ''}${t.interrupted ? ' · stopped' : ''}`;
    io.out(
      `${c.bold(`T${t.turn}`)} ${truncate((t.prompt ?? '').replace(/\s+/g, ' '), 90)}${c.dim(dur)}\n`,
    );
    for (const s of t.steps) {
      const label = s.command
        ? `Bash: ${truncate(s.command, 60)}`
        : `${s.tool} ${s.changes[0]?.path ?? ''}`;
      const agent = s.agentType ? c.dim(` [${s.agentType}]`) : '';
      io.out(
        `   ${c.dim('·')} ${label}${agent}${c.dim(` · ${s.changes.length} file${s.changes.length === 1 ? '' : 's'}`)}${s.failed ? c.yellow(' (failed)') : ''}\n`,
      );
    }
    if (t.summary) io.out(`   ${c.dim(`↳ ${truncate(t.summary.replace(/\s+/g, ' '), 110)}`)}\n`);
  }
}

function run(bin: string, args: string[]) {
  return spawnSync(bin, args, { encoding: 'utf8', timeout: 5000 });
}

function doctor(io: CliIo, ws: WorkspaceStore, root: string, c: Colors): number {
  const ok = (s: string) => io.out(`${c.green('✓')} ${s}\n`);
  const warn = (s: string) => io.out(`${c.yellow('!')} ${s}\n`);
  let problems = 0;

  const node = process.versions.node;
  if (Number(node.split('.')[0]) >= 20) ok(`node ${node} (${process.execPath})`);
  else {
    warn(`node ${node}: ChangeTrail needs ≥ 20`);
    problems++;
  }

  const gv = run('git', ['--version']).stdout?.trim();
  const m = /(\d+)\.(\d+)/.exec(gv ?? '');
  if (m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 37))) ok(gv!);
  else {
    warn(`git ≥ 2.37 required (found: ${gv ?? 'none'})`);
    problems++;
  }

  const cv = run('claude', ['--version']).stdout?.trim();
  if (cv) ok(`Claude Code ${cv}`);
  else warn('claude not on PATH (fine if you only use the VS Code panel)');

  const reg = recorderRegistrations(io.env);
  if (reg.length === 0) {
    warn('Recorder not registered: install the plugin or run "ChangeTrail: Install recorder"');
    problems++;
  } else if (reg.length > 1)
    warn(
      `Recorder registered ${reg.length} times (${reg.join(', ')}); events are deduplicated but one is enough`,
    );
  else ok(`Recorder registered via ${reg[0]}`);
  for (const { command, script } of registeredRecorders(io.env)) {
    const err = selfTestRecorder(command, script);
    if (!err) ok(`Recorder runs: ${script}`);
    else {
      warn(
        `Recorder fails to run (${script}): ${err}\n    → reinstall it ("ChangeTrail: Install recorder")`,
      );
      problems++;
    }
  }

  const home = storeHome(io.env);
  try {
    accessSync(existsSync(home) ? home : path.dirname(home), constants.W_OK);
    ok(`Store writable: ${home}`);
  } catch {
    warn(`Store not writable: ${home}`);
    problems++;
  }
  ok(`Project root: ${root}`);
  if (ws.config().paused) warn('Recording is paused for this project (changetrail resume)');
  const latest = ws.listSessions()[0];
  if (latest) ok(`Last event ${relTime(latest.lastEventAt)} (${sessionTitle(latest, 50)})`);
  else warn('No events recorded for this project yet');
  for (const log of [ws.errorsLog, path.join(home, 'errors.log')]) {
    try {
      const tail = readFileSync(log, 'utf8').trim().split('\n').slice(-3);
      if (tail.length && statSync(log).mtimeMs > Date.now() - 86_400_000)
        warn(`Recent recorder errors (${log}):\n    ${tail.join('\n    ')}`);
    } catch {
      // No log.
    }
  }
  return problems ? 1 : 0;
}

/** Every recorder Claude Code would run: settings.json hooks and installed plugins. */
function registeredRecorders(env: NodeJS.ProcessEnv): RecorderEntry[] {
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
  let hooks: unknown;
  try {
    hooks = (
      JSON.parse(readFileSync(path.join(claudeDir, 'settings.json'), 'utf8')) as { hooks?: unknown }
    ).hooks;
  } catch {
    hooks = undefined;
  }
  return [
    ...recorderEntries(hooks),
    ...pluginRecorderScripts(claudeDir).map((script) => ({ command: 'node', script })),
  ];
}

/** Where the recorder is registered: plugin (enabled) and/or settings hooks. */
export function recorderRegistrations(env: NodeJS.ProcessEnv): string[] {
  const found: string[] = [];
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude');
  try {
    const settings = JSON.parse(readFileSync(path.join(claudeDir, 'settings.json'), 'utf8')) as {
      hooks?: unknown;
      enabledPlugins?: Record<string, boolean>;
    };
    if (hasRecorderHooks(settings.hooks)) found.push('settings.json hooks');
    if (Object.entries(settings.enabledPlugins ?? {}).some(([k, v]) => v && isOurPlugin(k)))
      found.push('plugin');
  } catch {
    // No settings.
  }
  return found;
}

// ---------------------------------------------------------------------------

type Colors = Record<'bold' | 'dim' | 'green' | 'red' | 'yellow' | 'cyan', (s: string) => string>;

function colors(on: boolean): Colors {
  const w = (code: number) => (s: string) => (on ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { bold: w(1), dim: w(2), green: w(32), red: w(31), yellow: w(33), cyan: w(36) };
}

function statusColor(s: string, c: Colors): string {
  return s === 'A' ? c.green(s) : s === 'D' ? c.red(s) : s === 'R' ? c.cyan(s) : c.yellow(s);
}

export function relTime(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}
