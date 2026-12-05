import { diffLines, splitLines, type Hunk } from './diff.js';
import type { Blob } from './schema.js';
import type { FileEntry } from './view.js';

export type OriginKind =
  'baseline' | 'claude-edit' | 'claude-bash' | 'user' | 'other-chat' | 'unknown';

export interface Origin {
  kind: OriginKind;
  seq?: number;
  turn?: number;
  toolUseId?: string;
  tool?: string;
  command?: string;
  agentType?: string;
}

export interface Version {
  text: string;
  origin: Origin;
}

const BASELINE: Origin = { kind: 'baseline' };
const LIVE_EDIT: Origin = { kind: 'user' };

/** Carries each line's origin through successive versions (a tiny `git blame`). */
export function traceOrigins(versions: readonly Version[]): Origin[] {
  if (versions.length === 0) return [];
  let lines = splitLines(versions[0]!.text);
  let origins: Origin[] = lines.map(() => versions[0]!.origin);
  for (let v = 1; v < versions.length; v++) {
    const next = splitLines(versions[v]!.text);
    const hunks = diffLines(lines, next);
    const out: Origin[] = [];
    let oldIdx = 0;
    let newIdx = 0;
    for (const h of hunks) {
      while (newIdx < h.newStart) {
        out.push(origins[oldIdx++] ?? BASELINE);
        newIdx++;
      }
      for (let k = 0; k < h.newLines; k++) out.push(versions[v]!.origin);
      newIdx += h.newLines;
      oldIdx = h.oldStart + h.oldLines;
    }
    while (newIdx < next.length) {
      out.push(origins[oldIdx++] ?? BASELINE);
      newIdx++;
    }
    lines = next;
    origins = out;
  }
  return origins;
}

/**
 * The ordered contents a file went through in this chat: baseline, every
 * recorded change or drift, then the live text. Gaps between recorded
 * versions (edits nobody reported) are attributed to `unknown`.
 */
export function versionChain(
  entry: FileEntry,
  readBlob: (sha: string) => string,
  liveText: string,
  base: { blob: Blob; text?: string } = { blob: entry.baseline },
): Version[] {
  const text = (b: Blob) => (b ? readBlob(b) : '');
  const versions: Version[] = [{ text: base.text ?? text(base.blob), origin: BASELINE }];
  let current: Blob = entry.baseline;
  const events = [...entry.changes, ...entry.drifts].toSorted((a, b) => a.seq - b.seq);
  for (const ev of events) {
    if (ev.before !== current && ev.before !== undefined) {
      versions.push({
        text: text(ev.before),
        origin: { kind: 'unknown', seq: ev.seq, turn: ev.turn },
      });
    }
    if (ev.type === 'file_change') {
      versions.push({
        text: text(ev.after),
        origin: {
          kind: ev.author,
          seq: ev.seq,
          turn: ev.turn,
          toolUseId: ev.toolUseId,
          tool: ev.tool,
          command: ev.command,
          agentType: ev.agent?.type,
        },
      });
    } else {
      versions.push({
        text: text(ev.after),
        origin: {
          kind: ev.author === 'other-chat' ? 'other-chat' : 'user',
          seq: ev.seq,
          turn: ev.turn,
        },
      });
    }
    current = ev.after;
  }
  versions.push({ text: liveText, origin: LIVE_EDIT });
  return versions;
}

/** Distinct origins of a hunk's added lines (or of the line it replaced, for pure deletions). */
export function hunkOrigins(hunk: Hunk, lineOrigins: readonly Origin[]): Origin[] {
  const found: Origin[] = [];
  const add = (o: Origin | undefined) => {
    if (!o) return;
    if (!found.some((f) => f.kind === o.kind && f.toolUseId === o.toolUseId && f.seq === o.seq))
      found.push(o);
  };
  if (hunk.newLines === 0) {
    // Deletion: we cannot see who removed lines from the live text alone; take the neighbour.
    add(lineOrigins[hunk.newStart] ?? lineOrigins[hunk.newStart - 1]);
  } else {
    for (let i = hunk.newStart; i < hunk.newStart + hunk.newLines; i++) add(lineOrigins[i]);
  }
  return found;
}

export function isClaudeOrigin(o: Origin): boolean {
  return o.kind === 'claude-edit' || o.kind === 'claude-bash';
}

export function originLabel(o: Origin): string {
  switch (o.kind) {
    case 'claude-edit':
      return o.agentType
        ? `Claude·${o.tool ?? 'Edit'} (${o.agentType})`
        : `Claude·${o.tool ?? 'Edit'}`;
    case 'claude-bash':
      return `Claude·Bash${o.command ? ` (${o.command.slice(0, 40)})` : ''}`;
    case 'user':
      return 'You';
    case 'other-chat':
      return 'Another chat';
    case 'unknown':
      return 'Unrecorded';
    default:
      return 'Original';
  }
}
