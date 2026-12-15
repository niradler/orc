# Verification and CI runbook

Authoritative reference: [docs/development/build-and-test.md](../../../docs/development/build-and-test.md) and [docs/internal/development-reference.md](../../../docs/internal/development-reference.md).

## Test and CI ladder

Never run the entire suite while iterating. Move up the ladder as confidence grows:

| Stage                     | Command                                                                   | What it runs                                                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Single test file          | `bun --cwd packages/<name> test ./path/to.test.ts`                        | One file with that package's `bunfig.toml` preload (isolated `HOME` and `ORC_API_BASE`)                                                                      |
| Inspect CI scope          | `bun run ci:pr --plan`                                                    | Prints selected packages, affected dependent test files, and exact commands without running them                                                             |
| Fast iteration            | `bun run ci:changed`                                                      | Lint, Biome check, sequential per-package typecheck, global script tests, `knip:deps`, full suite of changed packages, reaching dependent tests (no browser) |
| **Merge gate (pre-push)** | `bun run ci:pr`                                                           | Everything in `ci:changed` plus `@sanity` Playwright flows                                                                                                   |
| Targeted Playwright spec  | `PW_SHARDS=1 bun packages/web/scripts/run-e2e.ts tests/e2e/<file>.e2e.ts` | One E2E spec in a single isolated shard                                                                                                                      |
| Docs verification         | `bun run docs:build`                                                      | Builds VitePress docs and fails on dead links                                                                                                                |
| Pre-release only          | `bun run ci:full`                                                         | All unit tests + full browser suite — **never run as a PR merge gate**                                                                                       |

### What triggers a full-repo run

Changes to `package.json`, `bun.lock`, `bunfig.toml`, `biome.json`, `Dockerfile`, `.dockerignore`, `patches/`, `scripts/ci-*`, `scripts/pre-push*`, `scripts/tsconfig*`, `.github/`, or `.githooks/` run every package.

## What gets a test

| Kind                  | Where                                                                                       | When                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User flow             | `packages/web/tests/e2e/*.e2e.ts`                                                           | Every user-visible flow; critical ones tagged `@sanity`                                                                                                                                           |
| Interface integration | API `setupTestApp` + `req`, CLI spawn, MCP tool call, agent protocol against a real fixture | Every route, command, tool or agent adapter you add or change                                                                                                                                     |
| Unit                  | Next to the code                                                                            | Only core or shared capability where a bug corrupts or loses data, breaks security, or breaks an agent: transcript/usage parsing, migrations, auth/secrets, path safety, exec host, memory guards |
- No unit tests for formatting, component markup, copy, layout, option plumbing or logic an interface test already reaches. Delete one when you touch it.
- A bug fix adds a test that fails on the old code at the highest of these levels that reaches the bug.
- Edit the existing spec for a flow before adding a new file; one spec per flow.

## User testing

For a user-facing workflow, operate the changed ORC build through the normal UI or public API. Keep automated regression checks and the user walkthrough separate in the report.

1. Use an isolated development home, database and loopback endpoint. Load the configured development secret privately. Verify the target and authentication before writing. Use demo data and the configured real provider. Keep external delivery disabled unless explicitly authorized.
2. For chat, send a natural request through Assistant chat or its normal streaming API. Let the model choose and invoke tools. Read the reply and independently inspect the requested effect, such as the receiving session, stored task, source revision or delivery receipt. A queued request alone proves no outcome.
3. Follow up in the conversation. Check a denied or ambiguous case, change the relevant state and repeat. Exercise restart, revoked access, other projects, duplicate delivery and stale citations when applicable. Check the unsafe side effect did not happen.
4. Record the tested revision, redacted request, actual response, persisted outcome and limits. Repeat affected journeys after fixes. If the provider is blocked, report that gap. Automated E2E, scripted tool calls and mocked agents cannot substitute for driving a real conversation.
5. Compare each HLD release gate with the evidence. Identify unsupported or deferred paths explicitly. Stop the disposable test instance and preserve the user's existing processes and data.

## Testing rules

- **Real behavior over mocks**: tests use real SQLite and real processes, not mocks of the unit under test. Run package tests from the package directory (`bun --cwd packages/<name> test ...`) so `bunfig.toml` preloads `scripts/test-home-isolation.ts` and `_api-isolation.ts` (a root-level `bun test` skips those preloads).
- **Node version for Pi tests**: `packages/api/src/__tests__/pi-chat.test.ts` spawns Pi under `node` from `PATH` and requires **Node.js >= 22.19**. If `pi-chat.test.ts` fails with empty models, verify `node --version` and prepend a Node >= 22.19 binary to `PATH`.
- **Clean teardown**: every test must remove its owned temporary directories and compiled binaries in `finally` / teardown hooks, including failure paths, after child processes exit.
- **Parallel by default**: package `test` scripts run `bun test --parallel` (one worker process per file). A file that cannot share the machine (real login shell, OS file-watcher timing) joins that package's serial group: `--path-ignore-patterns='<file>' && bun test <file>`.
- **Never the real instance**: resolve paths with `orcHome()` / `userHome()` from `@orcai/core/home`, never `os.homedir()` (Bun ignores `HOME` there); `scripts/test-home-isolation.test.ts` fails on any new call. Concurrent `run-e2e.ts` runs each build into their own temp dist and `test-results/<run>/`.
- **Pinned Bun**: run tests with the repo's Bun (1.4.4); an older global Bun on `PATH` changes SQLite `changes` counts and fails runner tests.
- **Known bug, fix pending**: mark its test `test.failing` (bun) or `test.fail` (Playwright) so CI stays green and flips red once fixed; remove the marker in the fix PR.
- **No retries or skips for flakes**: fix flaky tests at the race; never add retries or `.skip` to hide nondeterminism.

## Playwright E2E rules

- Specs live in `packages/web/tests/e2e/` and select elements by `data-testid` only.
- Add `@sanity` to the test or `describe` title for any new critical user flow so `ci:pr` guards it.
- Full E2E defaults to 4 isolated shards (`PW_SHARDS=4`); set `PW_SHARDS=1` for single-file or constrained-machine runs (`--grep` already runs on 1 shard unless `PW_SHARDS` is set).
- Run the sanity subset directly with:

```bash
bun packages/web/scripts/run-e2e.ts --grep @sanity
```

## Local server binding and port safety

- Bind every local dev, test, fixture, and preview server **explicitly to `127.0.0.1`** (`Bun.serve({ hostname: "127.0.0.1", ... })`, Vite `--host 127.0.0.1`). Never rely on default bind addresses or use `0.0.0.0`, `::`, or bare `--host`.
- Verify actual listener addresses after launching a local server; never request firewall/public-network approvals for local validation.
- Use source dev servers (canonical dev ports: API `7701`, web `3077`), never the global daemon (`7700`), and inspect existing listeners before starting.
