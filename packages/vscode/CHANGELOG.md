# Changelog

## 0.1.0 (unreleased)

First pre-release.

- Recorder plugin for Claude Code: captures Edit, Write, NotebookEdit and Bash changes per chat into a private local store (shadow git). Never writes to your project's `.git`, never blocks Claude.
- `chatdiff` CLI: `sessions`, `files`, `diff`, `log`, `export --md`, `doctor`, `pause`/`resume`, `gc`.
- VS Code extension: Sessions, Changes, Timeline and Tasks views; inline review with highlights, CodeLens and hover; one-column inline diff mode; Accept/Reject per change, file and chat; walkthrough; provenance chips; Source Control "Claude chat" with stage/commit of only this chat's changes; Markdown export; Ask Claude; Doctor.
