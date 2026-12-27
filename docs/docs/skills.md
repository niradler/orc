# Skills

Skills are reusable instructions that agents load when a task needs them. ORC includes `orc-platform` for operating ORC and `orc-sdlc` for engineering work on ORC-backed projects.

## Install skills in an agent

Install the repository skills with the `skills` CLI:

```sh
npx skills add niradler/orc --all
npx skills add niradler/orc --skill orc-platform orc-sdlc
npx skills add niradler/orc --all -g
```

Use `-g` for a global install. An agent connected through [MCP](./mcp.md) can discover and read ORC skills without installing local copies.

| Skill | When to use it |
| --- | --- |
| `orc-platform` | Work with ORC projects, sessions, tasks and knowledge. |
| `orc-sdlc` | Plan, implement and review changes in a connected project. |

## Review work against a plan

In chat, ask the agent to “Put the dialog and keyboard tasks in one plan.
Show me how to verify each change before I approve it. Keep the export task separate.”

With `orc-sdlc`, the agent links one [scratchpad](./desktop-and-web.md#scratchpads) to the
related tasks. Review the proposed checks and keep the agreed text with your
approval. Later edits to a pad do not establish a new agreement.

Ask “What changed from the approved plan in this PR?” The reviewer checks
the current revision, identifies deviations and links evidence for the items
in scope. Missing proof stays visible. A review does not approve a merge.

## Share a review

In chat, ask “Draft a PR comment in the working pad. What changed, what did
you verify and where should I look? Include the before and after. Don’t post.”

Review the draft in the linked pad. For a small review without a pad, the
report can hold the draft. Task updates link to the evidence. To publish,
name the PR and authorize the exact draft and commit. The agent checks the
current revision and shares only the reviewed text. A new commit needs a
fresh check. Posting a comment leaves human sign-off pending.

## Manage skills in ORC

Open **Library → Skills** to find and edit skills. Each skill has a `SKILL.md` file and may include supporting files. Use the CLI to import, validate, inspect history or export a skill:

```sh
orc skill list
orc skill validate ./my-skill
orc skill import https://github.com/owner/repo
orc skill export my-skill ./exported-skill
```

User skills live under `ORC_HOME/skills/<name>/SKILL.md` (default `~/.orc`); package skills live inside their package. Imported GitHub skills do not overwrite existing skills. Sync preserves local-only edits and pauses when upstream changes conflict.

| Limit | Value |
| --- | --- |
| Supporting files per skill | 512 |
| Size per file | 8 MiB |
| Size per skill | 16 MiB |

## Export to local agents

Use **Export to agent** in the skill actions or `orc skill export-to <target>`. Preview with `--dry-run`; use overwrite options only when you intend to replace local files.

| Agent ID | Global folder | Project folder |
| --- | --- | --- |
| `claude` | `~/.claude/skills` | `.claude/skills` |
| `codex` | `~/.codex/skills` | — |
| `agents` | `~/.agents/skills` | `.agents/skills` |
| `gemini` | `~/.gemini/skills` | `.gemini/skills` |
| `cursor` | `~/.cursor/skills` | `.cursor/skills` |
| `opencode` | `~/.config/opencode/skills` | `.opencode/skills` |

Shared profiles and portable packages are described in [Reusable agent packages](./agent-packages.md).
