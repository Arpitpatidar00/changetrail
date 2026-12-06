import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ensureDir, writeFileAtomic } from './fsx.js';
import type { Blob } from './schema.js';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** Paths the shadow repo never snapshots: build output, deps, logs. */
export const DEFAULT_EXCLUDES = [
  '.git/',
  'node_modules/',
  'dist/',
  'build/',
  'out/',
  'coverage/',
  'target/',
  'src-tauri/target/',
  'playwright-report/',
  'test-results/',
  '.next/',
  '.turbo/',
  '.cache/',
  '.venv/',
  '__pycache__/',
  '*.log',
  '.DS_Store',
];

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly status: number | null,
    readonly stderr: string,
  ) {
    super(`git ${args[0] ?? ''} failed (${String(status)}): ${stderr.trim().slice(0, 500)}`);
    this.name = 'GitError';
  }
}

export interface RawChange {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T';
  path: string;
  oldPath?: string;
  before: Blob;
  after: Blob;
}

const ZERO_SHA = /^0+$/;

/** Environment with every inherited GIT_* variable removed. */
export function cleanGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith('GIT_')) env[k] = v;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  return env;
}

/** Reads a project repo (never writes): toplevel, branch, HEAD. */
export function projectGit(cwd: string, args: string[], gitBin = 'git'): string | undefined {
  const r = spawnSync(gitBin, args, { cwd, env: cleanGitEnv(), encoding: 'utf8', timeout: 5_000 });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

export function gitToplevel(cwd: string): string | undefined {
  return projectGit(cwd, ['rev-parse', '--show-toplevel']);
}

export interface ShadowGitOptions {
  gitDir: string;
  workTree: string;
  indexFile: string;
  gitBin?: string;
}

/**
 * A private repository whose work tree is the project. All state lives under
 * the store; the project's own `.git` is never read for writing.
 */
export class ShadowGit {
  readonly gitDir: string;
  readonly workTree: string;
  readonly indexFile: string;
  private readonly gitBin: string;
  private readonly env: NodeJS.ProcessEnv;

  constructor(opts: ShadowGitOptions) {
    this.gitDir = opts.gitDir;
    this.workTree = opts.workTree;
    this.indexFile = opts.indexFile;
    this.gitBin = opts.gitBin ?? 'git';
    this.env = {
      ...cleanGitEnv(),
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.workTree,
      GIT_INDEX_FILE: this.indexFile,
      GIT_LITERAL_PATHSPECS: '1',
      GIT_CONFIG_NOSYSTEM: '1',
    };
  }

  run(args: string[], input?: Buffer | string, timeoutMs = 60_000): Buffer {
    const r = spawnSync(this.gitBin, args, {
      cwd: this.workTree,
      env: this.env,
      input,
      maxBuffer: 512 * 1024 * 1024,
      timeout: timeoutMs,
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new GitError(args, r.status, r.stderr?.toString() ?? '');
    return r.stdout;
  }

  private text(args: string[], input?: Buffer | string): string {
    return this.run(args, input).toString('utf8').trim();
  }

  isInitialized(): boolean {
    return existsSync(path.join(this.gitDir, 'HEAD'));
  }

  /** Creates and configures the shadow repo. Safe to call repeatedly. */
  ensureInit(
    opts: { excludes?: string[]; secretGlobs?: string[]; fsmonitor?: boolean } = {},
  ): void {
    if (!this.isInitialized()) this.init(opts.fsmonitor ?? false);
    // Secret files are excluded from snapshots so their content is never stored.
    this.syncExcludes([...(opts.excludes ?? DEFAULT_EXCLUDES), ...(opts.secretGlobs ?? [])]);
  }

  /** Rewrites info/exclude only when the list changed (settings can change). */
  private syncExcludes(lines: string[]): void {
    const file = path.join(this.gitDir, 'info', 'exclude');
    const want = `${lines.join('\n')}\n`;
    try {
      if (readFileSync(file, 'utf8') === want) return;
    } catch {
      // Missing: write it.
    }
    writeFileAtomic(file, want);
  }

  private init(fsmonitor: boolean): void {
    ensureDir(this.gitDir);
    // `init` rejects GIT_WORK_TREE without GIT_DIR, so it runs with a clean env.
    const r = spawnSync(this.gitBin, ['init', '--quiet', '--bare', this.gitDir], {
      env: cleanGitEnv(),
    });
    if (r.status !== 0) throw new GitError(['init'], r.status, r.stderr?.toString() ?? '');
    const config: Array<[string, string]> = [
      ['core.bare', 'false'],
      ['core.autocrlf', 'false'],
      ['core.safecrlf', 'false'],
      ['core.untrackedCache', 'true'],
      ['core.quotepath', 'false'],
      ['core.precomposeunicode', 'true'],
      ['core.fsmonitor', fsmonitor ? 'true' : 'false'],
      ['core.hooksPath', '/dev/null'],
      ['gc.auto', '0'],
      ['advice.addIgnoredFile', 'false'],
      ['user.name', 'ChangeTrail'],
      ['user.email', 'changetrail@localhost'],
    ];
    for (const [k, v] of config) this.run(['config', k, v]);
    // Stops the project's .gitattributes / LFS filters from altering stored bytes.
    writeFileAtomic(
      path.join(this.gitDir, 'info', 'attributes'),
      '* -text -eol -filter -ident -working-tree-encoding -diff -merge\n',
    );
  }

  /** Stores a file's exact bytes; `null` when the path is absent or not a file. */
  hashFile(absPath: string): Blob {
    try {
      const st = lstatSync(absPath);
      if (!st.isFile() && !st.isSymbolicLink()) return null;
    } catch {
      return null;
    }
    try {
      return this.text(['hash-object', '-w', '--no-filters', '--', absPath]);
    } catch (err) {
      // Deleted between the stat and the hash: report as absent.
      if (existsSync(absPath)) throw err;
      return null;
    }
  }

  hashBytes(data: Buffer | string): string {
    return this.text(['hash-object', '-w', '--no-filters', '--stdin'], data);
  }

  catFile(sha: string): Buffer {
    return this.run(['cat-file', 'blob', sha]);
  }

  /** `add -A` + `write-tree`: one tree for the whole work tree. */
  snapshot(): string {
    this.run(['add', '-A', '--ignore-errors', '--', '.'], undefined, 120_000);
    return this.text(['write-tree']);
  }

  /** Records a single path in the shadow index (keeps snapshots warm). */
  updateIndex(relPath: string, blob: Blob): void {
    if (blob) this.run(['update-index', '--add', '--cacheinfo', `100644,${blob},${relPath}`]);
    else this.run(['update-index', '--force-remove', '--', relPath]);
  }

  /** Content-level differences between two trees; mode-only changes are dropped. */
  diffTrees(a: string, b: string): RawChange[] {
    if (a === b) return [];
    const out = this.run(['diff-tree', '-r', '-z', '-M', '--raw', '--no-commit-id', a, b]);
    return parseRawDiff(out.toString('utf8')).filter((c) => c.before !== c.after || c.oldPath);
  }

  /** Blob per path in `tree`; paths absent from the tree map to `null`. */
  lsTree(tree: string, paths: string[]): Map<string, Blob> {
    const result = new Map<string, Blob>(paths.map((p) => [p, null]));
    if (paths.length === 0) return result;
    for (let i = 0; i < paths.length; i += 500) {
      const chunk = paths.slice(i, i + 500);
      const out = this.run(['ls-tree', '-r', '-z', '--full-tree', tree, '--', ...chunk]);
      for (const rec of out.toString('utf8').split('\0')) {
        if (!rec) continue;
        const tab = rec.indexOf('\t');
        const [, type, sha] = rec.slice(0, tab).split(' ');
        if (type === 'blob' && sha) result.set(rec.slice(tab + 1), sha);
      }
    }
    return result;
  }

  /**
   * Blobs written with `hash-object -w` are unreachable, so gc would delete
   * them. Pins a set of blobs under `ref` via a synthetic tree + commit.
   */
  keepAlive(ref: string, blobs: Iterable<string>): void {
    const unique = [...new Set(blobs)].filter((b) => /^[0-9a-f]{40,64}$/.test(b));
    if (unique.length === 0) {
      this.dropRef(ref);
      return;
    }
    const listing = unique.map((sha) => `100644 blob ${sha}\t${sha}`).join('\n');
    const tree = this.text(['mktree', '--missing'], `${listing}\n`);
    const commit = this.text(['commit-tree', tree, '-m', 'changetrail keep-alive']);
    this.run(['update-ref', ref, commit]);
  }

  dropRef(ref: string): void {
    try {
      this.run(['update-ref', '-d', ref]);
    } catch {
      // Already gone.
    }
  }

  listRefs(prefix: string): string[] {
    return this.text(['for-each-ref', '--format=%(refname)', prefix]).split('\n').filter(Boolean);
  }

  /**
   * Repacks and drops objects that no session references. The grace period
   * protects blobs written moments ago (e.g. a review base mid-write).
   */
  gc(grace = '1.hour.ago'): void {
    this.run(['gc', '--quiet', `--prune=${grace}`], undefined, 600_000);
  }
}

/** Parses `git diff-tree -r -z --raw` output. */
export function parseRawDiff(out: string): RawChange[] {
  const parts = out.split('\0');
  const changes: RawChange[] = [];
  let i = 0;
  while (i < parts.length) {
    const head = parts[i++];
    if (!head || !head.startsWith(':')) continue;
    const [, , oldSha = '', newSha = '', statusField = ''] = head.slice(1).split(' ');
    const status = statusField.charAt(0) as RawChange['status'];
    const before = ZERO_SHA.test(oldSha) ? null : oldSha;
    const after = ZERO_SHA.test(newSha) ? null : newSha;
    if (status === 'R' || status === 'C') {
      const oldPath = parts[i++] ?? '';
      const newPath = parts[i++] ?? '';
      changes.push({ status, path: newPath, oldPath, before, after });
    } else {
      changes.push({ status, path: parts[i++] ?? '', before, after });
    }
  }
  return changes;
}
