import type { DiffStats } from './diff.js';
import { sessionTitle, type FileEntry, type FileStatus, type SessionView } from './view.js';

export interface FileSummary {
  entry: FileEntry;
  status: FileStatus;
  stats: DiffStats;
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_[\]<>|]/g, '\\$&');
}

function quote(s: string, max: number): string {
  const t = s.trim().slice(0, max);
  return t
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/** A PR-ready summary: per turn, the prompt, Claude's summary, and files with +/−. */
export function exportMarkdown(view: SessionView, files: readonly FileSummary[]): string {
  const total = files.reduce(
    (acc, f) => ({ added: acc.added + f.stats.added, removed: acc.removed + f.stats.removed }),
    { added: 0, removed: 0 },
  );
  const out: string[] = [
    `## ${escapeMd(sessionTitle(view.meta))}`,
    '',
    `${files.length} file${files.length === 1 ? '' : 's'} changed · +${total.added} −${total.removed}` +
      (view.meta.branch ? ` · branch \`${view.meta.branch}\`` : ''),
    '',
  ];
  const byTurn = new Map<number, FileSummary[]>();
  for (const f of files) {
    const list = byTurn.get(f.entry.firstTurn) ?? [];
    list.push(f);
    byTurn.set(f.entry.firstTurn, list);
  }
  for (const turn of view.turns) {
    const tf = byTurn.get(turn.turn) ?? [];
    if (tf.length === 0 && !turn.summary) continue;
    out.push(`### Turn ${turn.turn}`, '');
    if (turn.prompt) out.push('**Prompt**', '', quote(turn.prompt, 600), '');
    if (turn.summary) out.push('**Claude**', '', quote(turn.summary, 1500), '');
    if (tf.length) {
      out.push('| | File | + | − |', '|---|---|---:|---:|');
      for (const f of tf) {
        const name = f.entry.oldPath ? `${f.entry.oldPath} → ${f.entry.path}` : f.entry.path;
        out.push(`| ${f.status} | \`${name}\` | ${f.stats.added} | ${f.stats.removed} |`);
      }
      out.push('');
    }
  }
  const tasks = view.tasks;
  if (tasks.length) {
    out.push('### Tasks', '');
    for (const t of tasks)
      out.push(`- [${t.status === 'completed' ? 'x' : ' '}] ${escapeMd(t.subject)}`);
    out.push('');
  }
  return out.join('\n');
}

/** The first sentence of the first non-heading line, without Markdown markers. */
function firstSentence(s: string, max: number): string {
  const line =
    s
      .split('\n')
      .filter((l) => !/^\s*#/.test(l))
      .map((l) =>
        l
          .replace(/^[\s>*+-]+/, '')
          .replace(/[*_`]/g, '')
          .trim(),
      )
      .find(Boolean) ?? '';
  const t = (line.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line).trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * A commit message for this chat's changes to `paths`: the chat title, then
 * one line per prompt that changed them (Claude's end-of-prompt summary, or
 * the prompt when there is none).
 */
export function draftCommitMessage(view: SessionView, paths: ReadonlySet<string>): string {
  const turns = new Set(view.files.filter((f) => paths.has(f.path)).flatMap((f) => f.turns));
  const lines = view.turns
    .filter((t) => turns.has(t.turn))
    .map((t) => firstSentence(t.summary || t.prompt || '', 100))
    .filter(Boolean);
  const subject = sessionTitle(view.meta, 72);
  const body = [...new Set(lines)].filter((l) => l !== subject);
  return body.length ? `${subject}\n\n${body.map((l) => `- ${l}`).join('\n')}` : subject;
}
