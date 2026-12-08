---

name: orc-release
description: Run or resume the ORC release fast and clean, then update the local desktop install and the homelab. Use for ORC release, installation upgrade, or lab rollout requests. Self-improves after every release that hit a problem.
---

# ORC release

The goal is one uninterrupted pass: green CI, publish everywhere, local install updated,
lab updated, report. [docs/development/releases.md](../../../docs/development/releases.md)
is the authoritative protocol. This skill is the fast path plus the known traps.
Read `.claude/docs/releases.md` (last handoff) for the previous release's state.

## Fast path

1. **Preflight (2 min, all in parallel).**
   - `git fetch`. Check `git show origin/master:package.json` version against
     `npm view orc-ai version`. If master is behind npm, the last `chore: release`
     commit never landed, so push it first.
   - Check `gh auth status` and `docker info`. Check `autho status --json` shows the
     vault unlocked.
2. **Dedicated worktree.** `git worktree add --detach .orc/worktrees/release-<v> origin/master`
   then `bun install` in it. Never release from the main checkout. Reusing the previous
   release worktree is cheaper and allowed: `git -C .orc/worktrees/release-<old> fetch`,
   `git checkout --detach origin/master`, `bun install` (a no-op when deps did not move).
3. **Gate locally before tagging.** Run `bunx biome check ./packages ./scripts` and
   `bun run ci:full` with the gate overrides below. Fix failures in a PR, merge it,
   then reset the worktree to the new origin/master.
   Skip the prepublication gate only with Nir's explicit direction: either he confirms
   green evidence, or he directs publication first with testing in parallel. Record a
   release-first waiver separately from passing results; never claim waived checks passed.
   There is no `--skip-checks` flag: reproduce the bump by hand in the release
   worktree (bump every manifest, write `scripts/release-plan.json`,
   `bun install --lockfile-only`, `git commit -m "chore: release v<v>"`), write
   `.orc/release-state.json` with `completed: ["checks","bump"]`, `commit`, `target`,
   then `--resume --yes`. `validate()` only runs on a fresh start, so the suite is not
   repeated. The same waiver applies to the tag push, because a version bump makes the
   pre-push `ci:pr` treat every package as changed and run everything: skip only that
   process's hooks with `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath
   GIT_CONFIG_VALUE_0=<empty dir>` exported in the release shell. Never edit
   `core.hooksPath` in git config. If the child strips those overrides, push only the
   authorized release tag with `--no-verify`, verify its remote object/commit, then record
   the completed tag stage. Never bypass a hook without the explicit gate waiver.
4. **Release** from PowerShell, in the background, with output going to a scratchpad log.
   Export the gate overrides for the release process too — `bun run release` inherits
   the environment and otherwise runs the default four shards, which is where the
   shard stalls (#336) come from. On a contended Windows box use `PW_SHARDS=1`: two
   shards still race (random hook timeouts, session-status and fixture-count flakes).
   PowerShell strips a bare `--` before native commands, so `autho exec … -- bun …`
   dies with "Missing command after --"; put the command in a scratch `.cmd` wrapper
   and run `cmd /c wrapper.cmd`:
   `$env:PW_SHARDS="1"; $env:PW_RETRIES="1";
   $env:NPM_CONFIG_USERCONFIG="<scratch>/npmrc"; $null | cmd /c <scratch>/release.cmd`.
   The wrapper holds `autho exec --map "NPM_TOKEN=npm token" -- bun run release --yes`;
   the npmrc contains only `//registry.npmjs.org/:_authToken=${NPM_TOKEN}`.
   Watch `.orc/release-state.json` `completed[]`, because the log stays empty while
   autho buffers. Resume after a failure with `--resume --yes`.
   Accepting the npm archive without serving it ("npm publication is not public yet")
   is normal lag: poll `https://registry.npmjs.org/orc-ai/<v>` (every 20 s; the script
   itself waits only ~2.5 min and the registry can take 15) and check the returned
   `dist.shasum` equals the checkpointed `npm.shasum`, then `--resume --yes`.
   The tag push runs the `pre-push` hook. A version bump touches every `package.json`,
   so `ci:pr` treats every package as changed and runs the whole suite; any unrelated
   stale Windows test then blocks the tag. Confirm the failure is not your change,
   `git push --no-verify origin refs/tags/v<v>`, check `git ls-remote` reports the same
   tag object, mark `tag` complete in the checkpoint, `--resume --yes`, and file the
   stale test as an issue.
