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
lookup labels, credentials, private keys, workspace data or recovery archives. Use
existing secure configuration and environment references; never literal secrets in
arguments, logs, screenshots, commits or PR text. An ignore rule does not erase history.

## Scope and preparation

- Publication, desktop upgrades and remote rollouts each need user authorization.
  Reuse authorization already given in the session; ask only about missing scope.
- A release authorizes its release tag and normal PR bookkeeping. A direct master
  push still requires fresh explicit consent. Never force-push or rewrite remote history.
- Use one dedicated release worktree and a clean committed source. Keep workspace
  versions aligned. Preserve active checkpoints and the prepared npm archive.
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
archive checksums, then resume verification. Preserve authored release notes and the
managed verification block.

## Authorized installation upgrades

Use the private profile for actual targets and credentials. Before stopping a service,
check current work and make a verified recovery backup. Test migrations on copied data.
Preserve deployment configuration, identity and authentication, then verify version,
health, rejected anonymous access, authenticated access, assets and data integrity.
Compare backend readiness with its pre-upgrade baseline.

If the control connection runs in the service being replaced, launch the operation
through a detached host worker and confirm recovery through an independent connection.
Do not expose private recovery metadata in public release notes.

## Finish and lessons

Get version bookkeeping onto master through a PR, record verification and remaining
issues in the local handoff, and respect the user's cleanup and shutdown instructions.
Do not delete recovery material without the required authorization.

Keep reusable, machine-independent lessons here; put installation details only in
`LOCAL.md`:

- Normalize remote shell scripts to LF before transfer. CRLF can turn a checksum
  filename into an unintended name with a trailing carriage return.
- Compare effective container settings. Bind ordering and null versus empty DNS
  lists can be neutral serialization differences; still compare actual mounts,
  environment, command, network and security settings strictly.
- Align the browser suite deadline with the outer runner budget, retaining per-test
  timeouts and allowing time for cleanup.
