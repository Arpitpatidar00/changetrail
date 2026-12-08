import { describe, expect, it } from 'vitest';
import { diffTexts } from './diff.js';
import {
  hunkOrigins,
  isClaudeOrigin,
  traceOrigins,
  traceProvenance,
  type Version,
} from './provenance.js';

const v = (text: string, kind: Version['origin']['kind'], seq?: number): Version => ({
  text,
  origin: { kind, seq },
});

describe('traceOrigins', () => {
  it('attributes each line to the version that introduced it', () => {
    const origins = traceOrigins([
      v('a\nb\nc\n', 'baseline'),
      v('a\nB\nc\n', 'claude-edit', 1),
      v('a\nB\nc\nd\n', 'claude-bash', 2),
      v('X\nB\nc\nd\n', 'user'),
    ]);
    expect(origins.map((o) => o.kind)).toEqual(['user', 'claude-edit', 'baseline', 'claude-bash']);
  });

  it('a later version overwriting a line takes ownership', () => {
    const origins = traceOrigins([
      v('a\n', 'baseline'),
      v('b\n', 'claude-edit', 1),
      v('c\n', 'claude-edit', 2),
    ]);
    expect(origins[0]!.seq).toBe(2);
  });

  it('feeds hunk chips: user-only hunks are not Claude', () => {
    const base = 'a\nb\nc\n';
    const versions = [
      v(base, 'baseline'),
      v('a\nB\nc\n', 'claude-edit', 1),
      v('a\nB\nC\n', 'user'),
    ];
    const origins = traceOrigins(versions);
    const hunks = diffTexts(base, 'a\nB\nC\n');
    expect(hunks).toHaveLength(1);
    const chips = hunkOrigins(hunks[0]!, origins);
    expect(chips.map((o) => o.kind).sort()).toEqual(['claude-edit', 'user']);
    expect(chips.some(isClaudeOrigin)).toBe(true);
  });
});

function deletionOrigins(versions: Version[], base: string, live: string) {
  const p = traceProvenance(versions);
  const hunks = diffTexts(base, live);
  expect(hunks).toHaveLength(1);
  expect(hunks[0]!.newLines).toBe(0);
  return hunkOrigins(hunks[0]!, p.lines, p.gaps);
}

describe('deletions', () => {
  it('a pure deletion by Claude is Claude’s, not the neighbour line’s', () => {
    const base = 'a\nb\nc\nd\ne\n';
    const live = 'a\nb\ne\n';
    const o = deletionOrigins(
      [v(base, 'baseline'), v(live, 'claude-edit', 3), v(live, 'user')],
      base,
      live,
    );
    expect(o.map((x) => x.kind)).toEqual(['claude-edit']);
  });

  it('a deletion you made is yours', () => {
    const base = 'a\nb\nc\n';
    const live = 'a\nc\n';
    const o = deletionOrigins(
      [v(base, 'baseline'), v('a\nb\nc\nd\n', 'claude-edit', 1), v(live, 'user')],
      base,
      live,
    );
    // Claude's added `d` is gone too, so the only change left is your deletion of `b`.
    expect(o.map((x) => x.kind)).toEqual(['user']);
  });

  it('a deletion keeps its owner through later edits elsewhere', () => {
    const base = 'a\nb\nc\nd\ne\nf\n';
    const live = 'A\nb\nc\nf\n';
    const p = traceProvenance([
      v(base, 'baseline'),
      v('a\nb\nc\nf\n', 'claude-bash', 2),
      v(live, 'user'),
    ]);
    const hunks = diffTexts(base, live);
    const deletion = hunks.find((h) => h.newLines === 0)!;
    expect(hunkOrigins(deletion, p.lines, p.gaps).map((x) => [x.kind, x.seq])).toEqual([
      ['claude-bash', 2],
    ]);
  });

  it('deletions at the end of the file are attributed', () => {
    const base = 'a\nb\nc\n';
    const live = 'a\n';
    const o = deletionOrigins(
      [v(base, 'baseline'), v(live, 'claude-edit', 1), v(live, 'user')],
      base,
      live,
    );
    expect(o.map((x) => x.kind)).toEqual(['claude-edit']);
  });

  it('without gap data it falls back to the neighbour line', () => {
    const base = 'a\nb\nc\n';
    const live = 'a\nc\n';
    const lines = traceOrigins([v(base, 'baseline'), v(live, 'claude-edit', 1)]);
    const [h] = diffTexts(base, live);
    expect(hunkOrigins(h!, lines).map((x) => x.kind)).toEqual(['baseline']);
  });
});
