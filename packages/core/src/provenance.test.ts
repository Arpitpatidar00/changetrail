import { describe, expect, it } from 'vitest';
import { diffTexts } from './diff.js';
import { hunkOrigins, isClaudeOrigin, traceOrigins, type Version } from './provenance.js';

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
