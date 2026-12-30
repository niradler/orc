---

name: orc-build
description: Execute end-to-end feature and bugfix development in ORC — repo structure, code craft, private local reference research, scoped verification, and pull request creation. Use when implementing features, fixing bugs, verifying changes, or opening pull requests in the ORC repository.
---

# ORC build workflow

One continuous builder lifecycle from issue to merge-ready pull request. Keep each rule in one place and load the companion reference only for the phase you are in.

## SDLC checkpoints

Follow [Delivery and approvals](../../../AGENTS.md#delivery-and-approvals) and track progress.

```text
- [ ] 1. Explore & align (issue, callers, optional local ./.examples/ comparison, blockers/trade-offs)
- [ ] 2. Isolate (dedicated worktree under .orc/worktrees/<name> off origin/master)
- [ ] 3. Implement (code-craft.md; also load orc-ui if touching packages/web/)
- [ ] 4. Verify (verify.md: targeted tests -> ci:changed -> ci:pr)
- [ ] 5. Capture and inspect local desktop and phone evidence for UI changes.
- [ ] 6. Run PR preflight, push the feature branch through the gate, open or update a ready PR, verify its head and return its link.
- [ ] 7. Attach inspected local demo screenshots directly to the PR without asking. Separate image uploads require approval. Track pending visual signoff separately.
```

### 1. Explore and align

**Reuse comes first. Chat is the primary control surface.** Trace the user's request through Assistant chat, ordinary session tools, existing services and persisted state. Try the existing path and identify the exact missing capability before designing changes. Use inventory profiles, `session_start` and `session_send` for delegation, flows for repeatable orchestration, and project knowledge for recall. Get explicit direction before introducing another screen, control, API family or store for an existing workflow.

Treat the approved HLD and later user corrections as the scope. For each requirement, record the existing mechanism, intended change, acceptance scenario and evidence. Flag deviations before implementation. A broad issue or competitor comparison does not expand scope.

- Read the issue and trace every affected caller, schema, route, and test before editing.
- When comparing architectures, interaction models, or edge cases, you may inspect local reference projects in `./.examples/` (see [code-craft.md](code-craft.md#private-local-references-examples) for the strict zero-leak rule).
- If you hit a blocker, a real design trade-off, or missing approval for creating/deleting files, stop and surface concise options to the user before writing code.

### 2. Isolate the workspace

Create one dedicated worktree in an allowed location off an up-to-date `origin/master`:

```bash
git fetch origin master
git worktree add -b <type>/<short-name> .orc/worktrees/<name> origin/master
```

Allowed worktree roots: `.orc/worktrees/<name>`, `.claude/worktrees/<name>`, or `~/.codex/worktrees/`. Never create worktrees beside the repo, under `.worktrees/`, or under `.claude/checkouts/`.

### 3. Implement cleanly

Use typed factories to register new handlers and shared enums for closed sets of values. Follow [code-craft.md](code-craft.md) for package boundaries, Zod/DB/SDK contracts, docs-over-comments, and code quality. If your change touches `packages/web/`, also follow the `orc-ui` skill from the start so desktop, phone, and `DESIGN.md` rules are built in rather than retrofitted.

### 4. Verify before push

Drive the product as a user following [the user testing procedure](verify.md#user-testing). Record what the user actually saw, what the system did, and anything missing. Reconcile the final diff and test evidence against the HLD and latest direction before calling the work ready.

Follow [verify.md](verify.md):
- Iterate fast with single-file tests and `bun run ci:changed` (no browser).
- Run `bun run ci:pr` as the merge gate (`ci:full` is pre-release only, never a merge gate).
- Apply the documentation rule in [AGENTS.md](../../../AGENTS.md#documentation). Leave accurate instructions unchanged. Follow the tour refresh rules for featured surfaces and run `bun run docs:build` for documentation changes.

### 5. Ship the pull request

Run the preflight script before pushing or opening the PR:

```bash
bash .agents/skills/orc-build/scripts/pr-preflight.sh
```

Then follow [pr-checklist.md](pr-checklist.md) for commit hygiene, PR title/body format, and attaching evidence or screenshots in PR comments.

## References and companion skills

- [code-craft.md](code-craft.md) — package boundaries, contracts, docs over comments, private `./.examples/` rules
- [verify.md](verify.md) — what gets a test, test ladder, CI scoping, Playwright E2E, server binding, teardown hygiene
- [pr-checklist.md](pr-checklist.md) — PR template, branch rules, docs and SDK sync
- `orc-ui` — web design system, shared components, and visual signoff before merge
- `orc-code-review` — independent review protocol (never self-approve)
- `orc-maintenance` — post-merge worktree cleanup, disk upkeep, orphan screenshot audit, docs deploy

## Keep this skill true

When a verification command, path rule, or workflow trap changes, update this skill or its references in a follow-up PR so future runs do not repeat the mistake.