5. **While macOS builds, back up the lab.** Run these on `lab-z170mx`
   (sudo password: autho `homelab` via `sudo -S`). Send every remote script as a
   base64 file (`echo <b64> | base64 -d > /tmp/x.sh && bash /tmp/x.sh`), never as a
   quoted inline string — see the PowerShell trap.
   - Check quiescence first (active tasks/jobs/flows/gateway sessions/terminals
     via DB + `/api/terminals`). Stale `doing` tasks whose id+`updated_at` match
     the list already approved in the handoff are tolerated; anything new or
     changed needs Nir's approval.
   - Stop orc.
   - `tar -czf` `/srv/docker-data/orc` together with `compose.yaml` and
     `/opt/homelab/secrets/orc.env` into `/mnt/backups/orc-before-<v>-<ts>/`.
     Also copy `orc.db` there as `migration-check.db` (WAL sidecars vanish on a
     clean stop) for the rollout smoke test, tag the prior image
     `homelab-orc:before-<v>-<ts>`, and write `SHA256SUMS` plus a
     `verification.json` (stopped-window `docker events` start-audit, entry
     counts, integrity, counts baseline) into the backup dir.
   - Verify the archive from the listing: write it to a file once, then check
     membership with `grep -qxF -- ./orc.db <<<"$listing"` (herestring, never
     `printf | grep -q`). Directory entries carry a trailing slash (`./knowledge/`).
     Absent `daemon.pid`/`daemon.json`/`orc.db-wal`/`-shm` in the listing are
     expected: graceful stop removes them. Then start orc again.
   - Tell Nir not to touch orc during the window: a manual Cockpit restart mid-tar
     fails it with "file changed as we read it" and leaves orc down. Keep an `EXIT` trap
     that restarts orc (idempotent `docker start`; an `ERR` trap also fires on probe
     failures), and prove consistency by hashing the archived
     `orc.db` against `migration-check.db` (a start after the copy is harmless).
6. **Lab rollout after Docker publishes.**
   - Pull `niradler/orc:<v>@sha256:<digest>`; check `arch=amd64` and label
     `org.opencontainers.image.revision` == the release commit.
   - Smoke-test the image on a **fresh** extract of the backup's `data.tgz`
     with `daemon.pid`/`daemon.json` deleted:
     `docker run -d --network none --env-file /opt/homelab/secrets/orc.env -v <copy>:/data <image>`,
     probe via `docker exec … bun` (no egress, no open port, no Telegram
     interference). Health is **`/api/health`**. Expect: health 200 + version,
     anonymous 401, authenticated 200, dashboard+assets 200, no secret in HTML,
     `integrity_check` ok, table/tasks/FTS counts == baseline. Then delete
     container and copy.
   - Pin `tag@digest` in `/opt/homelab/stacks/orc/compose.yaml` (root-owned;
     sudo, keep a `compose.yaml.before-<v>` copy, guard that only the image
     line changes). The lab docker has **no compose plugin**: run compose
     through the `homelab-code-server` helper image with docker socket, stack
     dir and `orc.env` mounted, `--project-name orc`:
     `up -d --no-deps --no-build --pull never orc`.
   - Verify: healthy/restarts=0; in-container `/api/health` 200 + version,
     anonymous 401, authenticated 200, dashboard and assets load, skills,
     agents and knowledge counts present, integrity ok, env names and
     mounts/ports/cmd/security settings unchanged; then the public origin
     `https://orc.niradler.com/api/health` with CF Access service-token headers
     from autho `homelab-access` (username = `CF-Access-Client-Id`, value =
     `CF-Access-Client-Secret`); without them Cloudflare returns its login page.
7. **Local desktop.** The release relaunches the desktop. Confirm the `orc --version`
   of both the bundled and the user CLI.
