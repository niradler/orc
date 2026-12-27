# Independent PR review checklist

## 1. Gate and verification truth

- [ ] PR head SHA matches the commit tested by `bun run ci:pr` (GitHub `CI` workflow or local reproduction against the exact head checkout).
- [ ] Failing-first bugfix claims actually fail before the fix commit and pass with it.
- [ ] Every acceptance criterion in the linked issue has a behavior test exercising real SQLite/processes (not mocked internals).
- [ ] No skipped tests (`.skip`), added retries to hide flakes, or loosened assertions.
- [ ] Tests run with isolated `HOME` / `ORC_API_BASE` and clean up owned temp dirs and binaries in teardown (including failure paths after children exit).

## 2. Correctness, contracts, and blast radius

- [ ] Compare existing test expectations with current user decisions. For permission changes, prove a direct child succeeds within the ceiling and self, peer, grandchild, unknown caller and excessive grants fail without mutation.
- [ ] Check platform-specific tools in discovery and direct, meta, scripted and hook calls. Switch the same conversation between desktop and web. Verify that supplying a target ID cannot grant a missing capability.
- [ ] For a retired tool, invoke the old name and verify rejection. Open old results separately to check history.
- [ ] For scheduled agents, change the prompt wording and verify the same deterministic decision, zero worker starts on idle runs and retry after failure.
- [ ] Check the agent inventory, skills catalog and actual startup instructions. Preserve user edits and verify capability claims through a real conversation.
- [ ] Traced all connected callers across `@orcai/core`, `@orcai/db`, `@orcai/agent-runtime`, `@orcai/api`, `@orcai/mcp`, `@orcai/sdk`, and `@orcai/web`.
- [ ] DB schema changes are idempotent on existing `~/.orc/orc.db` databases (safe `PRAGMA table_info` + `ALTER TABLE` or additive migration).
- [ ] API route or schema changes include regenerated `packages/sdk/src/openapi.gen.ts` (`bun run sdk:generate`).
- [ ] Local dev/test/fixture/preview servers bind explicitly to `127.0.0.1` (never `0.0.0.0`, `::`, or bare `--host`).
- [ ] Knowledge/memory/KB changes obey `docs/internal/knowledge-loop.md` (no KB content or summaries injected into startup context or runner prompts).
- [ ] Security boundaries intact: no secrets in code/logs/command args, no unvalidated paths/URLs, no unsafe shell interpolation.

## 3. Code craft, docs, and confidentiality

- [ ] No narrating inline comments. Keep design decisions and implementation details in the PR or `docs/internal/`.
- [ ] Apply [the documentation rule](../../../AGENTS.md#documentation). Flag a missing or incorrect user instruction. Also flag guide edits that only explain a fix. Accept a bug fix with no guide change when existing instructions remain accurate.
- [ ] For documentation changes, check new pages in `docs/.vitepress/config.ts` and verify `bun run docs:build` passes.
- [ ] No barrel re-exports, top-level imports respected, `bun run check` and `bun run knip:deps` clean.
- [ ] **Zero `./.examples/` leak**: no local reference project name, repo, folder, URL, or path appears anywhere in diff, commit messages, PR title/body, or PR comments.

## 4. UI and `DESIGN.md` (when `packages/web/` changed)

- [ ] Matches `DESIGN.md`: quiet unified surface, no extra card-in-card chrome or loud filled badges, hierarchy survives grayscale.
- [ ] Secondary lists default to quiet collapsed summary -> slim expanded rows -> editors on demand.
- [ ] Long guidance lives in `HelpPopover` (`<= 260` chars, `copy-budget.test.ts` green) working on hover, keyboard focus, tap, and Escape/outside dismiss.
- [ ] Phone (`< 768px`): `44px` touch targets, `16px` input text, zero horizontal overflow, same actions available without desktop-only modals.
- [ ] E2E selectors use `data-testid` only; new critical flows carry `@sanity`.
- [ ] Desktop (dark + light where relevant) and phone (`390px`) **demo-data** screenshots are attached via `gh pr comment --attach`, **never committed** to the branch.
- [ ] Any updated `docs/public/screens/` image is referenced by a docs page and captured from demo data.
- [ ] Nir's visual review of the attached screenshots is explicitly noted as the remaining human UI gate.

## 5. PR format

- [ ] PR is **ready for review** (not draft).
- [ ] Title follows `type(scope): subject`.
- [ ] Body is `<= 40` lines with applicable headings (`Why`, `What changed`, `Scope`, `Tradeoffs`, `Blast Radius`, `Verification`), links the issue (`Closes #N` / `Fixes #N`), and keeps verbose logs/screenshots in PR comments.
