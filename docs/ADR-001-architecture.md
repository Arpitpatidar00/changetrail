# ADR-001: Capture with command hooks into a private shadow-git store

Status: accepted (Phase 0, 2026-12-06)

## Context

In Auto / Accept-edits mode Claude Code edits many files quickly. We need, per chat, the exact list of files the chat changed, the content before and after each change, the prompt that caused it, and the ability to undo any part byte-exactly. This must hold even when the repo has many unrelated uncommitted changes.

Options considered (plan §5): a commit or worktree per chat (A), parsing transcripts and checkpoints (B), **command hooks + shadow git + VS Code extension (C)**, HTTP hooks into the extension (D), and an in-process Claude Code mod (E).

## Decision

**C.** A Claude Code plugin registers command hooks that run one short Node process per event (`plugin/dist/recorder.js`, zero dependencies). The process stores file contents in a private bare repo under `~/.changetrail/v1/<workspaceKey>/shadow.git`, using `GIT_WORK_TREE=<project>` and a separate `GIT_INDEX_FILE`. It appends events to `sessions/<id>/events.jsonl`. The store is the only contract with the viewer (`v: 1`).

## Phase 0 answers (measured, not assumed)

Captured from a scripted real chat with a tap hook on every event (`fixtures/claude-code-2.1.308/`, redacted).

| Question                   | Answer                                                                                                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Versions                   | Claude Code 2.1.308 (CLI), VS Code extension 2.1.332 · VS Code 1.143.1 · git 2.54.0 · node 22.23.4 · pnpm 12.16.1                                                                                                                                     |
| Common fields              | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `prompt_id` (on every event after the prompt, including tool events), `permission_mode`, `effort`, `scratchpad_dir`                                                                        |
| Edit `tool_response`       | `filePath, oldString, newString, originalFile, structuredPatch, userModified, replaceAll`                                                                                                                                                             |
| Write `tool_response`      | `type, filePath, content, structuredPatch, originalFile, userModified` (`originalFile: null` for new files)                                                                                                                                           |
| NotebookEdit path field    | **`tool_input.notebook_path`** (not `file_path`); response has `original_file` / `updated_file`                                                                                                                                                       |
| `bashEditDiff`             | **Not present** in 2.1.308 payloads (the setting exists in the binary). The recorder never depends on it                                                                                                                                              |
| Failed Bash                | `PostToolUseFailure` with `error: "Exit code 3"`, `is_interrupt`, no `tool_response`                                                                                                                                                                  |
| Subagents                  | Tool events carry `agent_id` + `agent_type` (`general-purpose`); `SubagentStop` has `agent_transcript_path`                                                                                                                                           |
| Task events                | `TaskCreated` / `TaskCompleted`: `task_id`, `task_subject`, `task_description`, `teammate_name`, `team_name` (from the binary's schema). **In `-p` mode Claude used `TodoWrite`** (`tool_response.{oldTodos,newTodos}`), so the recorder handles both |
| Stop                       | `last_assistant_message`, `stop_hook_active`, `background_tasks`                                                                                                                                                                                      |
| SessionEnd                 | `reason` (`"other"` for `-p`)                                                                                                                                                                                                                         |
| SessionStart               | `source` (`startup`/`resume`/`clear`/`compact`); no `session_title` field was sent, so the title falls back to the first prompt                                                                                                                       |
| Hook exec form             | `command` + `args` is supported ("exec form … spawned directly … no shell", `${CLAUDE_PLUGIN_ROOT}` substituted per element)                                                                                                                          |
| Deep links                 | Claude Code's VS Code extension handles `/install-plugin?plugin=&marketplace=` and `/open?session=&prompt=` (prompt prefilled, not sent)                                                                                                              |
| `node` resolution          | Hooks run `node` from Claude Code's environment. The settings.json fallback writes an absolute node path resolved through the login shell (`$SHELL -lc 'command -v node'`)                                                                            |
| 10K+ changes in Stackroost | No longer reproducible: 76 changes, all real WIP in `src/` and `e2e/` (1,399 non-ignored files). No `.gitignore` fix needed                                                                                                                           |

Not done in Phase 0: the Antigravity / Cursor API spike needs those editors installed. `engines.vscode` is pinned to `^1.94.0` (the plan's minimum). Check it against Antigravity's About dialog before publishing.

## Consequences and refinements found while building

- **Root package `"type": "module"` broke the CJS bundle.** `plugin/package.json` pins `"type": "commonjs"`, and the CLI ships as `.cjs`. A plugin installed from a marketplace has no parent `package.json`, but local `--plugin-dir` development does.
- **GC would delete every baseline.** Blobs written with `hash-object -w` are unreachable. Before each weekly `gc`, every live session's blobs are pinned under `refs/changetrail/sessions/<id>` (synthetic tree + commit), and gc uses a 1-hour prune grace for in-flight writes.
- **Secrets in Bash snapshots.** `add -A` would store `.env` contents. Secret globs are written into the shadow repo's `info/exclude` (kept in sync with settings). File-tool changes to secret, binary or oversized files store a placeholder blob that changes when the file does, so they are still listed and drift-checked but never restorable.
- **`git init` refuses `GIT_WORK_TREE` without `GIT_DIR`.** Init runs with a clean environment. Every other call runs with the shadow `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE`, inherited `GIT_*` variables stripped, `GIT_LITERAL_PATHSPECS=1` and `core.hooksPath=/dev/null`.
- **fsmonitor stays off.** It made warm snapshots slower in measurement (p95 293 ms vs 163 ms) and starts a background daemon per shadow repo. See `perf-baseline.md`.
- **Project root** = git toplevel of `$CLAUDE_PROJECT_DIR` (else `cwd`), so a chat that `cd`s into a subfolder stays one workspace.
- **Torn appends.** A crash mid-append can leave a partial last line. Readers skip it, and the next append terminates it first, so it can't swallow the next record. `state.json` records the `events.jsonl` size it was built from and is rebuilt from the log when they differ (`kill -9` safety).
- **Viewer reads disk unless the document is dirty.** An open, clean editor can lag behind an external write (Reject file), so the live text comes from disk in that case.

## Not chosen / deferred

- D (HTTP hooks): loses events when the editor is closed.
- E (mod): stretch goal. It would remove the per-event process (~30 ms startup measured) and allow an in-panel review card.
- QuickDiff: implemented behind `changetrail.quickDiff` (off by default) until its coexistence with Git's gutter is checked in Antigravity.
- Comments-API "change bar": replaced by a hover on changed lines plus an inline "⌫ N lines removed" marker, which needs no Comments UI and works in every fork.