8. **Finish.**
   - Get the release commit to master through a PR. Pushing master directly needs
     Nir's consent.
   - Keep **one** lab backup: the new verified one. Delete older
     `/mnt/backups/orc-before-*` and the stray `/srv/docker-data/orc/{backups,.orc/backups}`.
   - Update `.claude/docs/releases.md`.
   - Tell Nir: "lab ready for sanity".

Speed rules:
- Run independent steps in parallel.
- Don't wait idle on CI; do the next step instead.
- File GitHub issues for non-critical findings instead of fixing them mid-release.
- Fix only what blocks a clean release.

## Known traps (fix → prevent)

| Symptom                                                                                                          | Cause                                                                                                                                                                                                                  | Fix                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GitHub asset upload `HTTP 502: Error creating policy`                                                            | Transient GitHub Releases upload failure                                                                                                                                                                               | `--resume --yes`; uploads are idempotent (`--clobber`)                                                                                                                                                       |
| Typecheck: two drizzle copies, `shouldInlineParams`                                                              | Worktree without `node_modules` resolves the main checkout's                                                                                                                                                           | `bun install` in the worktree                                                                                                                                                                                |
| Git Bash `cd` exits 1 with an fnm error and nothing runs                                                         | fnm shell hook                                                                                                                                                                                                         | Launch from PowerShell with `Set-Location`, or use absolute paths                                                                                                                                            |
| npm step "Unexpected npm release archive"                                                                        | package.json changed under a shared checkout                                                                                                                                                                           | Dedicated worktree, then `--resume`                                                                                                                                                                          |
| npm PUT 202 and the version is not visible yet                                                                   | Registry processing lag (up to 15 min or more)                                                                                                                                                                         | `--resume` later; it won't republish                                                                                                                                                                         |
| Desktop verify timeout                                                                                           | `~/.orc/bin/orc.exe` locked by editor `orc mcp` processes                                                                                                                                                              | Ask Nir to close them, then `--resume --yes`                                                                                                                                                                 |
| Lab `docker build`/`docker compose` prints usage or not found                                                    | Lab docker CLI has no build/compose subcommands                                                                                                                                                                        | buildx plugin path for builds; `homelab-code-server` helper container with docker socket for compose                                                                                                         |
| Bump collides with an existing npm version                                                                       | Previous release commit never reached master                                                                                                                                                                           | Preflight version check (step 1)                                                                                                                                                                             |
| Fix PR's `changed` check sits queued                                                                             | Homelab runner session went stale (container replaced)                                                                                                                                                                 | Cancel the run, then `gh run rerun <id>`; check `gha-runner-pool.service` on the lab                                                                                                                         |
| mac-arm64 job `cancelled` after ~15 min with empty steps                                                         | GitHub never provisioned a macos runner; `--failed`/`--job` rerun refuse cancelled jobs                                                                                                                                | Whole-run `gh run rerun <id>`, then `--resume --yes`                                                                                                                                                         |
| Backup tar prints `socket ignored`                                                                               | SSH control sockets in `/data/.orc/ssh`                                                                                                                                                                                | Harmless; sockets don't need backing up                                                                                                                                                                      |
| Backup verify claims `orc.db` missing though the archive is fine                                                 | grep/pipefail SIGPIPE. `tar -tzf \| grep -q` kills tar; `printf '%s\n' "$listing" \| grep -qx` kills printf on the FIRST match, so a present file reads as missing                                                     | Materialize the listing once, then `grep -qxF -- ./orc.db <<<"$listing"`. Directory entries carry a trailing slash (`./knowledge/`), so match that form                                                      |
| Canonical gate fails with `connect ETIMEDOUT 127.0.0.1:<port>` in unrelated specs                                | `bun run release --yes` inherits no overrides and runs the default four shards (#336)                                                                                                                                  | Export `PW_SHARDS=2 PW_RETRIES=1` before `bun run release`; with a clean tree a failed pre-flight gate needs no resume                                                                                       |
| Remote script mangles itself, or a _later_ step of it runs early                                                 | PowerShell expands `$(...)`/backticks inside a double-quoted `ssh` argument locally, so the remote gets a broken string that can still execute its leading commands (this restarted orc inside the backup window once) | Ship scripts as files: `echo <base64> \| base64 -d > /tmp/x.sh && bash /tmp/x.sh`                                                                                                                            |
| Smoke counts are missing or `no such table: skills`                                                              | There are no `skills`/`agents` SQL tables, and the API collections are objects (`{skills:[…]}`), not arrays                                                                                                            | Count through the API: `/api/skills`, `/api/agents`, `/api/projects`, then `.skills.length` etc.                                                                                                             |
| Smoke fails only on `tables` (e.g. 90 vs 89) while every data count matches                                      | The release shipped a schema migration, so the new image creates tables the backup predates (0.1.69 added `session_sends`)                                                                                             | Confirm each extra table comes from a migration between the old tag and HEAD, then use the new table count as the schema baseline. Data counts (tasks/tasks_fts/sessions/jobs) must still equal the backup   |
| Smoke `job_runs` is lower than the backup by hundreds                                                            | The 7-day retention prune runs on smoke start                                                                                                                                                                          | Expected; compare every other count and report the delta                                                                                                                                                     |
| Recreate changes DNS/mounts that "should" be identical                                                           | The lab `compose.yaml` is the source of truth and may have been edited after the last deploy (0.1.67 shipped a DNS change from `192.168.7.20` to `192.168.7.29`)                                                       | Diff the running container against `compose.yaml` before the rollout, keep the compose diff to the image line, and report any other drift the recreate applies                                               |
| Smoke daemon exits: `daemon already running (pid N)`                                                             | Stale `daemon.pid` in reused/copied data (prior smoke was `rm -f`'d, not stopped)                                                                                                                                      | Delete `daemon.pid`/`daemon.json` from the copy; always re-extract fresh                                                                                                                                     |
| Smoke health 404 or anonymous requests return 200                                                                | Probed `/health` instead of `/api/health`; or ran without `--env-file orc.env` → open mode                                                                                                                             | Use `/api/health`; pass the env-file so auth matches prod                                                                                                                                                    |
| Public origin check returns a Cloudflare login page                                                              | `orc.niradler.com` sits behind CF Access                                                                                                                                                                               | Send `CF-Access-Client-Id`/`-Secret` from autho `homelab-access`                                                                                                                                             |
| Log stays empty during the release                                                                               | autho buffers child output                                                                                                                                                                                             | Watch `.orc/release-state.json` `completed[]`                                                                                                                                                                |
| `tar: .: file changed as we read it`, orc left down                                                              | Someone restarted orc (Cockpit) inside the stopped window                                                                                                                                                              | Restart orc from an `EXIT` trap (idempotent `docker start`); hash archived `orc.db` vs `migration-check.db` to prove the copy predates the restart; ask Nir for hands-off                                    |
| orc restarts mid-backup even though its stop was fine                                                            | `trap ... ERR` also fires on a failing _probe_, not just an abort                                                                                                                                                      | `trap ... EXIT` in the remote backup script and make the restart idempotent                                                                                                                                  |
| `pragma integrity_check` on the copied DB: `SQLITE_READONLY_DIRECTORY`                                           | The copy is WAL, so opening it writes the directory; a `chmod 644` copy in a root-owned dir cannot                                                                                                                     | Extract/copy to a writable dir (`chmod 777`), open the copy read-write                                                                                                                                       |
| Backup membership says `orc.db` or `knowledge.db` missing though both are archived                               | The tar is built with `-C /srv/docker-data orc`, so the paths are `orc/orc.db`, and the knowledge DB is `orc/.orc/knowledge.db` (there is no top-level `orc/knowledge.db`)                                             | Match the real paths (`orc/orc.db`, `orc/.orc/knowledge.db`, `orc/config.json`, `orc/secret.key`)                                                                                                            |
| `docker events --since <ISO Z> --until <ISO Z>` streams until the tool times out, or returns only `exec_*` lines | Docker parses offset-less/timestamp bounds in host local time and its history is incomplete                                                                                                                            | Don't wait on events: prove the window with `docker inspect orc --format '{{.State.StartedAt}} {{.RestartCount}}'` plus the archive-vs-`migration-check.db` hash                                             |
| Full gate fails a different random subset each run (hook timeout, `idle` vs `ended`, row counts)                 | Cross-shard load on one Windows box; per-shard failure lists look like retry passes                                                                                                                                    | `PW_SHARDS=1` for the release gate; read both shards' final lists, not just the last summary                                                                                                                 |
| Unchanged specs red after a UI wave (copy, popover geometry, dialog confirmation, exact counts)                  | Tests assert pre-wave behavior; PR CI only runs `@sanity`                                                                                                                                                              | Reproduce the failing cases in isolation, A/B against the pre-wave tag, then follow the intended behavior (HelpPopover content, outside-point geometry, dialog submit, seeded-title assertions)              |
| Backup warns `start events in window: 2`                                                                         | `docker events --filter container=orc` also matches helpers such as `orc-backup-<v>-db`, whose `create/start/die` sit in the same window                                                                               | Look at the raw event list: one `start` for `orc` plus a create/die pair for the counts container is normal. Anything else is a real restart — inspect before trusting the archive                           |
| A tool call hangs forever on `docker events`                                                                     | `--since` without `--until` streams until killed                                                                                                                                                                       | Always pass `--until`, and cap the call at a few minutes                                                                                                                                                     |
| Second sudo in one ssh call prints "Authentication required but not attempted"                                   | The single piped password line is consumed by the first `sudo -S`; the timestamp cache does not carry                                                                                                                  | `printf '%s\n' "$PASS" \| sudo -S -v` once at the top, then `sudo -n` for every call in the script                                                                                                           |
| Tag push stops in the pre-push hook on tests that have nothing to do with the release                            | A version bump changes every `package.json`, so `ci:pr` sees all packages as changed and runs the full suite                                                                                                           | Confirm the failures are pre-existing/stale, `git push --no-verify` the tag once, verify `git ls-remote` matches the local tag object, mark `tag` complete, `--resume --yes`, and file the stale test (#479) |

## Self-improvement (required)

- A full serial run also needs Playwright's suite deadline aligned with the outer process budget; leave two minutes for cleanup. Raising the outer budget alone leaves the old 30-minute suite cutoff active.
- Compose may reorder identical `HostConfig.Binds` and serialize empty `DnsOptions`/`DnsSearch` as `[]` instead of `null`. Normalize only these neutral differences; still compare actual mounts, environment, command, network and security settings, and verify config/key bytes.
- A stopped Docker Desktop engine can still allow remote manifest inspection. Check `docker info` before building; start Docker Desktop hidden with `docker desktop start --detach --timeout 60` when needed.
- Updating the desktop can close the current MCP transport. Verify the new API/auth, then use a fresh secure stdio connection through the installed CLI and inherited credential references; refresh `context` and effective guidance without changing MCP configuration.

Release traps confirmed in December 2026:
- A serial full browser run can exceed the parallel shard's 25-minute budget; keep its process budget at 50 minutes, retaining per-test timeouts. Goal fixture cleanup must use asynchronous removal so Windows can release check-process handles. Web chat file preview must keep Streamdown's safety confirmation for external links.
- Before a stopped desktop data snapshot, wait for its recorded daemon process to exit, not just for its HTTP port to close; then use SQLite's backup API to materialize committed WAL pages and verify backup hashes.
- The release validator must invoke the canonical `ci:full` gate. Running the workspace `test` scripts in parallel shares one test home across packages: MCP skill-pagination fixtures leak into API skill lists and Windows process tests time out under contention. Keep the sequential package and browser scheduling owned by `ci-local.ts`.
- Notification E2E unread counts appeared but bell pulses stayed at zero because a fixed November fixture date had expired. Keep fixture creation/expiry relative to the run; do not change product expiry checks.
- If the saved lab SSH IP times out while its public health and runner remain online, inspect the registered remote ORC connection. Its existing internal SSH configuration can read the host's current IP without disabling host-key verification. On December 8 the lab reported `192.168.31.55`; verify again before reuse.

If anything in a release failed, stalled or needed a manual workaround, do this before
reporting done:
1. Fix the root cause in code (script, gate or hook) through a PR where you can.
2. Add or update a row in **Known traps**, and adjust the fast path if a step was wrong
   or slow.
3. Keep this file short. Delete rows whose cause has been fixed in code and has not
   recurred for two releases.

Scope: a release, a desktop upgrade and a lab rollout are separate authorizations
unless Nir asked for all of them. Never infer permission for paid runners or extra
deployments.
