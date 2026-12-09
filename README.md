# ChangeTrail

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/changetrail.changetrail?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=changetrail.changetrail)
[![Open VSX](https://img.shields.io/open-vsx/v/changetrail/changetrail?label=Open%20VSX)](https://open-vsx.org/extension/changetrail/changetrail)
[![GitHub](https://img.shields.io/github/stars/Arpitpatidar00/changetrail?style=social)](https://github.com/Arpitpatidar00/changetrail)

Per-chat change review for Claude Code. For every chat, see exactly what it changed, grouped by prompt, and accept or reject it inline in VS Code, Antigravity, Cursor and VSCodium.

![ChangeTrail: review a Claude Code chat's changes, accept or reject inline](docs/assets/demo.gif)

## Install

- **VS Code:** [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=changetrail.changetrail), or search **ChangeTrail** in Extensions.
- **Antigravity, Cursor, VSCodium:** [Open VSX](https://open-vsx.org/extension/changetrail/changetrail), or search **ChangeTrail** in Extensions.
- Then run **ChangeTrail: Install recorder** and start a Claude Code chat. The [user guide](packages/vscode/README.md) has the details.

```
Claude Code ──hooks──▶ recorder (plugin) ──▶ ~/.changetrail store (shadow git + events) ──▶ VS Code extension · changetrail CLI
```

- **Recorder** (`plugin/`): a Claude Code plugin. One short Node process per hook event stores file contents in a private shadow git repo. It never blocks Claude, prints nothing, and never writes to your project's `.git`.
- **CLI** (`changetrail`): `sessions`, `files`, `diff`, `log`, `export --md`, `doctor`, `pause`/`resume`, `gc`.
- **Extension** (`packages/vscode`): Sessions, Changes, Timeline and Tasks views; highlights + CodeLens + hover; inline diff; walkthrough; provenance; "Claude chat" Source Control with stage/commit of only this chat; Markdown export; Ask Claude.

See [`packages/vscode/README.md`](packages/vscode/README.md) for the user guide, [`docs/PLAN.md`](docs/PLAN.md) for the plan, [`docs/ADR-001-architecture.md`](docs/ADR-001-architecture.md) for the decisions and Phase 0 findings, and [`docs/perf-baseline.md`](docs/perf-baseline.md) for the numbers.

## Try it locally

```bash
pnpm install
pnpm build                                   # plugin/dist/recorder.cjs, CLI, extension

# 1. Record: load the plugin for one Claude Code session…
claude --plugin-dir ./plugin
#    …or install it for every session:
#    /plugin marketplace add Arpitpatidar00/changetrail   (or a local path)
#    /plugin install changetrail@changetrail

# 2. Look from the terminal (in the project you chatted in)
node packages/cli/dist/changetrail.cjs files
node packages/cli/dist/changetrail.cjs log

# 3. Review in VS Code
pnpm package:vsix
code --install-extension dist/changetrail-0.4.1.vsix
```

## Layout

```
packages/core       store, schema, lock, shadow git, diff/hunks, provenance, patch, staging
packages/recorder   hook entry → bundled plugin/dist/recorder.cjs (zero runtime deps)
packages/cli        changetrail sessions|files|diff|log|export|doctor
packages/vscode     the extension (views, editor review, SCM, walkthrough, setup)
plugin/             .claude-plugin/plugin.json · hooks/hooks.json · dist/recorder.cjs
.claude-plugin/     marketplace.json (enables /plugin marketplace add)
fixtures/           real hook payloads per Claude Code version (redacted)
scripts/            build.mjs (esbuild) · bench.mjs (hook latency on a real repo)
docs/               PLAN · ADR-001 · perf-baseline
```

## Development

```bash
pnpm typecheck          # strict TS, all packages
pnpm lint               # oxlint
pnpm test               # vitest: core units, recorder scenarios S1–S19, fixture replay
pnpm test:integration   # real VS Code (@vscode/test-electron): review flows end to end
pnpm bench <repo>       # recorder latency against a real project
```

The recorder is covered three ways:

1. **Scenario tests** (`packages/recorder/src/scenarios.test.ts`) drive the real recorder around real file effects in temp repos: S1–S19 plus idempotency, drift, rename, secrets, CRLF/BOM, non-git folders and crash recovery.
2. **Fixture replay** (`fixtures.test.ts`) feeds the payloads captured from Claude Code 2.1.308 through the recorder, so field-name changes in a new Claude Code release fail CI. Add a folder per version.
3. **A real `claude -p` run** with `--plugin-dir ./plugin` (see `docs/perf-baseline.md`).

### Design rules

See [`CLAUDE.md`](CLAUDE.md). In short: hooks always exit 0 and print nothing; the recorder is one dependency-free file; every git call uses the shadow `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE`; check hook fields against `fixtures/`; stable VS Code APIs only; Reject is byte-exact.

## Release

Tag → CI (lint, typecheck, unit + scenario tests on macOS/Linux/Windows, integration on macOS) → `vsce package` → publish to the VS Code Marketplace and Open VSX → bump the plugin version in `.claude-plugin/marketplace.json`. See `.github/workflows/`.
