import { describe, expect, it } from 'vitest';
import { STORE_VERSION, type ChatEvent, type SessionMeta } from './schema.js';
import { draftCommitMessage } from './markdown.js';
import { buildView } from './view.js';

const meta: SessionMeta = {
  v: STORE_VERSION,
  sessionId: 's1',
  root: '/p',
  source: 'startup',
  startedAt: '2026-12-09T10:00:00.000Z',
  lastEventAt: '2026-12-09T10:10:00.000Z',
};

let seq = 0;
const at = (min: number) => new Date(Date.UTC(2026, 11, 9, 10, min)).toISOString();
const base = (turn: number, min: number) => ({ v: STORE_VERSION, seq: ++seq, ts: at(min), turn });
const start = (turn: number, min: number): ChatEvent => ({
  ...base(turn, min),
  type: 'turn_start',
  prompt: `prompt ${turn}`,
});
const end = (turn: number, min: number): ChatEvent => ({
  ...base(turn, min),
  type: 'turn_end',
  summary: `done ${turn}`,
  durationMs: 60_000,
});
const change = (turn: number, min: number, path = 'a.txt'): ChatEvent => ({
  ...base(turn, min),
  type: 'file_change',
  toolUseId: `t${seq + 1}`,
  tool: 'Edit',
  author: 'claude-edit',
  path,
  before: 'b0',
  after: `b${seq + 1}`,
});

describe('buildView turns', () => {
  it('a reported turn keeps its own end and duration', () => {
    const v = buildView(meta, [start(1, 0), change(1, 1), end(1, 2)]);
    expect(v.turns[0]).toMatchObject({ endedAt: at(2), durationMs: 60_000, summary: 'done 1' });
    expect(v.turns[0]!.interrupted).toBeUndefined();
  });

  it('an interrupted turn (no Stop) is closed by the next prompt at its last activity', () => {
    const v = buildView(meta, [start(1, 0), change(1, 3), start(2, 7), change(2, 8), end(2, 9)]);
    expect(v.turns[0]).toMatchObject({ interrupted: true, endedAt: at(3), durationMs: 3 * 60_000 });
    expect(v.turns[0]!.summary).toBeUndefined();
    expect(v.turns[1]!.interrupted).toBeUndefined();
  });

  it('an interrupted turn with no activity ends when it started', () => {
    const v = buildView(meta, [start(1, 0), start(2, 5)]);
    expect(v.turns[0]).toMatchObject({ interrupted: true, endedAt: at(0), durationMs: 0 });
  });

  it('the session ending closes the last open turn', () => {
    const v = buildView(meta, [
      start(1, 0),
      change(1, 2),
      { ...base(1, 4), type: 'session_end', reason: 'other' },
    ]);
    expect(v.ended).toBe(true);
    expect(v.turns[0]).toMatchObject({ interrupted: true, endedAt: at(2) });
  });

  it('the newest turn stays open while it runs', () => {
    const v = buildView(meta, [start(1, 0), end(1, 1), start(2, 2), change(2, 3)]);
    expect(v.turns[1]!.endedAt).toBeUndefined();
    expect(v.turns[1]!.interrupted).toBeUndefined();
  });
});

const summary = (turn: number, min: number, text: string): ChatEvent => ({
  ...base(turn, min),
  type: 'turn_end',
  summary: text,
});

describe('draftCommitMessage', () => {
  it('lists the prompts that changed the committed files, by their summaries', () => {
    const view = buildView({ ...meta, title: 'Use integer cents in the cart' }, [
      start(1, 0),
      change(1, 1, 'cart.ts'),
      summary(1, 2, '## Done\n**Prices are now integer cents.** Also added a test.'),
      start(2, 3),
      change(2, 4, 'notes.md'),
      summary(2, 5, 'Wrote notes.'),
      start(3, 6),
      change(3, 7, 'cart.ts'),
      end(3, 8),
    ]);
    expect(draftCommitMessage(view, new Set(['cart.ts']))).toBe(
      'Use integer cents in the cart\n\n- Prices are now integer cents.\n- done 3',
    );
  });

  it('is just the title when the prompts have nothing more to say', () => {
    const view = buildView({ ...meta, title: 'prompt 1' }, [start(1, 0), change(1, 1)]);
    expect(draftCommitMessage(view, new Set(['a.txt']))).toBe('prompt 1');
  });

  it('takes the first sentence and keeps lines short', () => {
    const long = `${'word '.repeat(40)}end. Second sentence.`;
    const view = buildView(meta, [start(1, 0), change(1, 1), summary(1, 2, long)]);
    const [, , line] = draftCommitMessage(view, new Set(['a.txt'])).split('\n');
    expect(line!.length).toBeLessThanOrEqual(102);
    expect(line!.endsWith('…')).toBe(true);
  });
});
