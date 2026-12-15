# Connect agents

Connect an agent to ORC with MCP when it needs ORC tools. Install rule hooks separately when you want ORC rules and live-session events inside the agent. MCP and hooks serve different purposes. See [Live agent sessions](./live-sessions.md) for using discovered sessions.

## Add the MCP connection

1. In ORC open **Settings → Connections → Integrations → MCP server**.
2. Select the client and copy its generated configuration. Choose a project scope if the agent should default to one project.
3. Add the snippet to that agent's configuration and restart or reload the agent.
4. Ask it to call `context` for the project. A successful response includes project context such as active tasks and memories.

The default endpoint is `http://127.0.0.1:7700/mcp`. HTTP uses a bearer secret or access token when authentication is enabled. Local stdio uses `orc mcp` and reads the secret from ORC configuration or `ORC_API_SECRET`. Create revocable tokens in **Settings → Security**. Keep credentials in secure environment configuration; do not paste them into prompts or commit them.

| Transport | Endpoint | Authentication |
| --- | --- | --- |
| Streamable HTTP | `http://127.0.0.1:7700/mcp` | `Authorization: Bearer <secret or token>` when authentication is enabled |
| stdio | `orc mcp` | `api.secret` from ORC config or `ORC_API_SECRET` |

MCP defaults to meta mode, where the client discovers tools with `tool_search` and `tool_describe`, then calls them with `tool_invoke` or batches through `tool_execute`. The project scope can be `?project=my-app` or `?projects=my-app,lib`; do not use both. Unknown project names are rejected. See [MCP](./mcp.md).

## Client setup

Prefer the generated snippet for the client. Common configuration locations are:

| Client | Configuration |
| --- | --- |
| Claude Code | `.mcp.json` or `claude mcp add` |
| Codex | `~/.codex/config.toml` |
| Cursor | `.cursor/mcp.json` |
| Gemini CLI | MCP server configuration for stdio or HTTP |
| Pi | Install `@orcai/pi`; it reads ORC context and skills through MCP |
| OpenCode | Configure MCP in `opencode.json`; install `@orcai/opencode` separately for native rule hooks |

For the `spec` CLI, register the server with `spec add orc --mcp-http <endpoint> --auth env:ORC_API_SECRET`, then call `context`. Do not put a literal secret in a command line.

## Session tracking and rules

Claude Code and Codex sessions are discovered automatically. Cursor and Gemini need lifecycle hooks for live state; OpenCode history is discovered, but live state is not. Install a rule adapter explicitly when desired:

```sh
orc rules install-hook claude --target ~/.claude/settings.json
orc rules install-hook codex --target <hooks-json-file>
orc rules install-hook cursor --target ~/.cursor/hooks.json
orc rules install-hook gemini --target ~/.gemini/settings.json
```

The command merges existing hooks and writes a backup. Use `--events` to select supported events. Pi and OpenCode use their plugins and do not need `install-hook`. Rules are enabled by default and can be configured in Settings. See [Agent rules](./agent-rules.md).

## Install skills

Agents connected over MCP can list and read ORC skills directly. To install skills locally, use `npx skills add niradler/orc --all` or export configured skills with `orc skill export-to <agent>`. See [Skills](./skills.md).

To let ORC start agents itself, run `orc doctor` and configure an available backend under **Settings → Agents**. See [Configuration](./configuration.md) for provider credentials and [Install](./install.md) for runtime prerequisites.
