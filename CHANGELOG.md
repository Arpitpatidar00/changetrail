# Changelog

## Unreleased

- **No more duplicates in Source Control.** The "Claude chat" section lists only the files still to review. Reviewed files are no longer listed there again, since Git's own list already shows them. The commit box stays, so you can still commit just this chat.

## 0.4.1

- **Asks once to install the recorder.** On first run, if no recorder is installed and no chat has been recorded yet, ChangeTrail offers to install it (**Install recorder** / **Later**). It doesn't ask again.
- Accepting a file Claude deleted now keeps it reviewed. Before, it came back as still to review.
- Fixed: an accept could be undone, or a view show stale counts, when it overlapped with a refresh (for example, Claude writing files while you click ✓). Overlapping updates now wait for the newest state.
- The Review card wraps its counts instead of cutting them off in a narrow sidebar, and the second section is now called **Other files**.
- New Marketplace page: what ChangeTrail does for you, every feature, and a demo.

## 0.4.0

- **⚠ Needs attention.** Changes that deserve a closer look are flagged and shown first in the Review card, with a warning above the change in the editor and ⚠ in the Changes view: tests edited, skipped or stripped of assertions; checks silenced (`eslint-disable`, `@ts-ignore`, `as any`, `# type: ignore`, `noqa`); leftovers (`TODO`, `console.log`, `debugger`, "not implemented"); dependency, lockfile, CI, Docker and database-migration changes; large deletions. It reads only the diff, nothing runs.
- **Other changes during a prompt.** Files that change while a prompt runs but not through a tool call Claude Code reports (MCP tools, dev servers, code generators, or you editing meanwhile) are now recorded and listed under **Tn · Other changes**, to review or reject like Claude's changes. Interrupted prompts are checked when the next prompt starts.
- Update the recorder to get Other changes: it updates with the extension when installed in `~/.claude/settings.json`, or with `/plugin update` for the plugin.

## 0.3.7

- **Faster in big chats.** Each recorded step used to recompute every file in the chat; now only the files that changed are recomputed (the rest are reused). In a 150-file chat that saves roughly 175 ms of work on every step while Claude is busy.
- Reject no longer silently does nothing when the file is open in an editor that has not yet reloaded what Claude just wrote; the change is undone in the file on disk.
- **Tested on every platform.** The tests that drive a real VS Code now run on Windows and Linux as well as macOS before each release.

## 0.3.6

- **Same numbers everywhere.** The status bar, the Changes view and the Chats list now count what is left to review, like the Review card (`3 to review +12 −4`). Whole-chat totals moved to the tooltips.
- **Less noise.** Only files still to review get a badge in the Explorer and editor tabs; reviewed files no longer keep a ✓.
- **Chats list.** Every chat shows how many files it still has to review, with a colored dot, not just the open one. Right-click a chat to **Rename** it or **Delete** its recording (your project files are not touched).
- **Tell Claude why.** After ✕ Reject you can say why (optional). With reject notes on, Claude is told on your next prompt so it doesn't make the change again; the first reject offers to turn the notes on. Turn the question off with `changetrail.askWhyOnReject`.
- **Smoother commits.** Commit chat drafts the message from the chat title plus one line per prompt from Claude's summaries. Stage and Commit can remember "all changes" or "only accepted" (`changetrail.stageChanges`) instead of asking every time.

## 0.3.5

