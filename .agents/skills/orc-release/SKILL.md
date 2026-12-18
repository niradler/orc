---
name: orc-release
description: Publish ORC and upgrade explicitly authorized installations using the canonical release workflow.
---

# ORC release

Follow [the release protocol](../../../docs/development/releases.md) and the current
`.claude/docs/releases.md` handoff. Inspect source, checkpoint, installed versions and
public release state before changing anything.

## Rules

- Publication, desktop upgrades and remote rollouts each need user authorization;
  reuse session authorization, ask only about missing scope. A release authorizes its
  tag and bookkeeping PR; a direct master push needs fresh consent. Never force-push
  or rewrite remote history.
- Machine-specific inventory and credentials live only in the ignored `LOCAL.md`
  (dedicated worktrees read the primary checkout's profile). Never commit it or any
  secret, host inventory, address or recovery copy; use secure env references, never
  literal secrets. A missing profile is not authorization to guess a target.
- One dedicated release worktree, clean committed source; preserve active checkpoints
  and the prepared npm tarball. Run the normal gate unless the user supplies green
  evidence or directs release-first; record waivers separately, never call them green.

## Publish and verify

`bun run release --yes`, or `--resume --yes` at the original commit/host for an
unfinished checkpoint. The tool owns builds, checksums, publication, installation and
the managed verification summary. Bumps go through `bun scripts/bump-version.ts
<version>` (shared with the tool's bump stage); never edit manifests one by one.

Never clear a checkpoint, invent stage completion, bump over an unfinished release, or
resubmit an accepted/uncertain npm archive; poll public metadata and checksums, then
resume. The GitHub release body is the canonical notes record: apply authored notes
from a scratch file with `gh release edit --notes-file` (never commit a notes file),
and preserve them plus the managed verification block.

## Fast release (explicit release-first waiver)

1. Detach the release worktree at latest origin/master (`git checkout --detach`;
   `git reset` has no `--detach`). Bump with the script; adapt `.orc/seed-state.mjs`
   (update its version guard) to seed `completed: ["checks", "bump"]` plus a
   `checks_waiver` quoting the user.
2. Push the tag once: `git push --no-verify origin refs/tags/vX`. The tool strips
   `GIT_*` via gateEnv, so env waivers never reach its internal tag push; its own tag
   step verifies the target and no-ops.
3. Run `--resume --yes` hidden with a dedicated log; in parallel clean checkouts at
   the same commit (`bun install` first) run `ci:full` and `@sanity`. Strip
   `ORC_API_SECRET` and `GIT_*` from launchers.
4. Apply authored notes from scratch before the verify stage appends the managed
   block. npm registry lag is normal: poll, then `--resume --yes`; never resubmit.
5. Record parallel results and the waiver in the handoff. Defects found in parallel
   are follow-up PRs, never silent republication of the immutable version.

## Installation upgrades

Use the private profile. Check current work, take a verified recovery backup, test
migrations on copied data. Preserve config, identity and auth; verify version, health,
anonymous 401, authenticated 200, assets, data integrity and backend readiness against
baseline. If the control connection lives in the replaced service, run via a detached
host worker and confirm recovery independently. No private recovery metadata in public
notes.

## Post-release cleanup

The registry image, tag and checksummed archives are the durable record; local
candidates are rebuildable intermediates. Delete this run's and the previous version's
candidate images and verification containers (keep at most the latest verified local
image for profile offline rollback, recorded in the handoff). Prune the release builder
cache (`docker buildx prune --builder <name> -f`; invisible to `docker system df`),
dangling layers (`docker image prune -f`) and unused volumes. Guest deletes do not
shrink a WSL/Docker VHDX: `fstrim` or bounded zero-fill, `wsl --shutdown` (`terminate`
leaves the disk attached), `Optimize-VHD -Mode Full`; bound zero-fill to the freed size.

## Finish

Merge the bookkeeping PR as soon as the release is published and verified (Nir's
standing approval, 2026-12-15); every other PR needs explicit per-PR approval. If
master moved, merge origin/master, take master's side wholesale for conflicted
manifests/lockfile, re-run the bump script. Record verification and remaining issues
in the handoff; respect cleanup/shutdown instructions; never delete recovery material
without authorization.

## Lessons

- npm EOTP despite `whoami` OK: account 2FA wants an OTP per publish. Use the vault
  bypass-2FA token via `autho exec --map NPM_TOKEN=<ref>` with
  `NPM_CONFIG_USERCONFIG` at `.orc/release.npmrc` (`~/.npmrc` may differ). Bypass ends
  Feb 2027: plan OIDC or a vault TOTP seed. Auth rejection: fix config, `--resume`.
- Quiescence counts exited terminals as active: preserve via GET, then DELETE (204);
  never remove non-exited records.
- Enumerate actual migrated tables in the smoke against the source diff; paired
  tables (writers beside data) are easy to miss.
- Compare effective container settings strictly (mounts, env, command, network,
  security); bind order and null-vs-empty DNS can be neutral serialization.
- LF-normalize remote scripts; CRLF corrupts checksum filenames.
- Align the browser suite deadline with the outer runner budget; keep per-test timeouts.
- `Start-Process -ArgumentList` splits spaced args; use a quoted launcher `.ps1`.
