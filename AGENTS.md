# ORC agent guide

ORC is a Bun/TypeScript orchestration hub. See [docs/docs/](docs/docs) for
product behavior, commands, interfaces and configuration, and
[docs/development/](docs/development) for contributing, running, building and
testing. [docs/internal/](docs/internal) holds design specs and the
[development reference](docs/internal/development-reference.md) for troubleshooting.

## ORC process access

For nontrivial work, read the relevant handoff and check `spec --help` and
`spec specs`. Select the intended ORC installation and readable project name;
call `context` first, then `skill_read` for `orc-sdlc` and follow its current
instructions. Discover supporting skills with `skill_list`. Use a registered
ORC source, an inline MCP source such as `http://localhost:7701/mcp` after
verifying the dev API, or already-connected direct MCP tools. Per-agent MCP
configuration is not required. Check the bridge and direct access before
reporting ORC unavailable; do not use cached guidance as current. Refresh after
compaction or at a new work unit. Keep credentials in secure configuration or
environment references, not command arguments. Connection does not authorize
extra agents, production changes, publication, or imply hook enforcement.

## Delivery and approvals

When the user asks to fix or implement something in ORC, carry the work through a
ready-for-review PR unless he limits the scope. For example, “fix this” includes
validating the change, committing it, pushing the feature branch through the
normal pre-push gate and opening or updating a non-draft PR against `master`.
Verify the PR head matches the tested commit and return the PR link. A local
commit alone is unfinished. Keep working through recoverable failures and record
any concrete blocker in the handoff. Investigation and review alone do not
authorize publishing changes.

For UI changes, inspect desktop and phone screenshots with synthetic demo data
locally. Open the ready PR and attach local files directly with
`gh pr comment --attach` without asking for approval. Honor explicit requests
for local review first. Get approval before uploading image files separately,
such as to a file host. Never publish real workspace data.
Obtain visual signoff before merge. Merging, releasing and deploying each require separate
direction. A direct push to `master` always requires fresh consent for that push.

## Working in this repository

- Use Bun workspaces (`bun install`), TypeScript strict/ESM, and Biome. Shared
  contracts use Zod; shared types live in `@orcai/core/types` and IDs use
  `ulid()` from `@orcai/core/ids`. Avoid barrel re-exports and comments that do
  not explain non-obvious intent.
- Define MCP input constraints in each tool's Zod schema. Use Zod field
  validators and refinements for rules about the input itself. Declare
  connection-dependent defaults next to that schema on the tool definition,
  then validate the effective arguments before dispatch. Tools that require
  an explicit project target must disable project autofill.
