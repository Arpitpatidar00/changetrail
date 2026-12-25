# ChatDiff — Per-chat change review for Claude Code
VS Code / Antigravity / Cursor extension + Claude Code plugin  ·  Plan v1 (Dec 2026)
Targets: Claude Code ≥ 2.1.29x · VS Code ≥ 1.94 (or Antigravity's engine) · Node ≥ 20 · Git ≥ 2.37
("ChatDiff" is a working title.)

---

## 1. Problem
In Auto / Accept-edits mode, Claude Code edits many files quickly. Git shows every
uncommitted change in the repo (10K+ in Stackroost), so I can't easily see:
- which files **this chat** changed,
- what changed inside each file (added / removed / rewritten),
- the order and the reason (the flow),
- and keep or undo parts of it.

Antigravity solves this per conversation: a "files changed" list with +/− counts,
inline red/green diffs with Accept / Reject on every change, Accept all / Reject all,
and a task checklist. ChatDiff brings that to Claude Code. It also adds per-prompt
grouping, a walkthrough of the flow, and "commit only this chat".

## 2. Goal and success criteria
**Goal:** for every Claude Code chat, show exactly what it changed (grouped by
prompt) and let me review it inline in the editor.

1. **Capture:** 100% of Edit / Write / NotebookEdit changes; ≥ 95% of Bash /
   PowerShell changes (formatters, codegen, rm, git mv).
2. **Scope:** a chat's view lists only files that chat touched, even with 10K+
   unrelated git changes.
3. **Review:** Accept / Reject per change, per file, and for everything. Reject
   restores the exact original bytes (sha256 match, line endings and BOM kept).
4. **Speed:** hook overhead p95 ≤ 150 ms (file tools) and ≤ 800 ms (Bash, warm,
   20k-file repo). The UI updates ≤ 500 ms after a change.
5. **Safety:** never blocks Claude (hooks always exit 0), never writes to the
   project's `.git`, works offline, no telemetry.
6. **Durability:** survives editor reloads, Claude Code resume, and crashes with no
   lost events.

## 3. Scope
**In (v1):** recorder (Claude Code plugin), local store, `chatdiff` CLI, VS Code
extension (sessions, changes, inline review, timeline, tasks, git handoff),
publishing to Open VSX and the VS Code Marketplace.
**Out (v1):** cloud sessions, JetBrains, team sync, LLM-written summaries (we reuse
Claude's own end-of-turn message), other agents, file-writing MCP tools. The schema
leaves room for the last two, which can reuse the Bash snapshot path.

## 4. What exists today
| Option | Gives | Gap |
|---|---|---|
| Claude Code `/diff` (terminal) | File list with +/−, "this session" view, per-turn views | Terminal only; turn views skip shell edits; no accept/reject in the editor |
| Claude Code VS Code panel, Manual mode | Accept / Reject per change of a *proposed* edit | Only before each edit; nothing per chat afterwards; not in Auto / Accept-edits |
| Checkpoints (rewind) | Roll code back to a message | All or nothing; no review UI |
| Community extensions (e.g. Change-by-Change Review, MIT) | Inline red/green + accept/reject | No per-chat / per-prompt grouping, timeline, or git handoff. Good reference code |

## 5. Options considered (ADR-001)
| Option | Pros | Cons | Decision |
|---|---|---|---|
| A. Commit before each chat, or one worktree per chat (`claude --worktree`) | No code | Manual; the repo is dirty today; each worktree needs its own `node_modules` and Rust `target/` (Tauri) | Stopgap only |
| B. Parse Claude transcripts / checkpoint files | No hooks | Internal formats that can change any release; misses shell edits | Enrichment only |
| **C. Command hooks (plugin) + private shadow-git store + VS Code extension** | Documented API; works in terminal, VS Code panel, and Desktop; catches shell edits; real git untouched | One short process per hook (~50–100 ms) | **Chosen** |
| D. HTTP hooks into a server inside the extension | No process spawn | Lost events when the editor is closed; port clashes across windows | Rejected |
| E. Claude Code mod (in-process plugin code) | Fastest; can draw a card inside the Claude panel | Newer API; can't decorate the editor | Stretch (Phase 6) |

## 6. Architecture
```
┌──────── Claude Code (terminal · VS Code panel · Desktop app) ────────┐
│ SessionStart · UserPromptSubmit · Pre/PostToolUse(+Failure)          │
│ TaskCreated/Completed · Stop · SessionEnd                            │
└───────────────┬──────────────────────────────────────────────────────┘
                │ event JSON on stdin (one short process per event)
                ▼
  RECORDER   plugin: node ${CLAUDE_PLUGIN_ROOT}/dist/recorder.js
                │ blobs + append-only events (under a lock)
                ▼
  STORE   ~/.chatdiff/v1/<workspaceKey>/
    shadow.git/       private bare repo: file contents, snapshot trees
    index             shared shadow index (stat cache → fast snapshots)
    sessions/<id>/    meta.json · events.jsonl · state.json · review.json
    pending/ · lock/ · errors.log
                ▲ fs watch (debounced)          ▲ git cat-file --batch
  VS CODE EXTENSION (viewer + reviewer)
    Sessions · Changes · Timeline · Tasks  │ inline review: decorations,
    status bar · Walkthrough · Review card │ CodeLens, change bars, inline diff
    SCM "Claude chat" · export · "Ask Claude" deep link · `chatdiff` CLI
```
Principles:
- Capture before/after content **at the moment of each tool call**. That gives exact
  attribution with no guessing from git.
- The store is the only contract between recorder and viewer (versioned, `v: 1`).
- The shadow repo runs with `GIT_DIR=<store>/shadow.git`, `GIT_WORK_TREE=<project root>`,
  `GIT_INDEX_FILE=<store>/index`. It reads the project's `.gitignore` and never touches
  `<project>/.git`.

## 7. Recorder (capture engine)

### 7.1 Plugin hook registration: `plugin/hooks/hooks.json`
```json
{
  "description": "ChatDiff recorder: records what each Claude Code chat changes",
  "hooks": {
    "SessionStart":       [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 10 }] }],
    "UserPromptSubmit":   [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 10 }] }],
    "PreToolUse":         [{ "matcher": "Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell",
                             "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 30 }] }],
    "PostToolUse":        [{ "matcher": "Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell",
                             "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 30 }] }],
    "PostToolUseFailure": [{ "matcher": "Bash|PowerShell",
                             "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 30 }] }],
    "TaskCreated":        [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 10 }] }],
    "TaskCompleted":      [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 10 }] }],
    "Stop":               [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 10 }] }],
    "SessionEnd":         [{ "hooks": [{ "type": "command", "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/dist/recorder.js"], "timeout": 2 }] }]
  }
}
```
Hard rules:
- **Always exit 0. Never exit 2.** Exit 2 blocks the tool call or the prompt.
- **Print nothing.** Plain stdout from SessionStart and UserPromptSubmit is added to
  Claude's context. The only exception is the opt-in reject notes (7.6), sent as JSON
  `additionalContext`.
- Zero runtime dependencies, one esbuild bundle, startup ≤ 60 ms.
- Normalize paths (Windows backslashes, realpath). File path comes from
  `tool_input.file_path`, or `notebook_path` for NotebookEdit (confirm in Phase 0).
  Paths outside the root are stored as absolute and shown under "Outside workspace".
- **Idempotent:** key = event name + (`tool_use_id` | `prompt_id` | `session_id`).
  Duplicate deliveries (plugin plus settings fallback both installed) are recorded once.

### 7.2 Store and shadow repo
- `root` = git toplevel of `cwd`, else `$CLAUDE_PROJECT_DIR`, else `cwd`.
  `workspaceKey = sha1(realpath(root))`. Worktrees get their own key. Override with `CHATDIFF_HOME`.
- Shadow config: `core.autocrlf=false`, `core.safecrlf=false`, `core.untrackedCache=true`,
  `core.fsmonitor=true` (macOS/Windows), `core.quotepath=false`, `gc.auto=0`.
- `info/attributes`: `* -text -eol -filter -ident -working-tree-encoding`. This stops the
  project's `.gitattributes` or LFS filters from changing stored bytes. Also always use
  `hash-object --no-filters`.
- `info/exclude`: `node_modules/ dist/ build/ coverage/ target/ src-tauri/target/
  playwright-report/ test-results/ .next/ *.log`.

### 7.3 Event handling
| Event | Recorder action |
|---|---|
| SessionStart | Upsert `meta.json` (source, title, branch, HEAD, transcript path). Start a warm-up snapshot as a detached process with stdio ignored, so the hook returns immediately. |
| UserPromptSubmit | `turn += 1`; map `prompt_id → turn`; append `turn_start` {prompt ≤ 2,000 chars}. Optional reject notes (7.6). |
| PreToolUse: Edit / MultiEdit / Write / NotebookEdit | `before = hash-object -w --no-filters <file>` (null if missing), saved to `pending/<tool_use_id>.json`. If the path is tracked and differs from `lastKnown`, append `drift` (author: user, or other-chat if the blob matches another session's change). |
| PostToolUse: same tools | `after = hash-object …`. If changed: `baseline[path] ??= before`; append `file_change` (author claude-edit); update the shadow index for that path (`update-index --add --cacheinfo`) and `lastTree`. |
| PreToolUse: Bash / PowerShell | Snapshot (`add -A` + `write-tree`) → `treeBefore`; diff against `lastTree` → `drift` for tracked paths. Skip if the command is read-only (7.5). |
| PostToolUse / PostToolUseFailure: Bash / PowerShell | Snapshot → `treeAfter`; `diff-tree -r -z -M --raw` → one `file_change` per path (author claude-bash, command ≤ 300 chars, `shared` flag from `tool_response.bashEditDiff` when present — beta, never the only source). Failed commands can still change files, so failures are scanned too. |
| TaskCreated / TaskCompleted | Append `task` (field names confirmed from Phase 0 fixtures). |
| Stop | Append `turn_end` {summary = `last_assistant_message` ≤ 4,000 chars, duration}. |
| SessionEnd | Append `session_end`. Must finish inside the ~1.5 s budget. |

Unmatched `pending/*` records (interrupted tools, Monitor commands) expire after 10
minutes. Subagent tool calls carry `agent_id` / `agent_type`; store them on the event.

### 7.4 Baseline rule
`baseline(file)` = its content right before Claude first touched it in this chat
(`null` = it didn't exist). Chat diff = `baseline → current`. Your earlier edits and
all unrelated repo changes are excluded by construction.

### 7.5 Policies
- **Content skipped, file still listed:** secret globs (`.env*`, `*.pem`, `*.key`,
  `id_rsa*`), files > 5 MB, binaries (NUL byte in the first 8 KB).
- **Read-only Bash fast path:** no snapshot when every sub-command (split on `&&`,
  `||`, `;`, `|`) is in the allowlist (`ls cat head tail wc rg grep pwd which`,
  `git status|log|diff|show`) AND there is no redirection (`>`, `>>`), `tee`, or `sed -i`.
  Everything else gets a snapshot.
- **Locking:** `mkdir`-based lock with a 30 s stale timeout. JSON writes use tmp file +
  rename. Events are appended under the lock.
- **Retention:** delete sessions older than 30 days; weekly detached `git gc --prune=now`.

### 7.6 Reject notes (opt-in, off by default)
On the next UserPromptSubmit, return `hookSpecificOutput.additionalContext` listing the
changes you rejected since the last turn (file, lines, optional note), ≤ 2,000 chars,
written as plain facts ("The user reverted the change to X, lines 40–52."). This stops
Claude from re-applying them.

## 8. Data model (`packages/core`)
```ts
export type Blob = string | null;           // shadow-git blob sha; null = file absent

export interface SessionMeta {
  v: 1;
  sessionId: string;
  root: string;                             // absolute project root
  title?: string;                           // session_title, else first prompt (≤ 80 chars)
  source: 'startup' | 'resume' | 'clear' | 'compact' | 'fork';
  startedAt: string;  lastEventAt: string;  endedAt?: string;
  branch?: string;  headAtStart?: string;  transcriptPath?: string;
}

interface Base { v: 1; seq: number; ts: string; turn: number; promptId?: string }

export type ChatEvent =
  | (Base & { type: 'turn_start'; prompt: string })
  | (Base & { type: 'turn_end'; summary?: string; durationMs?: number })
  | (Base & {
      type: 'file_change'; toolUseId: string; tool: string;
      author: 'claude-edit' | 'claude-bash';
      path: string; oldPath?: string;       // oldPath for renames
      before: Blob; after: Blob;
      command?: string;                     // Bash, ≤ 300 chars
      agent?: { id?: string; type?: string };
      flags?: { shared?: boolean; content?: 'secret' | 'binary' | 'too-large' };
    })
  | (Base & { type: 'drift'; path: string; before: Blob; after: Blob;
              author: 'user' | 'other-chat' | 'unknown' })
  | (Base & { type: 'task'; taskId?: string; subject: string; status: 'created' | 'completed' })
  | (Base & { type: 'session_end'; reason?: string });

export interface SessionState {             // recorder cache; rebuildable from events.jsonl
  v: 1; seq: number; turn: number;
  promptTurns: Record<string, number>;      // prompt_id → turn
  lastTree?: string;
  baseline: Record<string, Blob>;           // first-touch content per path
  lastKnown: Record<string, Blob>;
  seen: string[];                           // idempotency keys (bounded ring)
  injectedUpTo: number;                     // rejections already sent to Claude (7.6)
}

export interface ReviewState {              // written only by the extension
  v: 1;
  files: Record<string, { reviewBase: Blob; updatedAt: string }>;
  rejections: Array<{ ts: string; path: string; startLine: number;
                      removed: string; restored: string; note?: string }>;
}
```

## 9. Viewer (VS Code extension)

### 9.1 Activation and choosing the chat
- `extensionKind: ["workspace"]`, so it runs next to the files and the store in
  SSH / WSL / containers. Activate on startup when a store exists for an open folder.
- Watch `sessions/*/events.jsonl` and `review.json` (debounce 150 ms); fold events
  incrementally.
- **Active chat** = most recent `lastEventAt` in this workspace. It auto-follows and
  can be pinned. If several chats are live, show a quick switcher.

### 9.2 Views (own Activity Bar container)
1. **Sessions:** title, time, file count, "to review" count; live dot while active.
2. **Changes:** group by Turn (default) / Folder / Flat. Each item shows the file name,
   a description like `+117 −15  src/features/maclean/…`, a status icon (A/M/D/R), and
   inline ✓ ✗ ⇄ buttons. Title actions: Accept all, Reject all, Open all changes
   (multi-diff via the `vscode.changes` command), Walkthrough, filters (to review only ·
   Claude only · hide formatting).
3. **Timeline:** turns (prompt, duration, Claude's end-of-turn summary) → steps
   (`Edit CleanupPlanRow.tsx +12 −9`, `Bash: npm run format · 11 files`). Clicking a
   step opens that step's before/after diff.
4. **Tasks:** Claude's checklist with status.
- **Status bar:** `$(diff) 20 files +1345 −768 · 12 to review` opens Changes.
- **File decorations:** badge and color on the chat's files in Explorer and tabs.

### 9.3 Inline review in the editor
- **Opening a file from ChatDiff → inline-diff mode:**
  `vscode.diff(chatdiff:<reviewBase>, file)` in one column, with CodeLens shown.
  The left side is the *reviewBase*, so accepted changes disappear live (fire the
  content provider's `onDidChange`). One column and diff CodeLens are global settings
  (`diffEditor.renderSideBySide`, `diffEditor.codeLens`), so ask once and offer to restore.
- **Opening a file normally → highlights mode:** green background on added or changed
  lines, a red gutter marker where lines were removed, and a collapsed **change bar**
  (read-only Comments API thread) or hover showing the removed lines. Also overview-ruler
  marks, and CodeLens above each pending change: `✓ Accept · ✗ Reject · ↺ Original ·
  💬 Ask Claude`. A file-level lens reads
  `7 changes from "Redesign Storage…" (T3, T4) · Accept file · Reject file · Next file ▸`.
- Why both modes: stable VS Code APIs can't insert real removed lines into a normal
  editor. Antigravity can, because it's a fork. Proposed APIs aren't allowed in
  published extensions.
- Don't draw our decorations inside diff editors (check `TabInputTextDiff`).
- **Spike:** a QuickDiff provider for native gutter + peek, with Accept/Reject in the
  peek title bar (`scm/change/title`). Keep it only if it coexists with Git's gutter.
- Recompute on typing (debounce 200 ms), on save, and on store events. Files over 20k
  lines get the diff editor only.

### 9.4 Review semantics
- `base = review.files[p].reviewBase ?? baseline[p]`; pending changes =
  `diff(text(base), liveText(p))`.
- **Accept change:** `reviewBase = apply(hunk, base)` → new blob via
  `hash-object -w --stdin`. The file on disk doesn't change.
- **Reject change:** a WorkspaceEdit replaces the hunk's new lines with the old lines
  (keeping the document's EOL), then saves; append to `rejections`. Undoable.
- **Accept file:** `reviewBase = current`.
- **Reject file:** write the baseline bytes exactly. A `null` baseline means Claude
  created the file, so delete it (with confirm). If Claude deleted the file, recreate it.
- Chat totals (+/−) always use `baseline → current`. Review state only changes what is
  *pending*.
- **Stale guard:** each lens carries the document version. On mismatch, recompute
  instead of applying.
- **Provenance (Phase 4):** replay each file's version chain (baseline → each drift or
  file_change → live text) and carry line origins through each diff, like a small
  `git blame`. Each change gets author chips: Claude·Edit, Claude·Bash
  (`npm run format`), You. The "Claude only" filter and `treatMyEditsAsReviewed` hide
  your own edits.

### 9.5 Commands (palette prefix "ChatDiff:")
Select chat · Open all changes · Accept/Reject change at cursor · Accept/Reject file ·
Accept/Reject all · Next/Previous change (across files) · Walkthrough · Toggle
highlights/inline diff · Stage chat changes · Export summary · Ask Claude about change ·
Install recorder · Doctor · Show logs.
Keybindings: one chord prefix (e.g. `Ctrl/Cmd+;` then `Y` accept, `N` reject, `J`/`K`
next/prev, `Shift+Y`/`Shift+N` file). Check for clashes in Antigravity in Phase 0.

### 9.6 Settings
`chatdiff.reviewMode` · `autoFollowActiveChat` (true) · `groupBy` (turn) ·
`hideFormatting` (true) · `treatMyEditsAsReviewed` (true) · `autoAdvance` (true) ·
`secretGlobs` · `maxFileSizeMB` (5) · `retentionDays` (30) ·
`injectRejectNotes` (false) · `storePrompts` (true).

### 9.7 Wireframes
```
CHATDIFF                                               ⟳  ⋯
▾ SESSIONS
  ● Redesign Storage overview…    now   20 files · 12 to review
  ○ Fix VS Code terminal issues   2d    3 files · reviewed
▾ CHANGES  [Turn ▾]            ✓ Accept all   ✗ Reject all   ⧉ All diffs
  ▾ T3 "check this file and improve the designs…"    7m · 9 files
      M CleanSummaryBanner.tsx   +117 −15   maclean/components/…   ✓ ✗
      M CleanupPlan.tsx          +241 −158  maclean/components/…   ✓ ✗
      A StorageBreakdown.tsx     +99  −0    maclean/components/…   ✓ ✗
  ▸ T4 "run lint, tests and e2e"                     3m · 2 files
  ▸ Formatting · Bash: npm run format                11 files  ✓ Accept all
  ▸ Generated / lockfiles                            1 file
▾ TASKS
  ✓ Redesign Storage Overview hero and cards
  ✓ Redesign Free up space lanes and Done summary
  ◐ Run full lint, tests, and E2E verification
```
```
 26 │   return (
 27 │     <li
    │  ✓ Accept · ✗ Reject · ↺ Original · 💬 Ask Claude      2/7 · T3 · Claude·Edit
 28 │▌      className={cn(
 29 │▌        'rounded-2xl px-3.5 py-2.5 transition-colors hover:bg-list',
 30 │▌        !can && 'opacity-70',
 31 │▌      )}
    │▾ 1 line removed — className={cn('hover:bg-card-hover/40 px-5 py-2.5 …
```
```
Walkthrough · step 4 of 23 · T3 · Edit · CleanupPlanRow.tsx (+12 −9)
Prompt:  "check this file and improve the designs…"
Claude:  "Redesigned the row: softer radius and hover, larger label…"
[◀ Prev]   [✓ Accept & next]   [✗ Reject & next]   [Skip ▶]
```

## 10. Phases

### Phase 0 — Spike and proof (1–2 days)
**Goal:** remove every unknown before building.
1. Versions: `claude --version`; Antigravity's About dialog (its VS Code engine version
   sets `engines.vscode`); `git --version` (≥ 2.37); `node --version` (≥ 20).
2. Tap hook: a 20-line script that appends raw stdin to `~/.chatdiff-tap/<event>.jsonl`.
   Register it in `.claude/settings.local.json` for every event in 7.1.
3. In a scratch copy of Stackroost, run a scripted chat. It should edit a file, create a
   file, run `npx prettier --write src/features/maclean`, `rm` a file, `git mv` a file,
   have a subagent edit a file, and create tasks. Save the redacted payloads to
   `fixtures/claude-code-<version>/`.
4. Record these answers:
   - `tool_response` shape for Edit / Write / NotebookEdit.
   - NotebookEdit's path field.
   - Whether `bashEditDiff` appears (try `bashEditDiffEnabled: true`).
   - Task and SessionEnd field names.
   - Whether `node` resolves when the VS Code panel starts Claude with the editor
     launched from the Dock.
5. Benchmark snapshots on Stackroost: cold vs warm `add -A` + `write-tree`, with
   fsmonitor on and off (hyperfine, 20 runs).
6. API spike inside Antigravity:
   - CodeLens in normal and diff editors.
   - Comments-API change bar.
   - `vscode.changes`.
   - QuickDiff next to Git's gutter.
   - `registerUriHandler` and the value of `vscode.env.uriScheme`.
7. Hygiene: find out why Git shows 10K+ changes. If generated folders are the cause,
   fix `.gitignore`.

**Deliverables:** `docs/ADR-001-architecture.md`, `fixtures/`, `docs/perf-baseline.md`.
**Done when:** every question above is answered in the ADR, with numbers.

### Phase 1 — Recorder, store, CLI (4–5 days)
**Goal:** reliable capture you can already use from the terminal.
1. Monorepo: pnpm workspaces, TypeScript strict, esbuild, vitest, oxlint, prettier.
2. `core`:
   - workspace key, store layout, lock, atomic writes;
   - event append with idempotency, state fold;
   - git wrapper (env-scoped spawn: `hash-object -w --no-filters`, `add -A`,
     `write-tree`, `diff-tree -r -z -M --raw`, `update-index --cacheinfo`,
     `cat-file --batch`);
   - content policies.
3. `recorder`: stdin reader (5 s guard), dispatcher per 7.3, fail-open wrapper, `errors.log`.
4. `plugin/`: `.claude-plugin/plugin.json`, `hooks/hooks.json`, bundled
   `dist/recorder.js`. Dev loop: `claude --plugin-dir ./plugin`. Also add the root
   `.claude-plugin/marketplace.json`.
5. `cli`: `chatdiff sessions | files | diff [path] | log | export --md | doctor`.
6. Tests: unit tests plus fixture replay for scenarios S1–S19 (section 11).

**Done when:**
- After a real Stackroost chat, `chatdiff files --session latest` lists exactly that
  chat's files with correct +/−, and none of the 10K unrelated changes.
- `kill -9` during a hook leaves the store usable (state rebuilds from events).
- The budgets in section 14 are met.

### Phase 2 — Extension MVP: "what did this chat change?" (4–5 days)
1. Scaffold: esbuild, `engines.vscode` from Phase 0, `extensionKind: ["workspace"]`.
2. Store reader and watcher, a `git cat-file --batch` pool, and a content provider for
   `chatdiff:` URIs (baseline and step blobs).
3. Active-chat logic (9.1), Sessions and Changes views, status bar.
4. Open diff (one file) and Open all changes (`vscode.changes`).
5. Accept / Reject per file and for the whole chat (9.4), with confirmation for
   destructive actions.
6. Onboarding. If no events arrive, offer "Install recorder", which opens
   `${vscode.env.uriScheme}://anthropic.claude-code/install-plugin?plugin=chatdiff&marketplace=<you>/chatdiff`.
   Using `uriScheme` makes this work in forks that use their own URI scheme. Fallback:
   "Register hooks in ~/.claude/settings.json" (backup first, absolute node path,
   duplicate check).

**Done when:**
- The Changes view shows exactly the chat's files ≤ 1 s after a turn ends, and the
  numbers match the CLI.
- Reject file restores bytes (sha256 equal), including files Claude created or deleted.
- It works after a reload, in both VS Code and Antigravity.

### Phase 3 — Inline review, Antigravity parity (5–7 days)
1. Hunk engine over live text (open document or disk), cached by (blob, version), debounced.
2. Decorations, theme colors, overview ruler, removed-line markers, change bar + hover.
3. CodeLens per change and per file; commands; keybindings; auto-advance; next/prev
   across files.
4. Accept change (reviewBase) and Reject change (undoable WorkspaceEdit + save), with
   the stale-lens guard.
5. Inline-diff mode with consent for the two global diff settings.
6. File decorations in Explorer and tabs; badge on the view.
7. Decide on QuickDiff from the Phase 0 spike.

**Done when (parity checklist):**
- [ ] File list with +/− per file and chat totals
- [ ] Accept all / Reject all
- [ ] Red/green view with ✓ Accept / ✗ Reject above every change
- [ ] Chat files marked in tabs and Explorer
- [ ] Review state survives reloads
- [ ] A 20-change chat can be reviewed keyboard-only in under 2 minutes

### Phase 4 — Understand the flow (5–6 days)
1. Timeline view: turns → steps → per-step diffs, with Claude's summary and duration.
2. Tasks view.
3. Provenance replay (9.4) with author chips. Filters: Claude only · this turn · to
   review only.
4. Formatting group: formatter commands (prettier, oxlint --fix, eslint --fix, biome,
   cargo fmt) or whitespace-only changes. Generated group: lockfiles, snapshots, build
   output.
5. Walkthrough: step through changes in the order Claude made them, with Accept & next
   and Reject & next.
6. Optional Review card webview: plain HTML with VS Code theme variables (the old
   Webview UI Toolkit is deprecated); strict CSP.
7. Labels:
   - "Changed by another chat" when a drift matches another session's change.
   - "Rewound" when content matches an earlier version (checkpoint rewind).

**Done when:** for any changed line, you can see which prompt changed it and Claude's
summary in ≤ 2 clicks, and formatting noise is collapsed by default.

### Phase 5 — Git handoff and feedback loop (3–4 days)
1. SCM provider "Claude chat: <title>" with a To review group (reviewed
   files are left to Git's own list) and
   "Commit chat changes".
2. Stage only this chat's changes:
   - Build a patch from baseline → current for each file.
   - Apply it with `git apply --cached --3way`.
   - If the index doesn't match, fall back to whole-file staging with a warning.
3. Export a Markdown summary for PRs: per turn, the prompt, Claude's summary, and files
   with +/−.
4. "Ask Claude" lens opens
   `${uriScheme}://anthropic.claude-code/open?session=<id>&prompt=<@file#Lx-y + question>`.
   The prompt is prefilled, not sent.
5. Reject notes (7.6), off by default.

**Done when:** in a repo with 10K unrelated changes, you can commit exactly the chat's
accepted changes, and after a reject the next prompt carries the note (check with
`claude --debug`).

### Phase 6 — Hardening and release (4–6 days)
1. Full scenario matrix (section 11) on macOS, Windows (PowerShell tool, CRLF/BOM,
   backslash paths), and Linux.
2. Performance on a 100k-file repo: worker thread for big diffs, lazy hunks for
   unopened files, batched git calls.
3. Retention/GC, `chatdiff doctor`, and a per-workspace "Pause recording".
4. Security review (section 13).
5. Publish to the VS Code Marketplace and Open VSX (VS Code forks usually install from
   Open VSX), plus a plugin marketplace repo. Use semver, a CHANGELOG, and a CI release
   on tag.
6. README with GIFs and troubleshooting (hooks not firing → `/hooks`; node not found →
   Doctor).

**Stretch:** move the recorder into a Claude Code mod (in-process, no process per
event). Draw an Antigravity-style "20 files changed · Review" card inside the Claude
panel that opens ChatDiff through its URI handler.
**Done when:** the Definition of Done (section 17) is met.

## 11. Test plan
- **Unit (vitest):** event folding, baseline rule, idempotency, path normalization
  (Windows), hunk apply/revert math, EOL/BOM round-trip, provenance replay, read-only
  command parser.
- **Recorder integration:** replay Phase 0 fixtures against temp repos; assert events
  and blobs.
- **Extension integration (@vscode/test-electron):** temp workspace plus injected
  events; assert tree items, CodeLens count, and decorations; check that Reject restores
  exact bytes.
- **Real end-to-end (nightly, local):** run `claude -p` with scripted prompts in a
  sandbox repo (plugin installed, `--permission-mode acceptEdits`), then assert
  `chatdiff files`.
- **Performance:** hyperfine on the recorder; timing logs in the extension.
- **Compatibility:** VS Code stable, Antigravity, Cursor; macOS (primary), Windows, Linux.

| # | Scenario | Expect |
|---|---|---|
| S1 | Edit an existing file | 1 change, exact hunks |
| S2 | Write a new file | Added; Reject deletes it (with confirm) |
| S3 | Write overwrites a file | Modified |
| S4 | NotebookEdit | Correct path field |
| S5 | `prettier --write` on a folder | N changes, claude-bash, Formatting group |
| S6 | Bash `rm` | Deleted; Reject restores it |
| S7 | Bash `git mv` | Renamed (-M) |
| S8 | You edit the same file between turns | drift (You); hidden by "Claude only" |
| S9 | You type during a long Bash command | Attributed to Bash, flagged |
| S10 | Two chats at once, same file | Separate baselines; "changed by another chat" |
| S11 | Subagent edits | Agent type shown |
| S12 | Rewind code to an earlier message | View matches disk; "rewound" label |
| S13 | Binary / > 5 MB / `.env` | Listed, content not stored |
| S14 | CRLF + BOM file | Reject restores identical bytes |
| S15 | Bash fails halfway | Changes still captured (PostToolUseFailure) |
| S16 | Background Bash (`run_in_background`) | Captured up to return; documented limit |
| S17 | Resume, /clear, fork | Same chat on resume; new chat on clear/fork |
| S18 | Non-git folder | Works (shadow repo doesn't need a git project) |
| S19 | Plugin and settings hooks both installed | Recorded once |

## 12. Observability
- Output channel "ChatDiff" (info/debug). Recorder `errors.log`, rotated at 1 MB.
- **Doctor** checks:
  - Claude Code version
  - recorder registered (plugin or settings) and any duplicates
  - node path and git version
  - fsmonitor status
  - store writable
  - time since the last event

  "Copy diagnostics" collects this for bug reports.

## 13. Security and privacy
- Everything stays in `~/.chatdiff` (directories 0700, files 0600). No network, no telemetry.
- Secret globs: content is never stored. Prompts are stored truncated;
  `storePrompts: false` turns that off.
- Webview: strict CSP, no remote code. Markdown command links are limited to ChatDiff commands.
- Destructive actions (Reject file, Reject all, deleting a created file) always ask
  first. Everything else is undoable.
- The recorder only reads files Claude touched (or snapshots the project for Bash). It
  runs no commands other than git.

## 14. Performance budgets (p95)
| Path | Budget |
|---|---|
| Recorder start-up | ≤ 60 ms |
| Pre/PostToolUse, file tools | ≤ 150 ms |
| Bash snapshot, warm, 20k files | ≤ 800 ms |
| UI refresh after an event | ≤ 500 ms |
| Hunks for a 5k-line file | ≤ 50 ms |
| Store growth | ≤ 200 MB per 30 days (typical) |

## 15. Repo layout and release
```
chatdiff/
├─ packages/core       store, schema, lock, git wrapper, diff/hunks, provenance
├─ packages/recorder   hook entry → bundled dist/recorder.js (zero deps)
├─ packages/cli        chatdiff sessions|files|diff|log|export|doctor
├─ packages/vscode     the extension
├─ plugin/             .claude-plugin/plugin.json · hooks/hooks.json · dist/recorder.js
├─ .claude-plugin/marketplace.json     enables /plugin marketplace add <you>/chatdiff
├─ fixtures/claude-code-<version>/     real hook payloads
└─ docs/               PLAN.md · ADR-001-architecture.md · perf-baseline.md
```
**Release:** tag → CI (lint, typecheck, unit, integration on macOS/Windows/Linux) →
`vsce package` → publish to the Marketplace and Open VSX (`ovsx`) → bump the plugin
version in `marketplace.json`.
**Rollout:** dogfood on Stackroost for 1 week → 0.x pre-release → 1.0. The extension
refuses store versions newer than it understands and asks you to update.

## 16. Risks
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Hook payloads change in a Claude Code update | Medium | High | Tolerant parser, fixtures per version, Doctor, fail open |
| `node` not on PATH when the editor starts Claude | Medium | High | Doctor; absolute node path in fallback hooks; optional compiled recorder |
| Slow snapshots on big repos | Medium | Medium | Stat cache, untracked cache, fsmonitor, excludes, warm-up, read-only fast path |
| Your typing during a Bash command attributed to Claude | Medium | Low | Flag + provenance; documented |
| Stable VS Code API can't show removed lines inline in a normal editor | High | Medium | Change bar/hover + inline-diff mode |
| Antigravity's engine older than needed | Low | Medium | Pin `engines.vscode` from Phase 0; test there every release |
| Secrets copied into the store | Medium | High | Secret globs, 0600 files, retention |
| `.gitattributes` / LFS filters altering stored bytes | Medium | High | Shadow `info/attributes` disables filters; `--no-filters` |
| Duplicate hooks (plugin + settings) | Medium | Low | Idempotent events; Doctor warns |

## 17. Definition of Done and effort
**Done (1.0):**
- Section 2 criteria pass on Stackroost.
- S1–S19 green on macOS, and the core set green on Windows and Linux.
- Works in VS Code and Antigravity.
- Published to the Marketplace, Open VSX, and a plugin marketplace.
- README and troubleshooting written.
- 1 week of dogfooding with no lost events.

| Phase | Days |
|---|---|
| 0 Spike | 1–2 |
| 1 Recorder + CLI | 4–5 |
| 2 Extension MVP | 4–5 |
| 3 Inline review (parity) | 5–7 |
| 4 Flow features | 5–6 |
| 5 Git handoff | 3–4 |
| 6 Hardening + release | 4–6 |
| **Total** | **26–35 focused days** (MVP after Phase 2 ≈ 2 weeks; parity after Phase 3 ≈ 3 weeks) |

## 18. Rules for Claude Code while building (copy into CLAUDE.md)
1. Work on one phase at a time. Stop at that phase's "Done when" list and report
   results with evidence.
2. Hooks always exit 0, never exit 2, and print nothing (except the 7.6 JSON).
3. The recorder stays a single bundled file with zero runtime dependencies.
4. Never write to the project's `.git`. Every git call uses the shadow `GIT_DIR`,
   `GIT_WORK_TREE`, and `GIT_INDEX_FILE`.
5. Check every hook field against `fixtures/` before using it. If a field is missing,
   degrade gracefully.
6. Use stable VS Code APIs only (no `enabledApiProposals`).
7. Every behavior change comes with tests. Keep the scenario matrix green.
8. Reject must be byte-exact. Never reformat files.

## 19. References
- Claude Code hooks reference — https://code.claude.com/docs/en/hooks
- Claude Code plugins and mods — https://code.claude.com/docs/en/plugins/mods/overview
- Claude Code in VS Code (URI handler, install-plugin link, checkpoints) — https://code.claude.com/docs/en/vs-code
- `/diff` in Claude Code — https://code.claude.com/docs/en/interactive-mode
- VS Code SCM and Quick Diff API — https://code.visualstudio.com/api/extension-guides/scm-provider
- VS Code API reference — https://code.visualstudio.com/api/references/vscode-api
- Reference implementation (MIT) — https://github.com/smithp-13/claude-change-review
- Open VSX — https://open-vsx.org