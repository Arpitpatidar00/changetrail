import { spawnSync } from 'node:child_process';
import { cleanGitEnv } from './git.js';
import { unifiedPatch } from './patch.js';

export interface StageItem {
  path: string;
  oldPath?: string;
  /** Content before the chat (`null` = absent). */
  baseText: string | null;
  /** Content to stage (`null` = delete). */
  targetText: string | null;
  /** Content-skipped files can only be staged whole from disk. */
  wholeOnly?: boolean;
}

export interface StageResult {
  /** Staged as a patch: only the chat's hunks entered the index. */
  patched: string[];
  /** Staged whole-file because the index did not match the chat's baseline. */
  whole: string[];
  failed: Array<{ path: string; error: string }>;
}

function git(
  root: string,
  args: string[],
  input?: string,
): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, {
    cwd: root,
    env: cleanGitEnv(),
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
}

/**
 * Stages only this chat's changes in the project's real index (explicit user
 * action). Each file's patch is baseline → target, so your own unrelated
 * edits stay unstaged. When the index has moved on, falls back to whole-file
 * staging of the target content.
 */
export function stageChatChanges(root: string, items: readonly StageItem[]): StageResult {
  const result: StageResult = { patched: [], whole: [], failed: [] };
  for (const item of items) {
    if (!item.wholeOnly) {
      const patch = unifiedPatch(
        item.path,
        item.baseText,
        item.targetText,
        item.oldPath ?? item.path,
      );
      if (!patch) continue;
      const r = git(root, ['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], patch);
      // --3way leaves conflict stages in the index on failure; check it applied cleanly.
      if (r.ok && !hasUnmerged(root, item.path)) {
        result.patched.push(item.path);
        continue;
      }
      if (hasUnmerged(root, item.path)) git(root, ['rm', '--cached', '-q', '--', item.path]);
    }
    const err = stageWhole(root, item);
    if (err) result.failed.push({ path: item.path, error: err });
    else result.whole.push(item.path);
  }
  return result;
}

function hasUnmerged(root: string, path: string): boolean {
  return git(root, ['ls-files', '-u', '--', path]).out.trim().length > 0;
}

/** Puts `targetText` (or the file on disk) into the index for this path. */
function stageWhole(root: string, item: StageItem): string | undefined {
  if (item.oldPath && item.oldPath !== item.path)
    git(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', item.oldPath]);
  if (item.wholeOnly) {
    const r = git(root, ['add', '-A', '--', item.path]);
    return r.ok ? undefined : r.err;
  }
  if (item.targetText === null) {
    const r = git(root, ['rm', '--cached', '-q', '--ignore-unmatch', '--', item.path]);
    return r.ok ? undefined : r.err;
  }
  const h = git(root, ['hash-object', '-w', '--stdin'], item.targetText);
  if (!h.ok) return h.err;
  const mode = git(root, ['ls-files', '-s', '--', item.path]).out.split(' ')[0] || '100644';
  const r = git(root, [
    'update-index',
    '--add',
    '--cacheinfo',
    `${mode},${h.out.trim()},${item.path}`,
  ]);
  return r.ok ? undefined : r.err;
}

/** Paths currently staged in the project's index. */
export function stagedPaths(root: string): string[] {
  return git(root, ['diff', '--cached', '--name-only', '-z']).out.split('\0').filter(Boolean);
}

export function commit(root: string, message: string): { ok: boolean; error?: string } {
  const r = git(root, ['commit', '-q', '-m', message]);
  return r.ok ? { ok: true } : { ok: false, error: r.err };
}
