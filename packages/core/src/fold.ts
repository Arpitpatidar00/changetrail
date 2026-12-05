import { emptyState, type ChatEvent, type SessionState } from './schema.js';

export const SEEN_LIMIT = 512;

/** Pure reducer: applies one event to the recorder state. */
export function applyEvent(state: SessionState, ev: ChatEvent): void {
  state.seq = Math.max(state.seq, ev.seq);
  state.turn = Math.max(state.turn, ev.turn);
  if (ev.key) rememberKey(state, ev.key);
  switch (ev.type) {
    case 'turn_start':
      if (ev.promptId) state.promptTurns[ev.promptId] = ev.turn;
      state.turnStartedAt[String(ev.turn)] = ev.ts;
      break;
    case 'file_change':
      if (ev.oldPath) {
        if (!(ev.oldPath in state.baseline)) state.baseline[ev.oldPath] = ev.before;
        if (!(ev.path in state.baseline)) state.baseline[ev.path] = null;
        state.lastKnown[ev.oldPath] = null;
      } else if (!(ev.path in state.baseline)) {
        state.baseline[ev.path] = ev.before;
      }
      state.lastKnown[ev.path] = ev.after;
      if (ev.flags?.content) state.contentFlags[ev.path] = ev.flags.content;
      else delete state.contentFlags[ev.path];
      break;
    case 'drift':
      state.lastKnown[ev.path] = ev.after;
      break;
    default:
      break;
  }
}

export function rememberKey(state: SessionState, key: string): void {
  if (state.seen.includes(key)) return;
  state.seen.push(key);
  if (state.seen.length > SEEN_LIMIT) state.seen.splice(0, state.seen.length - SEEN_LIMIT);
}

/** Rebuilds the recorder cache from the append-only log. */
export function foldState(events: readonly ChatEvent[]): SessionState {
  const state = emptyState();
  for (const ev of events) applyEvent(state, ev);
  return state;
}
