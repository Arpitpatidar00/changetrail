import path from 'node:path';
import type { Hunk } from './diff.js';

/**
 * "Needs attention": changes a person should look at before trusting the
 * rest. Pure and line-based: it reads only the diff, never runs anything.
 */
export type AttentionKind = 'test' | 'silenced' | 'leftover' | 'sensitive' | 'deletion';

export interface Attention {
  kind: AttentionKind;
  /** Short, plain label for chips: "removes 2 assertions". */
  label: string;
}

const TEST_PATH =
  /(^|\/)(__tests__|tests?|spec|specs)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|kt|cs|swift)$/;
const ASSERTION = /\b(expect|assert\w*|should)\s*[.(]|\bassert\b|\bXCTAssert\w*\(/;
const SKIP =
  /\b(it|test|describe|context)\.(skip|todo)\s*\(|\bx(it|describe|test)\s*\(|@pytest\.mark\.(skip|xfail)|\bpytest\.skip\(|\bt\.Skip(Now|f)?\(|@(Disabled|Ignore)\b|#\[ignore\]|\bskip\s*:\s*true\b/;

const SILENCERS: [RegExp, string][] = [
  [/\b(eslint|oxlint|biome)-(disable|ignore)/, 'eslint-disable'],
  [/@ts-(ignore|nocheck|expect-error)\b/, '@ts-ignore'],
  [/\bas any\b/, 'as any'],
  [/#\s*type:\s*ignore/, 'type: ignore'],
  [/#\s*(noqa|pylint:\s*disable)/, 'noqa'],
  [/\/\/\s*nolint\b/, 'nolint'],
  [/@SuppressWarnings\b/, '@SuppressWarnings'],
  [/#!?\[allow\(/, '#[allow]'],
];

const LEFTOVERS: [RegExp, string][] = [
  [/\b(TODO|FIXME|XXX|HACK)\b/, 'TODO'],
  [/not (yet )?implemented|\b(unimplemented|todo)!\(/i, 'not implemented'],
  [/\bconsole\.(log|debug)\(/, 'console.log'],
  [/^\s*debugger;?\s*$|\bbreakpoint\(\)|\bpdb\.set_trace\(/, 'debugger'],
];

const DOC_FILE = /\.(md|mdx|markdown|rst|txt|adoc)$/i;
const DEPENDENCY_FILES =
  /(^|\/)(requirements[^/]*\.txt|pyproject\.toml|Pipfile|go\.mod|Cargo\.toml|Gemfile|composer\.json|build\.gradle(\.kts)?|pom\.xml|[^/]+\.csproj)$/;
const LOCKFILES =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|Pipfile\.lock)$/;
const CI_FILES =
  /(^|\/)(\.github\/workflows\/|\.gitlab-ci\.yml$|\.circleci\/|Jenkinsfile$|azure-pipelines\.ya?ml$|\.buildkite\/)/;
const DOCKER_FILES = /(^|\/)(Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|compose\.ya?ml)$/;
const MIGRATIONS = /(^|\/)(migrations?|migrate|db\/migrate|alembic\/versions)\//;
/** A dependency line in package.json: `"name": "^1.2.3",`. */
const PKG_DEP =
  /^\s*"(@[\w.-]+\/)?[\w.-]+"\s*:\s*"(\^|~|>=?|<=?|=)?(\d|\*|latest|workspace:|npm:|file:|link:|git)/;

/** Large deletions: at least this many lines removed, and few added back. */
const BIG_DELETION = 40;

export function isTestPath(p: string): boolean {
  return TEST_PATH.test(p.replaceAll('\\', '/'));
}

function count(lines: readonly string[], re: RegExp): number {
  return lines.filter((l) => re.test(l)).length;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Flags for one change (hunk) in a file. */
export function hunkAttention(filePath: string, hunk: Hunk): Attention[] {
  const p = filePath.replaceAll('\\', '/');
  const out: Attention[] = [];
  const add = (kind: AttentionKind, label: string) => {
    if (!out.some((a) => a.label === label)) out.push({ kind, label });
  };
  const doc = DOC_FILE.test(p);

  if (isTestPath(p)) {
    const removedAsserts = count(hunk.removed, ASSERTION) - count(hunk.added, ASSERTION);
    if (count(hunk.added, SKIP) > count(hunk.removed, SKIP)) add('test', 'skips a test');
    if (removedAsserts > 0) add('test', `removes ${plural(removedAsserts, 'assertion')}`);
    else if (hunk.removed.length > 0 && out.length === 0) add('test', 'edits a test');
  }
  if (!doc) {
    for (const [re, label] of SILENCERS)
      if (count(hunk.added, re) > count(hunk.removed, re)) add('silenced', `adds ${label}`);
    for (const [re, label] of LEFTOVERS)
      if (count(hunk.added, re) > count(hunk.removed, re)) add('leftover', `leaves ${label}`);
  }
  if (path.posix.basename(p) === 'package.json') {
    if (hunk.added.some((l) => PKG_DEP.test(l)) || hunk.removed.some((l) => PKG_DEP.test(l)))
      add('sensitive', 'changes dependencies');
  }
  if (hunk.removed.length >= BIG_DELETION && hunk.added.length * 4 <= hunk.removed.length)
    add('deletion', `deletes ${hunk.removed.length} lines`);
  return out;
}

/** Flags that depend on which file changed, not on how. */
export function fileAttention(filePath: string, deleted = false): Attention[] {
  const p = filePath.replaceAll('\\', '/');
  const out: Attention[] = [];
  if (LOCKFILES.test(p)) out.push({ kind: 'sensitive', label: 'changes a lockfile' });
  else if (DEPENDENCY_FILES.test(p)) out.push({ kind: 'sensitive', label: 'changes dependencies' });
  if (CI_FILES.test(p)) out.push({ kind: 'sensitive', label: 'changes CI' });
  if (DOCKER_FILES.test(p)) out.push({ kind: 'sensitive', label: 'changes Docker setup' });
  if (MIGRATIONS.test(p)) out.push({ kind: 'sensitive', label: 'changes a database migration' });
  if (deleted && isTestPath(p)) out.push({ kind: 'test', label: 'deletes a test file' });
  return out;
}

/**
 * A file's flags from its changes: one per label, in first-seen order, and
 * no generic "edits a test" when a more specific test flag says more.
 */
export function mergeAttention(list: readonly Attention[]): Attention[] {
  const seen = new Set<string>();
  const unique = list.filter((a) => !seen.has(a.label) && !!seen.add(a.label));
  const specificTest = unique.some((a) => a.kind === 'test' && a.label !== 'edits a test');
  return specificTest ? unique.filter((a) => a.label !== 'edits a test') : unique;
}