- **Reject all and Reject file keep what you accepted.** They undo only the changes still to review; changes you accepted and your own edits stay. A file with nothing accepted is still restored to its exact bytes from before the chat.
- **Accept one prompt's changes.** A file changed by several prompts is now listed under each of them in the Changes view, with that prompt's line counts. ✓ on a prompt accepts only that prompt's changes (it used to accept whole files).
- **Committed means reviewed.** A file you commit exactly as it is counts as reviewed, whether you commit with ChangeTrail or any other git tool. Commits made while Claude is working on a prompt are ignored, so Claude committing its own work does not hide it from review. Turn off with `changetrail.treatCommittedAsReviewed`.
- Lines Claude deletes are always listed for review. A pure deletion used to be credited to the line next to it, so it could be hidden as your own edit.
- A stopped prompt no longer spins forever in the Timeline: it shows as stopped when the next prompt starts or the chat ends (Claude Code does not report the end of an interrupted prompt). The CLI log marks it too.
- The Review card lists only what is left to review, with line counts for those changes only. Accepted files leave the card, and after **Accept all** it shows **All changes reviewed** with a button to open all changes.
- A new prompt in the same chat shows only its own changes; changes you already accepted stay accepted.
- Pending prompt groups no longer show two Accept buttons. The README now gives the right default for `changetrail.reviewMode` (`inlineDiff`).

## 0.3.3

- Marketplace page: install links for VS Code and Open VSX, a "Why I built this" section, and better search keywords.

## 0.3.2

- First release on the VS Code Marketplace. Releases are now published by CI from a version tag (GitHub Release, VS Code Marketplace, Open VSX).

## 0.3.1

- New icon: a trail of changes (added, removed) that ends in a check. The sidebar icon is a route that ends in a check.

## 0.3.0

- **ChatDiff is now ChangeTrail.** New extension ID `changetrail.changetrail`, commands and settings `changetrail.*`, CLI `changetrail`, Claude Code plugin `changetrail@changetrail`.
- Upgrading keeps everything: recordings move from `~/.chatdiff` to `~/.changetrail` once, and hooks registered by **Install recorder** are moved to the new recorder on startup (settings.json is backed up first). Uninstall the old ChatDiff extension; settings named `chatdiff.*` need re-setting as `changetrail.*`.
- First release on Open VSX (Antigravity, Cursor, VSCodium).

## 0.2.1

- Clicking a chat in Sessions now shows its changes (opens the Review card, with a note when the chat changed no files). Clicking the newest chat keeps following new chats instead of pinning it.
- Fixed a log warning on every change ("Provider for scheme 'chatdiff-blob' is firing event for schema 'chatdiff-base'").
- The ChatDiff log shows the running version at activation.

## 0.2.0

- **Inline review, like agent change reviews.** Files open as a one-column diff: removed lines in red, added lines in green, and a compact `✓ Accept | ✕ Reject` above each change. This is now the default (`chatdiff.reviewMode: inlineDiff`); the first time, ChatDiff asks before turning on the two VS Code diff settings it needs, and "Use highlights" keeps the previous mode.
- **Review card.** A new Review view at the top of the ChatDiff sidebar: `N files changed +A −R`, each file with its line counts (Accept / Reject per file on hover), and Reject all / Accept all.
- File-level actions (Accept file, Reject file, previous/next change) moved to the editor title bar. Original and Ask Claude are in the hover.
- Next/previous change and auto-advance stay in the inline diff.

## 0.1.1

- Fix: chats were not recorded when a `package.json` with `"type": "module"` sat above the recorder (for example in your home folder). Node loaded the CommonJS recorder as an ES module and every hook crashed before it could log. The recorder now ships as `recorder.cjs`, and the extension moves an existing **Install recorder** setup to it on startup (settings.json is backed up first).
- Doctor (extension and `chatdiff doctor`) now runs each registered recorder, so a recorder that cannot load is reported instead of failing silently.

## 0.1.0

First pre-release.

- Recorder plugin for Claude Code: captures Edit, Write, NotebookEdit and Bash changes per chat into a private local store (shadow git). Never writes to your project's `.git`, never blocks Claude.
- `chatdiff` CLI: `sessions`, `files`, `diff`, `log`, `export --md`, `doctor`, `pause`/`resume`, `gc`.
- VS Code extension: Sessions, Changes, Timeline and Tasks views; inline review with highlights, CodeLens and hover; one-column inline diff mode; Accept/Reject per change, file and chat; walkthrough; provenance chips; Source Control "Claude chat" with stage/commit of only this chat's changes; Markdown export; Ask Claude; Doctor.
