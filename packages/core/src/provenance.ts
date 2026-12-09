import { diffLines, splitLines, type Hunk } from './diff.js';
import type { Blob } from './schema.js';
import type { FileEntry } from './view.js';

export type OriginKind =
  'baseline' | 'claude-edit' | 'claude-bash' | 'external' | 'user' | 'other-chat' | 'unknown';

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

/** Where each line of the last version came from, and who deleted lines where. */
export interface Provenance {
  /** Origin of each line of the last version. */
  lines: Origin[];
  /**
   * `gaps[i]`: the versions that removed lines just before line `i` of the last
   * version (`i === lines.length` is the end of the file). Pure deletions leave
   * no line behind, so this is the only record of who made them.
   */
  gaps: Origin[][];
}

function sameOrigin(a: Origin, b: Origin): boolean {
  return a.kind === b.kind && a.toolUseId === b.toolUseId && a.seq === b.seq;
}

function addOrigin(list: Origin[], o: Origin): void {
  if (!list.some((x) => sameOrigin(x, o))) list.push(o);
}

/**
 * Carries each line's origin through successive versions (a tiny `git blame`),
 * and each deletion's origin to the gap where the removed lines used to be.
 */
export function traceProvenance(versions: readonly Version[]): Provenance {
  if (versions.length === 0) return { lines: [], gaps: [[]] };
  let lines = splitLines(versions[0]!.text);
  let origins: Origin[] = lines.map(() => versions[0]!.origin);
  let gaps: Origin[][] = Array.from({ length: lines.length + 1 }, () => []);
  for (let v = 1; v < versions.length; v++) {
    const origin = versions[v]!.origin;
    const next = splitLines(versions[v]!.text);
    const hunks = diffLines(lines, next);
    const out: Origin[] = [];
    const outGaps: Origin[][] = Array.from({ length: next.length + 1 }, () => []);
    let oldIdx = 0;
    let newIdx = 0;
    // An unchanged line keeps its origin, and the gap before it keeps its deletions.
    const keep = () => {
      for (const o of gaps[oldIdx] ?? []) addOrigin(outGaps[newIdx]!, o);
      out.push(origins[oldIdx] ?? BASELINE);
      oldIdx++;
      newIdx++;
    };
    for (const h of hunks) {
      while (newIdx < h.newStart) keep();
      if (h.oldLines > 0) {
        // Earlier deletions inside the removed block, and this one, land where it was.
        for (let k = h.oldStart; k < h.oldStart + h.oldLines; k++)
          for (const o of gaps[k] ?? []) addOrigin(outGaps[h.newStart]!, o);
        addOrigin(outGaps[h.newStart]!, origin);
      }
      for (let k = 0; k < h.newLines; k++) out.push(origin);
      newIdx = h.newStart + h.newLines;
      oldIdx = h.oldStart + h.oldLines;
    }
    while (newIdx < next.length) keep();
    for (const o of gaps[lines.length] ?? []) addOrigin(outGaps[next.length]!, o);
    lines = next;
    origins = out;
    gaps = outGaps;
  }
  return { lines: origins, gaps };
}

/** Line origins only (see `traceProvenance`). */
export function traceOrigins(versions: readonly Version[]): Origin[] {
  return traceProvenance(versions).lines;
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

/**
 * Distinct origins of a hunk's added lines. For a pure deletion, the versions
 * that deleted lines at that spot (`gaps` from `traceProvenance`); without
 * them, the neighbouring line's origin as a stand-in.
 */
export function hunkOrigins(
  hunk: Hunk,
  lineOrigins: readonly Origin[],
  gaps?: readonly (readonly Origin[])[],
): Origin[] {
  const found: Origin[] = [];
  const add = (o: Origin | undefined) => {
    if (o) addOrigin(found, o);
  };
  if (hunk.newLines === 0) {
    const deleted = gaps?.[hunk.newStart];
    if (deleted?.length) for (const o of deleted) add(o);
    else add(lineOrigins[hunk.newStart] ?? lineOrigins[hunk.newStart - 1]);
  } else {
    for (let i = hunk.newStart; i < hunk.newStart + hunk.newLines; i++) add(lineOrigins[i]);
  }
  return found;
}

export function isClaudeOrigin(o: Origin): boolean {
  return o.kind === 'claude-edit' || o.kind === 'claude-bash';
}

/**
 * Whether a line came from a prompt and so needs review: Claude's edits, and
 * other changes made while the prompt ran (MCP tools, background processes).
 */
export function isPromptOrigin(o: Origin): boolean {
  return isClaudeOrigin(o) || o.kind === 'external';
}

export function originLabel(o: Origin): string {
  switch (o.kind) {
    case 'claude-edit':
      return o.agentType
        ? `Claude·${o.tool ?? 'Edit'} (${o.agentType})`
        : `Claude·${o.tool ?? 'Edit'}`;
    case 'claude-bash':
      return `Claude·Bash${o.command ? ` (${o.command.slice(0, 40)})` : ''}`;
    case 'external':
      return 'Other (MCP tool, process, or you)';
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
