import { diffLines, lineContent, splitLines } from './diff.js';

const CONTEXT = 3;

/** Git's quoting: the whole `a/<path>` token is C-quoted only for `"`, `\\` or control chars. */
function q(prefixed: string): string {
  return /["\\\x00-\x1f]/.test(prefixed) ? JSON.stringify(prefixed) : prefixed;
}

function emit(prefix: string, line: string, out: string[]): void {
  out.push(prefix + lineContent(line));
  if (!/(\r\n|\n|\r)$/.test(line)) out.push('\\ No newline at end of file');
  else if (line.endsWith('\r\n')) out[out.length - 1] += '\r';
}

/**
 * A git-style unified diff from `oldText` to `newText` (`null` = absent),
 * suitable for `git apply`. Returns '' when nothing changed.
 */
export function unifiedPatch(
  newPath: string,
  oldText: string | null,
  newText: string | null,
  oldPath: string = newPath,
): string {
  const a = splitLines(oldText ?? '');
  const b = splitLines(newText ?? '');
  const hunks = diffLines(a, b);
  const renamed = oldPath !== newPath;
  if (hunks.length === 0 && !renamed && (oldText === null) === (newText === null)) return '';

  const out: string[] = [`diff --git ${q(`a/${oldPath}`)} ${q(`b/${newPath}`)}`];
  if (oldText === null) out.push('new file mode 100644');
  if (newText === null) out.push('deleted file mode 100644');
  if (renamed) out.push(`rename from ${q(oldPath)}`, `rename to ${q(newPath)}`);
  if (hunks.length === 0) return `${out.join('\n')}\n`;
  out.push(oldText === null ? '--- /dev/null' : `--- ${q(`a/${oldPath}`)}`);
  out.push(newText === null ? '+++ /dev/null' : `+++ ${q(`b/${newPath}`)}`);

  // Merge hunks whose context windows overlap.
  let i = 0;
  while (i < hunks.length) {
    let j = i;
    while (
      j + 1 < hunks.length &&
      hunks[j + 1]!.oldStart - (hunks[j]!.oldStart + hunks[j]!.oldLines) <= CONTEXT * 2
    ) {
      j++;
    }
    const first = hunks[i]!;
    const last = hunks[j]!;
    const oStart = Math.max(0, first.oldStart - CONTEXT);
    const oEnd = Math.min(a.length, last.oldStart + last.oldLines + CONTEXT);
    const nStart = first.newStart - (first.oldStart - oStart);
    const nEnd = last.newStart + last.newLines + (oEnd - (last.oldStart + last.oldLines));
    const body: string[] = [];
    let cursor = oStart;
    for (let k = i; k <= j; k++) {
      const h = hunks[k]!;
      for (; cursor < h.oldStart; cursor++) emit(' ', a[cursor]!, body);
      for (const l of h.removed) emit('-', l, body);
      for (const l of h.added) emit('+', l, body);
      cursor = h.oldStart + h.oldLines;
    }
    for (; cursor < oEnd; cursor++) emit(' ', a[cursor]!, body);
    const oLen = oEnd - oStart;
    const nLen = nEnd - nStart;
    out.push(
      `@@ -${oLen === 0 ? oStart : oStart + 1},${oLen} +${nLen === 0 ? nStart : nStart + 1},${nLen} @@`,
    );
    out.push(...body);
    i = j + 1;
  }
  return `${out.join('\n')}\n`;
}
