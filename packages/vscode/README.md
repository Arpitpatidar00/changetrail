# ChangeTrail: review Claude Code changes per chat

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/changetrail.changetrail?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=changetrail.changetrail)
[![Open VSX](https://img.shields.io/open-vsx/v/changetrail/changetrail?label=Open%20VSX)](https://open-vsx.org/extension/changetrail/changetrail)
[![GitHub](https://img.shields.io/github/stars/Arpitpatidar00/changetrail?style=social)](https://github.com/Arpitpatidar00/changetrail)

**Review what Claude Code changed, chat by chat, like a pull request.** ChangeTrail records every file each Claude Code chat touches, groups the changes by the prompt that made them, flags the risky ones, and lets you accept or reject each change inline. Your git history and `.git` stay untouched.

![ChangeTrail: review a Claude Code chat's changes, accept or reject inline](https://raw.githubusercontent.com/Arpitpatidar00/changetrail/main/docs/assets/demo.gif)

## How it helps you

| Without ChangeTrail                                                                                   | With ChangeTrail                                                                                                  |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| After a long session, `git status` mixes Claude's edits with your own uncommitted work.               | Each chat has its own list: **only the files that chat changed**, even with thousands of other uncommitted files. |
| You can't tell which prompt made which change.                                                        | Changes are **grouped by prompt**, with your prompt and Claude's summary next to them.                            |
| Claude "fixes" failing tests by skipping them, or silences errors with `@ts-ignore`, and you miss it. | **⚠ Needs attention** puts those changes first: skipped tests, removed assertions, silenced checks, risky files.  |
| Undoing one bad change means digging through `git diff` by hand; undoing a file loses your own edits. | **✕ Reject** one change, a file or everything left, byte-exact, and your accepted changes and own edits stay.     |
| Changes from MCP tools or background processes show up unnoticed.                                     | They're listed under **Other changes** for the prompt that ran while they happened.                               |
| Committing means picking Claude's changes out of everything else.                                     | **Commit just this chat** (or only what you accepted), with a message drafted from Claude's summaries.            |

## Features

**Review**

- **Inline review:** each change opens as a one-column diff with `✓ Accept | ✕ Reject` above it. Keyboard: `Ctrl/Cmd+;` then `Y` / `N`.
- **Review card:** what is left to review at a glance (`3 files to review +12 −4`), Accept all / Reject all, and "All changes reviewed" when you are done.
- **⚠ Needs attention:** tests edited, skipped or stripped of assertions; `eslint-disable`, `@ts-ignore`, `as any`, `# type: ignore`, `noqa`; leftover `TODO`, `console.log`, `debugger`; dependency, lockfile, CI, Docker and migration changes; large deletions. Read from the diff only, nothing runs.
- **Accept one prompt's changes:** a file changed by several prompts is listed under each, and ✓ on a prompt accepts only that prompt's changes.
- **Reject keeps what you accepted:** Reject undoes only what is still to review. Line endings and BOM are kept; files Claude created go to the trash, files it deleted come back.
- **Tell Claude why:** after a reject you can add a reason; with reject notes on, Claude sees it on your next prompt so it doesn't redo the change.
- **Walkthrough:** step through every change in the order Claude made it.

**Understand**

- **Grouped by prompt:** each prompt with Claude's end-of-prompt summary and the files it touched.
- **Timeline:** every step in order (`Edit cart.ts +12 −9`, `Bash: npm run format · 11 files`), with stopped prompts marked.
- **Who changed what:** your own edits are kept apart from Claude's (and hidden from the review by default); edits from another chat are labelled.
- **Other changes:** files changed during a prompt by MCP tools, dev servers or code generators.
- **Chats list:** every chat with how much is left to review; rename or delete a recording.

**Ship**

- **Commit just this chat**, or only the changes you accepted, from the "Claude chat" Source Control view. The commit message is drafted from Claude's summary of each prompt.
- **Committed means reviewed:** files you commit as they are are marked reviewed (commits Claude makes itself are not).
- **Export a summary** of the chat for a pull request.

Works in VS Code, Antigravity, Cursor and VSCodium, with Claude Code in the terminal, the VS Code panel or the Desktop app. Everything stays on your machine: no network, no telemetry.

## Getting started

1. Install this extension: search **ChangeTrail** in the Extensions view, or `code --install-extension changetrail.changetrail`. In Antigravity, Cursor or VSCodium it comes from [Open VSX](https://open-vsx.org/extension/changetrail/changetrail).
2. Install the recorder: run **ChangeTrail: Install recorder**. Either option works:
   - **Register hooks in `~/.claude/settings.json`**: works in the terminal, the VS Code panel and the Desktop app. The file is backed up first, and your other hooks are kept.
   - **The Claude Code plugin**: in Claude Code, run `/plugin marketplace add Arpitpatidar00/changetrail`, then `/plugin install changetrail@changetrail`.
3. Start a Claude Code chat in this folder. The ChangeTrail view fills in as Claude works.

Requirements: Claude Code, Node.js ≥ 20 and git ≥ 2.37 on your machine.

## Why I built this

I use Claude Code every day, and my biggest problem was never knowing exactly what a chat had changed. After a long session, edits from different prompts were mixed together in my working tree, and undoing one bad change meant digging through `git diff` by hand. ChangeTrail gives every chat its own trail of changes, so I review Claude's work the way I'd review a teammate's pull request.

If it helps you too, a [review](https://marketplace.visualstudio.com/items?itemName=changetrail.changetrail&ssr=false#review-details) or a ⭐ on [GitHub](https://github.com/Arpitpatidar00/changetrail) helps other people find it. Bugs and ideas: [open an issue](https://github.com/Arpitpatidar00/changetrail/issues).

## How it works

A small recorder runs on Claude Code's hook events. Just before each Edit, Write or NotebookEdit, and around each Bash command, it saves the file contents into a **private shadow git repository** under `~/.changetrail`. Your project's `.git` is never touched. Per chat, it remembers each file's content from just before Claude first touched it (the baseline). The chat's diff is **baseline → the file now**.

The recorder always exits successfully and prints nothing, so it can never block Claude.

## Review modes

| Mode                      | What opening a file does                                                                                                                                                                                                                                          |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Inline diff** (default) | Opens a one-column diff: removed lines in red, added lines in green, `✓ Accept \| ✕ Reject` above each change. Accepted changes disappear live. ChangeTrail asks once before turning on the two diff settings this needs, and restores them when you switch back. |
| **Highlights**            | Opens the file normally. Added and changed lines get a green background, removed lines get a red marker (hover to see them), and Accept/Reject appear above each change.                                                                                          |

The **Review** card at the top of the ChangeTrail sidebar sums up the chat (`N files changed +A −R`), lists each file with its line counts (hover a row for Accept / Reject), and has **Reject all** and **Accept all**. Accept file, Reject file and previous/next change are also in the editor title bar.

Toggle with **ChangeTrail: Toggle highlights / inline diff** or the editor title button.

## Keyboard

All shortcuts start with the chord `Ctrl+;` (`Cmd+;` on macOS):

| Then                  | Action                                   |
| --------------------- | ---------------------------------------- |
| `Y` / `N`             | Accept / reject the change at the cursor |
| `Shift+Y` / `Shift+N` | Accept / reject the file                 |
| `J` / `K`             | Next / previous change (across files)    |
| `W`                   | Walkthrough                              |

## Settings

| Setting                                | Default            |                                                                                                      |
| -------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- |
| `changetrail.reviewMode`               | `inlineDiff`       | `inlineDiff` or `highlights`                                                                         |
| `changetrail.autoFollowActiveChat`     | `true`             | Follow the most recently active chat unless one is pinned                                            |
| `changetrail.groupBy`                  | `turn`             | `turn`, `folder` or `flat`                                                                           |
| `changetrail.hideFormatting`           | `true`             | Collapse formatter-only (prettier, cargo fmt…) and generated files into their own groups             |
| `changetrail.treatMyEditsAsReviewed`   | `true`             | Your own edits to a chat's files are not listed as pending                                           |
| `changetrail.treatCommittedAsReviewed` | `true`             | Files you commit exactly as they are count as reviewed (commits made while Claude works are ignored) |
| `changetrail.stageChanges`             | `ask`              | What Stage chat / Commit chat put in the index: `ask`, `all` or `accepted`                           |
| `changetrail.askWhyOnReject`           | `true`             | After a reject, optionally ask why (sent to Claude when reject notes are on)                         |
| `changetrail.autoAdvance`              | `true`             | Jump to the next change after Accept/Reject                                                          |
| `changetrail.secretGlobs`              | `.env`, `*.pem`, … | Content is never stored (files are still listed)                                                     |
| `changetrail.maxFileSizeMB`            | `5`                | Larger files are listed without content                                                              |
| `changetrail.retentionDays`            | `30`               | Recorded chats older than this are deleted                                                           |
| `changetrail.injectRejectNotes`        | `false`            | On your next prompt, tell Claude which changes you rejected so it does not re-apply them             |
| `changetrail.storePrompts`             | `true`             | Store prompts (truncated) to label turns                                                             |
| `changetrail.quickDiff`                | `false`            | Also show chat changes in the gutter through SCM quick diff                                          |

## Privacy

Everything stays on your machine in `~/.changetrail` (directories `0700`, files `0600`). There is no network access and no telemetry. Secret files (`.env*`, keys) are listed but their content is never stored. Recorded chats are deleted after 30 days.

## Troubleshooting

- **Nothing shows up.** Run **ChangeTrail: Doctor**. In Claude Code, `/hooks` shows whether the recorder hooks are registered. Hooks load when a chat starts, so start a new chat after installing.
- **"node not found."** Editors launched from the Dock have a minimal `PATH`. Install recorder writes an absolute path to `node`; Doctor shows which one is used.
- **A chat edited a file you were also editing.** Your edits are kept separate (they appear as _You_ in the change chips). "Reject file" undoes only Claude's changes still to review, so your edits stay. Only a file with nothing accepted and none of your edits is restored whole, to its exact bytes from before the chat.
- **Limits.** Changes made by a command running in the background after it returned, and edits you type while a long Bash command runs, are attributed to that command.
