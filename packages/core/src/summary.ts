import { readFileSync } from 'node:fs';
import { diffTexts, stats, stripBom, type DiffStats, type Hunk } from './diff.js';
import type { ShadowGit } from './git.js';
import type { FileSummary } from './markdown.js';
import { absolutePath } from './paths.js';
import type { Blob } from './schema.js';
import { fileStatus, type FileEntry, type SessionView } from './view.js';

export interface LiveFile {
  /** `null` when the file does not exist on disk. */
  text: string | null;
  bytes: Buffer | null;
}

export function readLive(root: string, storePath: string): LiveFile {
  try {
    const bytes = readFileSync(absolutePath(storePath, root));
    return { bytes, text: bytes.toString('utf8') };
  } catch {
    return { bytes: null, text: null };
  }
}

/** Synchronous blob reader with a small cache (CLI, tests). */
export function blobReader(git: ShadowGit): (sha: Blob) => string | null {
  const cache = new Map<string, string>();
  return (sha) => {
    if (!sha) return null;
    let t = cache.get(sha);
    if (t === undefined) {
      t = git.catFile(sha).toString('utf8');
      cache.set(sha, t);
    }
    return t;
  };
}

export interface FileDiff extends FileSummary {
  hunks: Hunk[];
  baseText: string | null;
  liveText: string | null;
}

/** Chat diff for one file: baseline → live content on disk. */
export function diffFile(
  entry: FileEntry,
  root: string,
  read: (sha: Blob) => string | null,
): FileDiff {
  const live = readLive(root, entry.path);
  const baseText = read(entry.baseline);
  const hunks = diffTexts(stripBom(baseText ?? ''), stripBom(live.text ?? ''));
  const current: Blob = live.text === null ? null : 'live';
  return {
    entry,
    status: fileStatus(entry.baseline, current, entry.oldPath),
    stats: stats(hunks),
    hunks,
    baseText,
    liveText: live.text,
  };
}

/** Files whose net chat change is non-empty, with stats. */
export function summarizeSession(
  view: SessionView,
  root: string,
  read: (sha: Blob) => string | null,
): FileDiff[] {
  return view.files
    .map((f) => diffFile(f, root, read))
    .filter(
      (d) =>
        d.hunks.length > 0 || d.status === 'R' || (d.baseText === null) !== (d.liveText === null),
    );
}

export function totals(files: readonly { stats: DiffStats }[]): DiffStats {
  return files.reduce(
    (acc, f) => ({ added: acc.added + f.stats.added, removed: acc.removed + f.stats.removed }),
    { added: 0, removed: 0 },
  );
}
