import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { ContentFlag } from './schema.js';

export const DEFAULT_SECRET_GLOBS = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  '.npmrc',
  '.netrc',
];

export const DEFAULT_MAX_FILE_MB = 5;

const globCache = new Map<string, RegExp>();

/** Minimal glob: `*`, `**`, `?`. Patterns without `/` match the basename. */
export function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached) return cached;
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === '*') {
      if (glob.charAt(i + 1) === '*') {
        re += '.*';
        i++;
        if (glob.charAt(i + 1) === '/') i++;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${re}$`);
  globCache.set(glob, out);
  return out;
}

export function matchesGlob(filePath: string, glob: string): boolean {
  const target = glob.includes('/') ? filePath : (filePath.split('/').pop() ?? filePath);
  return globToRegExp(glob).test(target);
}

export function isSecretPath(
  filePath: string,
  globs: readonly string[] = DEFAULT_SECRET_GLOBS,
): boolean {
  return globs.some((g) => matchesGlob(filePath, g));
}

/** A NUL byte in the first 8 KB marks a file as binary (git's heuristic). */
export function looksBinary(data: Uint8Array): boolean {
  const n = Math.min(data.length, 8000);
  for (let i = 0; i < n; i++) if (data[i] === 0) return true;
  return false;
}

export interface ContentPolicy {
  secretGlobs: readonly string[];
  maxFileBytes: number;
}

export function defaultPolicy(): ContentPolicy {
  return { secretGlobs: DEFAULT_SECRET_GLOBS, maxFileBytes: DEFAULT_MAX_FILE_MB * 1024 * 1024 };
}

/** Decides whether a file's content may be stored. Missing files are fine. */
export function classifyFile(
  absPath: string,
  storePath: string,
  policy: ContentPolicy,
): ContentFlag | undefined {
  if (isSecretPath(storePath, policy.secretGlobs)) return 'secret';
  let size: number;
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return undefined;
    size = st.size;
  } catch {
    return undefined;
  }
  if (size > policy.maxFileBytes) return 'too-large';
  const head = Buffer.alloc(Math.min(size, 8000));
  let fd: number | undefined;
  try {
    fd = openSync(absPath, 'r');
    readSync(fd, head, 0, head.length, 0);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return looksBinary(head) ? 'binary' : undefined;
}

// ---------------------------------------------------------------------------
// Read-only Bash fast path
// ---------------------------------------------------------------------------

const READ_ONLY = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'rg',
  'grep',
  'pwd',
  'which',
  'echo',
  'cd',
  'true',
]);
const READ_ONLY_GIT = new Set(['status', 'log', 'diff', 'show']);

/**
 * True when the command provably writes nothing: every sub-command is on the
 * allowlist and there is no redirection, substitution, `tee` or in-place edit.
 * Anything we cannot parse is treated as a writer.
 */
export function isReadOnlyCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return true;
  // Redirection, substitution, backgrounding, here-docs, subshells.
  if (/[<>`]|\$\(|\(|\)|&(?!&)|\{/.test(cmd.replace(/&&/g, ''))) return false;
  if (/\bsed\s+(-\w*i|--in-place)/.test(cmd)) return false;
  const parts = cmd.split(/&&|\|\||;|\||\n/);
  return parts.every((part) => {
    const words = part.trim().split(/\s+/).filter(Boolean);
    const [bin, sub] = words;
    if (!bin) return true;
    if (bin.includes('=')) return false; // env assignment prefix: unknown command semantics
    if (bin === 'git') {
      if (!sub || !READ_ONLY_GIT.has(sub)) return false;
      return !words.some((w) => w.startsWith('--output') || w === '-o');
    }
    if (bin === 'rg' && words.some((w) => w === '--pre' || w.startsWith('--pre='))) return false;
    return READ_ONLY.has(bin);
  });
}

/** Formatter invocations, for the "Formatting" group. */
const FORMATTER =
  /\b(prettier\b.*(--write|-w)\b|oxlint\b.*--fix|eslint\b.*--fix|biome\s+(format|check|lint).*--(write|apply|fix)|cargo\s+fmt|rustfmt|gofmt\s+-w|black\b|ruff\s+(format|check\s+.*--fix)|npm\s+run\s+(format|lint:fix|fmt)|pnpm\s+(run\s+)?(format|lint:fix|fmt)|yarn\s+(format|lint:fix|fmt)|dprint\s+fmt|clang-format\s+-i|swiftformat|ktlint\s+-F)/;

export function isFormatterCommand(command: string | undefined): boolean {
  return !!command && FORMATTER.test(command);
}

const GENERATED = [
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum|uv\.lock)$/,
  /(^|\/)__snapshots__\//,
  /\.snap$/,
  /(^|\/)__screenshots__\//,
  /(^|\/)(dist|build|out|coverage|\.next|target)\//,
  /\.min\.(js|css)$/,
  /\.map$/,
  /(^|\/)CHANGELOG\.md$/,
];

export function isGeneratedPath(filePath: string): boolean {
  return GENERATED.some((re) => re.test(filePath));
}
