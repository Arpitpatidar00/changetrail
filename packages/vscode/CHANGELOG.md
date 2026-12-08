# Changelog

## 0.3.4

- The Review card now lists only what is left to review, with line counts for those changes only. Accepted files leave the card, and after **Accept all** it shows **All changes reviewed**. The full chat history is still in the Changes and Timeline views.
- A new prompt in the same chat no longer looks like it brings back changes you already accepted: the card shows just the new prompt's changes.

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
