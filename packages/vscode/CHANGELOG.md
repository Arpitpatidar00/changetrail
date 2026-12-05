# Changelog

## 0.1.1

- Fix: chats were not recorded when a `package.json` with `"type": "module"` sat above the recorder (for example in your home folder). Node loaded the CommonJS recorder as an ES module and every hook crashed before it could log. The recorder now ships as `recorder.cjs`, and the extension moves an existing **Install recorder** setup to it on startup (settings.json is backed up first).
- Doctor (extension and `chatdiff doctor`) now runs each registered recorder, so a recorder that cannot load is reported instead of failing silently.

## 0.1.0

First pre-release.

- Recorder plugin for Claude Code: captures Edit, Write, NotebookEdit and Bash changes per chat into a private local store (shadow git). Never writes to your project's `.git`, never blocks Claude.
- `chatdiff` CLI: `sessions`, `files`, `diff`, `log`, `export --md`, `doctor`, `pause`/`resume`, `gc`.
- VS Code extension: Sessions, Changes, Timeline and Tasks views; inline review with highlights, CodeLens and hover; one-column inline diff mode; Accept/Reject per change, file and chat; walkthrough; provenance chips; Source Control "Claude chat" with stage/commit of only this chat's changes; Markdown export; Ask Claude; Doctor.
