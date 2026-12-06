import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** `~/.changetrail/v1`, or `$CHANGETRAIL_HOME/v1`. */
export function storeHome(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CHANGETRAIL_HOME?.trim() || path.join(homedir(), '.changetrail');
  return path.join(base, 'v1');
}

/** Name before the rename to ChangeTrail; its store, hooks and plugin are adopted. */
export const LEGACY_NAME = 'chatdiff';

/** `~/.chatdiff`, where versions before 0.3.0 kept their store and recorder. */
export function legacyHome(): string {
  return path.join(homedir(), `.${LEGACY_NAME}`);
}

/**
 * Moves recordings from `~/.chatdiff/v1` to the ChangeTrail store once.
 * Only the store moves: a recorder installed in `~/.chatdiff` keeps running
 * until the extension points the hooks at the new one. Never throws.
 */
export function migrateLegacyStore(env: NodeJS.ProcessEnv = process.env): void {
  if (env.CHANGETRAIL_HOME?.trim()) return;
  const next = storeHome(env);
  const old = path.join(legacyHome(), 'v1');
  try {
    if (existsSync(next) || !existsSync(old)) return;
    mkdirSync(path.dirname(next), { recursive: true, mode: 0o700 });
    renameSync(old, next);
  } catch {
    // Another process moved it first, or it is not ours to move: keep both.
  }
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
