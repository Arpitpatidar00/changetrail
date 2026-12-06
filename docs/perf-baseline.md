# Performance baseline

Measured 2026-12-06 on macOS (Apple Silicon), node 22.23.4, git 2.54.0, with the bundled recorder (`plugin/dist/recorder.js`) spawned exactly as Claude Code spawns it. Reproduce with:

```bash
pnpm build && node scripts/bench.mjs <project> 20
```

## Stackroost (1,399 non-ignored files), 20 runs

| Path                                                | fsmonitor off           | fsmonitor on         | Budget (p95)                                   |
| --------------------------------------------------- | ----------------------- | -------------------- | ---------------------------------------------- |
| Bash snapshot, cold (first `add -A` + `write-tree`) | 1,769 ms                | 1,516 ms             | n/a: done by the detached SessionStart warm-up |
| Bash snapshot, warm                                 | p50 91 · **p95 163 ms** | p50 108 · p95 293 ms | ≤ 800 ms ✓                                     |
| Edit pre-hook (`hash-object -w`)                    | p50 61 · **p95 69 ms**  | p50 70 · p95 656 ms  | ≤ 150 ms ✓                                     |
| Read-only Bash (fast path, no snapshot)             | p50 51 · p95 73 ms      | p50 46 · p95 51 ms   | n/a                                            |
| Recorder start-up (no-op payload)                   | ~30 ms                  |                      | ≤ 60 ms ✓                                      |

Decision: **fsmonitor off** (slower p95 and a background daemon per store).

## Real chat (scripted `claude -p`, plugin via `--plugin-dir`)

Timing log (`CHANGETRAIL_TIMING=1`) from the end-to-end run in a sandbox repo with 30 unrelated dirty files:

| Event                                                  | Time             |
| ------------------------------------------------------ | ---------------- |
| SessionStart (first ever: creates store + shadow repo) | 201 ms           |
| UserPromptSubmit                                       | 22 ms            |
| PreToolUse Edit (first touch) / PostToolUse Edit       | 187 / 48 ms      |
| PreToolUse Write / PostToolUse Write                   | 32 / 49 ms       |
| PreToolUse Bash (snapshot) / PostToolUse Bash          | 52–69 / 47–60 ms |
| Stop / SessionEnd                                      | 35 / 50 ms       |

`changetrail files` listed exactly the 6 files the chat changed. `git status` showed 36.

## Viewer

| Path                                                           | Measured                                                     | Budget    |
| -------------------------------------------------------------- | ------------------------------------------------------------ | --------- |
| Hunks for a 5k-line file with 51 scattered edits               | < 50 ms (asserted in `diff.test.ts`)                         | ≤ 50 ms ✓ |
| Worst case: 6k-line full rewrite (falls back past 2,000 edits) | < 5 s bound (asserted)                                       | n/a       |
| Extension activation                                           | logged in "ChangeTrail" output (debug)                       | n/a       |
| UI refresh after an event                                      | watcher debounce 150 ms + recompute; poll fallback every 3 s | ≤ 500 ms  |
