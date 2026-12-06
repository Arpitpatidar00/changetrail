# CLAUDE.md

ChangeTrail: per-chat change review for Claude Code. A pnpm monorepo: `packages/{core,recorder,cli,vscode}` plus `plugin/`. The plan is `docs/PLAN.md`; the decisions and measured Phase 0 facts are in `docs/ADR-001-architecture.md`.

## Commands

```bash
pnpm build              # esbuild: plugin/dist/recorder.js, packages/cli/dist/changetrail.cjs, packages/vscode/dist/extension.js
pnpm typecheck && pnpm lint && pnpm test     # must pass before "done"
pnpm test:integration   # real VS Code; run after touching packages/vscode
npx vitest run packages/recorder/src/scenarios.test.ts -t "S7"   # one scenario
```

## Rules (plan §18). Treat these as requirements.

1. Work one phase at a time; stop at that phase's "Done when" and report evidence.
2. Hooks always exit 0, never exit 2, and print nothing (except the opt-in reject-notes JSON).
3. The recorder stays a single bundled file with zero runtime dependencies (`packages/recorder` may import only `@changetrail/core` and `node:*`).
4. Never write to the project's `.git`. Every recorder git call goes through `ShadowGit` (shadow `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, inherited `GIT_*` stripped). Staging and committing (`core/stage.ts`) happen only on an explicit user action.
5. Check every hook field against `fixtures/` before using it; if a field is missing, degrade gracefully (`payload.ts` is the only parser).
6. Stable VS Code APIs only (no `enabledApiProposals`).
7. Every behaviour change comes with tests. Keep the scenario matrix green.
8. Reject must be byte-exact. Never reformat files. Lines keep their terminators (`splitLines`), BOMs are stripped for diffing and restored on write.

## Where things live

- `core/schema.ts`: the store contract (`v: 1`). Bump only with a migration; readers refuse newer versions.
- `core/fold.ts` (recorder state) and `core/view.ts` (viewer model) are pure reducers over `events.jsonl`.
- `core/diff.ts`: Myers line diff over terminator-preserving lines; `applyHunk` = Accept, `revertHunk` = Reject.
- `core/provenance.ts`: line-origin replay for author chips and "treat my edits as reviewed".
- `core/hooks.ts`: the one hook spec shared by `plugin/hooks/hooks.json` (a test enforces they match) and the settings.json fallback.
- `vscode/src/model/chatModel.ts` is the UI's single source of truth; views and editors only read from it.
