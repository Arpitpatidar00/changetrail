/**
 * Line diff over lines that keep their own terminators, so every operation
 * (apply, revert, rebuild) is byte-exact: `splitLines(t).join('') === t`.
 */

export interface Hunk {
  /** 0-based first line in the old text. */
  oldStart: number;
  oldLines: number;
  /** 0-based first line in the new text. */
  newStart: number;
  newLines: number;
  removed: string[];
  added: string[];
}

export interface DiffStats {
  added: number;
  removed: number;
}

const BOM = '﻿';

export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

export function hasBom(data: Uint8Array): boolean {
  return data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf;
}

/** Splits into lines, each keeping its `\n` / `\r\n` / `\r` terminator. */
export function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    } else if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) i++;
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

export function lineContent(line: string): string {
  return line.replace(/\r?\n$|\r$/, '');
}

export type Eol = '\n' | '\r\n';

/** Dominant line ending of a text (LF when there are none). */
export function detectEol(text: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (text.charCodeAt(i - 1) === 13) crlf++;
      else lf++;
    }
  }
  return crlf > lf ? '\r\n' : '\n';
}

/** Rewrites every terminated line to `eol`; an unterminated last line stays so. */
export function withEol(lines: readonly string[], eol: Eol): string[] {
  return lines.map((l) => (/(\r\n|\n|\r)$/.test(l) ? lineContent(l) + eol : l));
}

const MAX_EDIT_DISTANCE = 2000;

/**
 * Myers O(ND) diff. Inputs past MAX_EDIT_DISTANCE edits fall back to one
 * replace hunk over the differing middle, which keeps worst cases bounded.
 */
export function diffLines(a: readonly string[], b: readonly string[]): Hunk[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  if (A.length === 0 && B.length === 0) return [];
  const ops = myers(A, B);
  if (!ops) {
    return [
      {
        oldStart: pre,
        oldLines: A.length,
        newStart: pre,
        newLines: B.length,
        removed: A,
        added: B,
      },
    ];
  }
  return opsToHunks(ops, A, B, pre);
}

type Op = 0 | 1 | 2; // 0 equal, 1 delete (from A), 2 insert (from B)

function myers(A: readonly string[], B: readonly string[]): Op[] | undefined {
  const n = A.length;
  const m = B.length;
  // Intern lines to ints so comparisons are cheap.
  const ids = new Map<string, number>();
  const intern = (s: string): number => {
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    return id;
  };
  const a = Int32Array.from(A, intern);
  const b = Int32Array.from(B, intern);
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] holds v[-d-1 .. d+1] as it was before round d: O(D²) memory, not O(D·max).
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= max && !found; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0;
      } else {
        x = (v[offset + k - 1] ?? 0) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return undefined;
  // Backtrack.
  const ops: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d > 0; d--) {
    const vd = trace[d] as Int32Array;
    const at = (kk: number): number => vd[kk + d + 1] ?? 0;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push(0);
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push(2);
      y--;
    } else {
      ops.push(1);
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push(0);
    x--;
    y--;
  }
  ops.reverse();
  return ops;
}

function opsToHunks(ops: Op[], A: readonly string[], B: readonly string[], pre: number): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let cur: Hunk | undefined;
  for (const op of ops) {
    if (op === 0) {
      if (cur) {
        hunks.push(cur);
        cur = undefined;
      }
      i++;
      j++;
      continue;
    }
    cur ??= {
      oldStart: pre + i,
      oldLines: 0,
      newStart: pre + j,
      newLines: 0,
      removed: [],
      added: [],
    };
    if (op === 1) {
      cur.removed.push(A[i] as string);
      cur.oldLines++;
      i++;
    } else {
      cur.added.push(B[j] as string);
      cur.newLines++;
      j++;
    }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

export function diffTexts(oldText: string, newText: string): Hunk[] {
  return diffLines(splitLines(oldText), splitLines(newText));
}

export function stats(hunks: readonly Hunk[]): DiffStats {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    added += h.newLines;
    removed += h.oldLines;
  }
  return { added, removed };
}

/** Moves `base` one hunk toward the new text (Accept). */
export function applyHunk(baseLines: readonly string[], hunk: Hunk): string[] {
  return [
    ...baseLines.slice(0, hunk.oldStart),
    ...hunk.added,
    ...baseLines.slice(hunk.oldStart + hunk.oldLines),
  ];
}

/** Moves the new text one hunk back toward `base` (Reject). */
export function revertHunk(newLines: readonly string[], hunk: Hunk): string[] {
  return [
    ...newLines.slice(0, hunk.newStart),
    ...hunk.removed,
    ...newLines.slice(hunk.newStart + hunk.newLines),
  ];
}

/** Character offsets of a hunk's new-side lines within `newLines.join('')`. */
export function hunkNewRange(
  newLines: readonly string[],
  hunk: Hunk,
): { start: number; end: number } {
  let start = 0;
  for (let i = 0; i < hunk.newStart; i++) start += (newLines[i] as string).length;
  let end = start;
  for (let i = hunk.newStart; i < hunk.newStart + hunk.newLines; i++)
    end += (newLines[i] as string).length;
  return { start, end };
}

/** Whitespace-only hunk: same tokens once all whitespace is removed. */
const squash = (ls: readonly string[]): string => ls.join('').replace(/\s+/g, '');

export function isWhitespaceOnly(hunk: Hunk): boolean {
  return squash(hunk.removed) === squash(hunk.added);
}

/** Stable identity for a hunk, used by CodeLens stale guards. */
export function hunkId(h: Hunk): string {
  let x = 2166136261;
  const s = `${h.oldStart}:${h.newStart}:${h.removed.join('')}\u0000${h.added.join('')}`;
  for (let i = 0; i < s.length; i++) {
    x ^= s.charCodeAt(i);
    x = Math.imul(x, 16777619);
  }
  return (x >>> 0).toString(36);
}