- Test through interfaces: user-flow e2e, then API/CLI/MCP integration. Unit tests only for
  core or shared capability (parsing, migrations, auth, path safety). What gets a test:
  [orc-build verify.md](.agents/skills/orc-build/verify.md#what-gets-a-test).
- Always use a low-cost model such as Terra, Luna or a comparable option for live
  session tests. Select it explicitly so checks do not inherit an expensive default.
  Use fixtures or catalog reads for model discovery and picker tests.
- Tests are scoped to the change; never run the whole suite while iterating.
  `bun run ci:pr` (pre-push hook and manual CI workflow) diffs against `origin/master` and runs:
  the full suite of each changed package, only the dependent-package test files whose
  imports reach a changed file, typecheck of those packages one at a time, and the `@sanity`
  browser flows (the critical paths in `packages/web/tests/e2e/sanity.e2e.ts`). Use
  `bun run ci:changed` while iterating (no browser), `bun run ci:pr --plan` to see what will
  run and why, and `bun test --cwd packages/<name> ./path/to.test.ts` for one file.
  `ci:pr` on the touched packages is the merge gate. `ci:full` (every unit plus the full
  browser suite) is a pre-release tool only; never run it for a merge. Root manifests,
  `bun.lock`, `patches/`, CI scripts, `.github/` and `.githooks/`
  run everything. A new critical flow gets a `@sanity` test; a flaky test is fixed at its
  race, never retried or skipped. Details:
  [docs/development/build-and-test.md](docs/development/build-and-test.md).
- PRs that change UI include screenshots of the changed states (desktop and phone) linked in
  the PR; use `bun run ci:changed` for a fast CI pass while iterating — `ci:pr` stays the gate.
- On Windows, run checks with shell-free `execFile`, piped output, and `windowsHide: true` on child processes. If a window appears, verify with a probe that opens no listener.
- Never force-push, not even `--force-with-lease`, and do not rewrite a pushed branch
  (no rebase of commits already on the remote). Keep master up to date by merging
  `origin/master` into the branch and pushing normally.
- Create worktrees under `.orc/worktrees/<name>`, `.claude/worktrees/<name>`,
  or the agent's native `~/.codex/worktrees/`. Do not create them beside the
  repo, under `.worktrees/`, or under `.claude/checkouts/`. The
  `.orc/rules/worktree-location.ts` rule enforces allowed locations. Remove a
  worktree you created once merged, subject to the user's deletion rules.
- Keep disk usage bounded. Reuse the active checkout and existing operational
  scripts; do not create another worktree, copied dependency tree, per-attempt
  helper, browser profile or artifact set for a retry, and always clean up the
  ones you created. Check available space before large builds. Tests must clean their owned temporary directories and
  compiled binaries in teardown, including failure paths, after children exit.
  After verified publication, retire redundant generated outputs within the user's
  cleanup authorization. Preserve active checkpoints and the bounded recovery
  points required by the release protocol; keep concise evidence instead of
  duplicate build trees, archives and logs.
- Use source dev servers, not the global daemon, for development. Canonical dev
  ports are API 7701 and web 3077; inspect existing listeners before starting.
  Bind every local development, test, fixture and preview server explicitly to
  `127.0.0.1` (including `Bun.serve({ hostname: "127.0.0.1", ... })` and Vite's
  `host`). Never rely on a server's default bind address or use `0.0.0.0`, `::`
  or `--host` without an address. Verify actual listener addresses after launch.
  Do not request Windows Firewall/public-network approval or change firewall
  rules for local validation. Public/LAN binding requires the user's explicit request.
  For port recovery, dev commands and Windows process details, see
  [docs/internal/development-reference.md](docs/internal/development-reference.md).
- Read [DESIGN.md](DESIGN.md) before web UI work. Follow its compact,
  screen-aware controls guidance: secondary lists default to a quiet
  collapsed summary, expanded items use slim rows, and editors appear on demand.
  Keep long explanations and field guidance in the shared info-icon `HelpPopover`,
  available on hover, keyboard focus and tap. Keep labels, values, concise status,
  validation errors and essential action warnings visible. This is a project-wide
  rule for new and modified UI; verify help interactions on desktop and phone.
  Review populated desktop and phone states before declaring substantial UI work done.
  Preserve its list-selection
  and bulk-action standard. Browser E2E selectors use `data-testid`; see
  [docs/internal/development-reference.md](docs/internal/development-reference.md#web-ui-e2e-tests-playwright).
- For releases or installation upgrades, follow [docs/development/releases.md](docs/development/releases.md)
  and the latest `.claude/docs/releases.md` handoff. Use the canonical release
  command; a release does not authorize a branch push. Keep workspace versions
  aligned, and keep runtime dependencies that resolve files relative to their own
  package external to the CLI bundle and declared as dependencies.
- When modifying memory, KB digest, KB comment or instruction-history code, read
  [docs/internal/knowledge-loop.md](docs/internal/knowledge-loop.md). Do not inject KB content or
  summaries into startup context or runner prompts. Use the current `orc-sdlc`
  delivery guidance for learning and session handoff.

## Documentation

Product settings belong in the Settings page and an authenticated, shared-schema
API. Use environment variables for process startup options such as API host/port,
database path and bootstrap credentials. Manual `config.json` editing is deprecated;
retain legacy reads and internal persistence compatibility without making users
edit files to configure new capabilities.

`README.md` is for users: what ORC is, install, quick start and links. Everything
else lives in `docs/`, published to https://niradler.github.io/orc/ from the
`gh-pages` branch by `bun run docs:deploy` (run it from master after a docs merge). `docs/docs/` is usage, `docs/development/` is
the short contributor section, and `docs/internal/` (design specs, verification
records) is kept in the repo but not published.

- `docs/docs/` teaches people how to use ORC. Before editing, name the user task
  and the instruction that would be missing or wrong without the change. If you
  cannot name both, leave the guide unchanged. Visibility alone is insufficient.
  A new setting needs instructions. A fix that stops empty sessions appearing
  in Recents needs a regression test and a PR explanation.
- Update the matching guide or reference in the same PR when steps, choices,
  limits, recovery instructions or a supported interface change. Verify names
  against the code. Keep design decisions and implementation details in the PR
  or `docs/internal/`.
  Write the product name as ORC. Preserve literal commands, paths and identifiers.
  Lead with a desktop action and its visible result. Keep the README text-only. Keep the
  feature index and `docs/public/llms.txt` aligned with the sidebar. Keep internals,
  timings and test evidence in PRs or internal docs. Put contracts in the reference.
  Apply the same readability check to references. Show one working example first,
  then separate choices, limits and recovery steps. Check rendered tables and anchors.
- A new page is added to the sidebar in `docs/.vitepress/config.ts`. Link pages
  relatively (`./cli.md`); `bun run docs:build` fails on dead links.
- Screenshots live in `docs/public/screens/` and are captured from a dev server
  with demo data, never from a real workspace. When changing chat, Inspector, task graphs, approvals, knowledge search or
  terminal panes, run `bun docs/refresh-tour.ts` automatically as part of the change.
  Inspect every affected still and GIF frame at page size, fix demo errors and include
  changed visuals in the PR. Ask before expanding the approved set of five.

For task flows, node outcomes and managed status, see
[docs/docs/task-flows.md](docs/docs/task-flows.md). For API and SDK changes, inspect the
current routes and regenerate SDK types when the contract changes. For validation
commands, see [development guide](docs/internal/development-reference.md).
