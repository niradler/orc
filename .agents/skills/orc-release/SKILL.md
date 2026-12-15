---
name: orc-release
description: Publish ORC and upgrade explicitly authorized installations using the canonical release workflow.
---

# ORC release

Follow [the release protocol](../../../docs/development/releases.md) and the current
`.claude/docs/releases.md` handoff. Inspect the source, checkpoint, installed versions
and public release state before changing anything.

## Private installation profile

Machine-specific inventory and rollout instructions belong in the ignored `LOCAL.md`
beside this file. For a dedicated worktree, read the primary checkout's profile when
one exists. A missing profile is not authorization to guess a deployment target.

Never commit the private profile, host inventories, network addresses, credential
lookup labels, credentials, private keys, workspace data or recovery copies. Use
existing secure configuration and environment references; never literal secrets in
arguments, logs, screenshots, commits or PR text. An ignore rule does not erase history.

## Scope and preparation

- Publication, desktop upgrades and remote rollouts each need user authorization.
  Reuse authorization already given in the session; ask only about missing scope.
- A release authorizes its release tag and normal PR bookkeeping. A direct master
  push still requires fresh explicit consent. Never force-push or rewrite remote history.
- Use one dedicated release worktree and a clean committed source. Keep workspace
  versions aligned. Preserve active checkpoints and the prepared npm tarball.
- Run the normal prepublication gate unless the user explicitly supplies green
  evidence or directs release-first publication with testing in parallel. Record a
  waiver separately from passing results; never describe waived checks as green.

## Publish and verify

Use `bun run release --yes`, or `bun run release --resume --yes` for an unfinished
checkpoint at its original commit and host. The canonical workflow owns installer
builds, package checks, immutable artifact checksums, registry publication, runtime
checks, installation and the managed release verification summary.

Never clear a checkpoint, invent stage completion, bump again over an unfinished
release, or resubmit an accepted/uncertain npm publication. Poll public metadata and
tarball checksums, then resume verification. Preserve authored release notes and the
managed verification block.

## Fast release (release-first, parallel verification)

When Nir asks for a fast release, or directs publication with tests and sanity in
parallel, that is the explicit release-first waiver. Run this workflow instead of
the blocking gate, and record the waiver separately from any passing results:

1. Reuse the dedicated release worktree at the latest `origin/master`
   (`git checkout --detach <sha>`; `git reset` has no `--detach`). Adapt the
   existing `.orc/hand-bump.mjs` and `.orc/seed-state.mjs` helpers to the new
   version, updating their version guards; never run them unchanged. Commit the
   pure bump, then seed the checkpoint with `completed: ["checks", "bump"]` and a
   `checks_waiver` field quoting the user's instruction.
2. Push the annotated tag once with `git push --no-verify origin refs/tags/vX`.
   The release tool's `run()` strips `GIT_*` through `gateEnv`, so an environment
   hooks waiver never reaches its internal tag push, and the pre-push `ci:pr` on
   a bump commit runs the whole suite and contends with the parallel tests. The
   tool's own tag step then verifies the tag target and its push is a no-op.
3. Launch `bun run release --resume --yes` hidden with a dedicated log. In
   parallel, at the same commit in separate clean checkouts (`bun install`
   first): `bun run ci:full` in one, and `@sanity`
   (`bun packages/web/scripts/run-e2e.ts --grep @sanity`) in another. Strip
   `ORC_API_SECRET` and `GIT_*` from the launcher environment.
4. The github stage publishes with `--generate-notes`; apply the authored
   `RELEASE_NOTES.md` with `gh release edit vX --notes-file RELEASE_NOTES.md`
   before the final verify stage appends the managed verification block.
5. npm registry lag is normal: poll public metadata and the checkpointed
   checksum; if the tool's wait times out, `--resume --yes`. Never resubmit an
   accepted archive.
6. Record the parallel suite results and the waiver in the handoff. A waived
   gate is not a green gate; a product defect found by the parallel suites is a
   follow-up PR, never a silent republication of the immutable version.

## Authorized installation upgrades

