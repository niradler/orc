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
