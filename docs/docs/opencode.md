# OpenCode

Install `@orcai/opencode` to run ORC rules through OpenCode's native plugin hooks. ORC-managed OpenCode sessions receive a session-scoped plugin configuration automatically.

## Install for OpenCode sessions

Use OpenCode 2.x and ensure `orc` is on `PATH`. Add the plugin to project `opencode.json` or `~/.config/opencode/opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@orcai/opencode"]
}
```

Rules are enabled by default. Activate workspace policies from **Rules** or with `orc rules activate`. No separate hook installation is needed.

## Configure the plugin

Pass options through the plugin entry when using a custom ORC executable, endpoint or secret variable:

```jsonc
{
  "plugins": [{
    "package": "@orcai/opencode",
    "options": {
      "command": "orc",
      "rules": true,
      "timeoutMs": 30000,
      "apiBase": "http://127.0.0.1:7700",
      "secretEnv": "ORC_API_SECRET"
    }
  }]
}
```

| Key | Default | Purpose |
| --- | --- | --- |
| `command` | `ORC_COMMAND` or `orc` | ORC executable for rule hooks |
| `rules` | `true` | Set `false` to load without enforcement |
| `timeoutMs` | `30000` | Minimum blocking hook timeout; ask-user rules may wait longer |
| `apiBase` | `ORC_API_BASE` or unset | ORC origin for plan and hook actions |
| `secretEnv` | `ORC_API_SECRET` | Environment variable holding the API secret |

Keep credentials in the environment, not in `opencode.json`. Session identity is forwarded so rule decisions and writes are attributed to the session.

## Understand rule behavior

The plugin checks tool calls, prompts, compaction and available idle events. A matching rule may block work, add guidance, rewrite input or trigger automation. Rules are evaluated against the local ORC database.

| OpenCode hook | ORC phase | Behavior |
| --- | --- | --- |
| `tool execute.before` | `pre_tool` | Block, rewrite input or add context |
| `tool execute.after` | `post_tool` | Observe results, add context or trigger automation |
| `session prompt` | `prompt_submit` | Block prompt or add context |
| `session compaction` | `pre_compact` | Run pre-compaction rules and automation |
| `session context` | — | Deliver queued rule context |
| `experimental.idle` | — | Deliver queued context before idle when supported |

Blocking hook failures reject the action; observation failures do not. If ORC is offline, blocking rules still run against the local database. Hooks are not an operating-system sandbox. See [Agent rules](./agent-rules.md).

## Use OpenCode in ORC chat

OpenCode 2.x sessions support the following chat features:

| Action | Result |
| --- | --- |
| Choose **Compact context** or send `/compact` | Compacts the session context, shows progress and errors in the chat, and keeps the summary in the session transcript. |
| Open the slash-command menu | Lists OpenCode commands and skills, plus the built-in `/compact` command. |
| Continue a saved session | Resumes in the original folder, including when the session moved to another folder. |
| Delegate work to subagents | Streams child-session activity inline as subagent blocks. |

Earlier OpenCode 2.x versions keep working, with fallbacks for compaction markers, session loading and child-session updates.

## Add ORC tools and find sessions

The plugin enforces rules but does not add MCP tools. Configure the ORC MCP server separately to use context, memories, skills and tasks. See [Connect agents](./connect-agents.md). OpenCode session history appears in ORC's Chat session list; see [Live agent sessions](./live-sessions.md).

If an OpenCode provider removes a saved model, ORC starts the chat on OpenCode's current default model and shows a status note instead of failing the start.