Use the private profile for actual targets and credentials. Before stopping a service,
check current work and make a verified recovery backup. Test migrations on copied data.
Preserve deployment configuration, identity and authentication, then verify version,
health, rejected anonymous access, authenticated access, assets and data integrity.
Compare backend readiness with its pre-upgrade baseline.

If the control connection runs in the service being replaced, launch the operation
through a detached host worker and confirm recovery through an independent connection.
Do not expose private recovery metadata in public release notes.

## Post-release resource cleanup

After verification completes, retire the build intermediates; do not accumulate
them per release:

- Delete this run's verification containers and the local release-candidate
  images once the published artifacts are verified. The registry image, tag and
  checksummed archives are the durable release record; local candidate images
  are rebuildable intermediates, not evidence.
- Retire the previous version's candidate images and verification containers at
  the same time. Keep at most the latest verified local image, and only when the
  private profile needs an offline rollback; record any such retention in the
  handoff.
- Prune the release builder's build cache after every release
  (`docker buildx prune --builder <name> -f`). It regenerates on the next build,
  grows tens of GB per release, and is invisible to `docker system df`.
- Reclaim dangling `<none>` layers left by repeated release builds with
  `docker image prune -f`, and unused release volumes with `docker volume prune -f`.
- Deleting data inside a WSL2/Docker virtual disk does not return host space by
  itself. After a large purge, compact the VHDX: trim or bounded zero-fill the
  guest free space, stop the VM (`wsl --shutdown`), then `Optimize-VHD -Mode Full`.
  Bound any zero-fill file to the recently freed size so the disk cannot balloon.

## Finish and lessons

Get version bookkeeping onto master through a PR and merge it as soon as the release
is published and verified; Nir gave standing approval for release-bookkeeping merges
on 2026-12-15. Every other PR still needs explicit per-PR approval. Record verification
and remaining issues in the local handoff, and respect the user's cleanup and shutdown
instructions. Do not delete recovery material without the required authorization.

Keep reusable, machine-independent lessons here; put installation details only in
`LOCAL.md`:

- Normalize remote shell scripts to LF before transfer. CRLF can turn a checksum
  filename into an unintended name with a trailing carriage return.
- Compare effective container settings. Bind ordering and null versus empty DNS
  lists can be neutral serialization differences; still compare actual mounts,
  environment, command, network and security settings strictly.
- Align the browser suite deadline with the outer runner budget, retaining per-test
  timeouts and allowing time for cleanup.
- Version bumps go through `bun scripts/bump-version.ts <version>` (the same code the
  release tool's bump stage runs); never edit manifest versions one by one. When master
  has moved under a bookkeeping branch (for example a scope rename), merge origin/master
  in, take master's side wholesale for conflicted manifests and the lockfile, then re-run
  the bump script instead of hand-fixing versions.
- npm publication can fail with EOTP even when `npm whoami` passes: account-level
  2FA then requires an OTP for every publish. A bypass-2FA granular token avoids
  this until npm ends bypass publishing (announced for Feb 2027); plan trusted
  publishing (OIDC) or a vault TOTP seed for the long term. The release child must
  actually use the intended token: `~/.npmrc` and the vault entry can differ. Run
  the release through `autho exec --map NPM_TOKEN=<ref>` with
  `NPM_CONFIG_USERCONFIG` pointing at the repo's `.orc/release.npmrc` env
  reference. After a definite auth rejection, fix the configuration and
  `--resume --yes`; an accepted archive is verified, never resubmitted.
- `Start-Process -ArgumentList` splits arguments that contain spaces (an
  `ENV=secret name` mapping breaks). Use a launcher `.ps1` with proper quoting.
- Quiescence guards count exited terminal records as active. Preserve each record
  via `GET /api/terminals/{id}`, then `DELETE /api/terminals/{id}` (204) before
  the backup; refuse to remove anything not exited.
- Derive expected schema additions from the source diff, then enumerate the actual
  migrated tables in the smoke before trusting the count; paired tables (for
  example a writers table beside its data table) are easy to miss.
- Docker Desktop's VHDX does not shrink after guest-side deletes. `wsl --terminate`
  alone leaves the disk attached; use `wsl --shutdown`, and expect `Optimize-VHD`
  to reclaim nothing unless guest free space was trimmed or zeroed first.
