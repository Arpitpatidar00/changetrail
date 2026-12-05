import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** `~/.chatdiff/v1`, or `$CHATDIFF_HOME/v1`. */
export function storeHome(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CHATDIFF_HOME?.trim() || path.join(homedir(), '.chatdiff');
  return path.join(base, 'v1');
}

/** realpath that tolerates missing paths (resolves the nearest existing ancestor). */
export function safeRealpath(p: string): string {
  const abs = path.resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(safeRealpath(parent), path.basename(abs));
  }
}

export function workspaceKey(root: string): string {
  return createHash('sha1').update(safeRealpath(root)).digest('hex').slice(0, 16);
}

export function workspaceDir(root: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(storeHome(env), workspaceKey(root));
}

/** Converts Windows separators to POSIX. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * Normalizes a tool path to the store's form: workspace-relative POSIX when inside
 * `root`, absolute POSIX otherwise.
 */
export function normalizeToolPath(filePath: string, root: string, cwd = root): string {
  const abs = safeRealpath(path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath));
  const rel = path.relative(root, abs);
  if (rel === '') return '.';
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return toPosix(rel);
  return toPosix(abs);
}

export function isOutsideWorkspace(storePath: string): boolean {
  return storePath.startsWith('/') || /^[A-Za-z]:\//.test(storePath);
}

/** Resolves a store path back to an absolute filesystem path. */
export function absolutePath(storePath: string, root: string): string {
  return isOutsideWorkspace(storePath) ? path.normalize(storePath) : path.join(root, storePath);
}

/** Session ids become directory names; keep them filesystem-safe. */
export function safeId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
  return cleaned || 'unknown';
}
