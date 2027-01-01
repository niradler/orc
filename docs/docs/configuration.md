# Settings and configuration

Use **Settings** for everyday changes. For a service or container, use environment variables to set the listening address, database path and authentication at startup. Existing configuration files remain readable for compatibility.

[Connect a provider](#coding-providers) · [Configure a project](#project-workspace-environment) · [Look up a setting](#config-keys) · [Secure the API](#authentication)

## Coding providers

1. Open **Settings → Agents → Providers → New provider**.
2. Name the connection, choose an agent and complete its sign-in instructions on the execution host.
3. Select an enabled **Default provider** for new chats. Leave the model blank to use the provider’s default.
4. Start a chat and check the provider and model before sending work.

Changing the default leaves existing chats alone. Switching accounts for the same agent carries over limited history. Switching agents starts a new conversation.

Under **Settings → Agents → Chat**, clear **Generate session titles with AI** and select **Save chat defaults** to keep titles local. The setting is on by default. For eligible new local Claude Code and Codex chats, ORC sends up to 1,200 characters of the opening request to a low-cost model on the same provider. This can count toward usage. ORC keeps the local title for remote chats, providers without a supported model and workspaces with environment overrides or project settings that could change the provider.

### Separate Claude, Codex, Cursor and Pi accounts

Enable **Use a separate account** when creating a provider. For an existing provider, choose **Config directory**. Use a different directory for each account.

| Adapter | Variable | Default |
| --- | --- | --- |
| Claude Code | `CLAUDE_CONFIG_DIR` | `~/.claude` |
| Codex | `CODEX_HOME` | `~/.codex` |
| Pi | `PI_CODING_AGENT_DIR` | `~/.pi/agent` |
| Cursor | `CURSOR_CONFIG_DIR` | `~/.cursor`, or `$XDG_CONFIG_HOME/cursor` when set |

### Pi

Install Pi on the machine that runs the agent. Sign in there, then add a Pi provider. See [Pi setup](./pi.md) for prerequisites and model selection.

### Bedrock and LiteLLM examples

Set these overrides on the provider that uses them. Store credentials in protected settings.

| Configuration | Environment overrides |
| --- | --- |
| Claude Bedrock | `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION`, and an `AWS_PROFILE` configured on the execution host |
| Claude LiteLLM | `ANTHROPIC_BASE_URL` pointing to your gateway and a secret `ANTHROPIC_AUTH_TOKEN` |

## Project workspace environment

Choose **Projects → Edit → Workspace**. The same settings are available while creating a project.

- **Setup script** runs once in each new managed worktree. Check its output before relying on installed dependencies. An agent can start even if setup fails.
- **Environment** applies to terminals, agent sessions and jobs in the project. Mark sensitive values as secrets.
- **Ports** help separate development servers in parallel worktrees. Check the assigned port before opening a preview.

## Context compaction

| Goal | Action |
| --- | --- |
| Set a context threshold | Edit the provider under **Settings → Agents → Providers**. Leave compaction blank to inherit its default. |
| Shorten an idle conversation | Choose **Compact context** or send `/compact` in a supported Claude, Codex, OpenCode or Pi chat. |
| Compact before cache expiry | This experimental option is off by default and applies to local ORC-managed Claude chats. |

Save exact decisions and file references before compacting. A summary can omit details.

## Temporary dev-port proxy

Open **Settings → Port proxy**. Save the dashboard URL agents should use for links. To preview a local service, enable forwarding, enter each allowed port and press **Space**. Set the lifetime and active-forward limits, then save. Authentication is required.

Use the session inspector to open or stop a preview. Changing proxy settings stops active forwards. For hostname routing, review the [ingress requirements](./self-hosted.md#private-dev-previews).

## Usage in Settings

Open **Settings → Usage** to compare tokens by agent, model or date. Select a time period to count requests made during it. Use provider quotas to check remaining capacity. A missing quota means ORC could not obtain that value. Provider billing records are the source for actual charges.

Claude’s **Usage credits** bar shows monthly spending against the account limit. It shows a percentage when Claude omits currency or precision. This bar is independent of session filters.

**Estimated cost** uses token prices for the selected filters. ORC applies your model price overrides first. The built-in [Claude rates](https://platform.claude.com/docs/en/about-claude/pricing) use five-minute cache writes, the higher Haiku 5.5 rate above 100,000 prompt tokens and fast rates when reported for Opus 5.5, Opus 5.6 and Fable 5.2. Unpriced requests are excluded.

**Extra usage** includes requests after Claude reports overage is active, until the next state change or reset. Availability alone does not count. **Unclassified** includes older requests and providers without plan information. The Claude status shows the latest observed state among matching sessions.

## Notification, audit and history retention

Set these server-wide preferences in **Settings → Notifications → Automatic cleanup**.

| Config key | Default | Allowed |
| --- | --- | --- |
| `preferences.notify_external_sessions` | false | Include notifications from sessions discovered outside ORC |
| `preferences.notification_retention_days` | 30 | 1–3650 |
| `preferences.audit_retention_days` | 90 | 1–3650 |
| `preferences.job_history_retention_days` | 90 | 1–3650 |
| `preferences.request_retention_days` | 7 | 1–3650 |
| `preferences.monitor_retention_days` | 7 | 1–3650 |
| `preferences.monitor_event_limit` | 100 | 1–10,000 |
| `preferences.monitor_log_limit_mb` | 10 | 1–1024 |
| `preferences.database_size_limit_mb` | 500 | 0–1,000,000 (0 disables) |
| `preferences.database_size_action` | `warn` | `warn`, `prune` |

Review the retention window before shortening it. Keep a backup of any history you need.

## Authentication

Desktop creates a secret for its own local service. For a standalone daemon, set `ORC_API_SECRET` before startup. **Without authentication, anyone who can reach the API can run jobs.**

| Client | How it authenticates |
| --- | --- |
| CLI, stdio MCP on the same machine | Reads the secret from config or `ORC_API_SECRET` |
| HTTP clients, HTTP MCP | `Authorization: Bearer <secret or access token>` |
| Dashboard | Asks for the secret once and stores a signed HttpOnly cookie for `api.session_days` |
| Desktop app | Sends the secret it configured |

### Access tokens

Create an expiring token in **Settings → Security** for each integration. Store it in the client’s secret manager. Send it as a bearer token over a trusted local connection or HTTPS.

### Direct ACP commands

OpenCode and Cursor have built-in commands, `opencode acp` and `cursor-agent acp`. An `agent_loop.acp_commands` override selects a different executable and literal arguments for new sessions. Check the selected agent and host before launching.

## Global memory operator

For a shared fact, ask Assistant in authenticated ORC chat. Direct writes and grant management require a separate operator credential.

1. Enable API authentication. Store a random secret of 32–256 ASCII characters in a secret manager.
2. Give the API only its lowercase SHA-256 hex digest in `ORC_MEMORY_OPERATOR_SHA256` at startup.
3. Provide `ORC_MEMORY_OPERATOR` only to the operator’s [memory CLI](./cli.md#memory). Use a trusted local or HTTPS endpoint.

Keep the original value out of the daemon, agents, chat, project files and command arguments. To rotate it, replace the digest and restart the API. Revoke agent grants separately with `orc mem revoke <instance>`.

## Files and directories

| Path | Holds |
| --- | --- |
| `ORC_HOME/config.json` | Global config. The CLI (`orc project use`), the dashboard and the desktop app write here. |
| `./.orc/config.json` | Optional config read from the directory the process starts in |
| `ORC_HOME/orc.db` | SQLite database (`db.path`) |
| `ORC_HOME/knowledge/` | Knowledge base files and index (beside the database) |
| `ORC_HOME/secret.key` | Key that encrypts stored secrets. Back it up with the database. |
| `ORC_HOME/logs/orc.log` | Structured log |
| `ORC_HOME/daemon.log` | Daemon stdout/stderr when run as a launchd or systemd service |
| `ORC_HOME/daemon.pid` | PID of the running daemon |
| `ORC_HOME/daemon.json` | Private runtime identity and current port of the running daemon; contains no credentials |
| `ORC_HOME/desktop-daemon.log` | Daemon output when the desktop app started it |
| `~/.orc/bin/` | CLI installed by the desktop app |

## Precedence

CLI flags take priority over environment variables, then legacy workspace settings, then user settings. ORC ignores workspace-level `api` settings. Set `ORC_API_BASE` for a remote API.

## Config keys

### `api`

| Key | Default | Env | Purpose |
| --- | --- | --- | --- |
| `api.port` | `7700` | `ORC_API_PORT` | API, dashboard and MCP port |
| `api.host` | `127.0.0.1` | `ORC_API_HOST` | Bind address. `0.0.0.0` exposes ORC on the network. |
| `api.secret` | none | `ORC_API_SECRET` | Bearer secret. Unset means no auth. |
| `api.session_days` | `30` | `ORC_API_SESSION_DAYS` | Dashboard sign-in and default token lifetime (1-365) |
| `api.cors_origins` | `[]` | `ORC_API_CORS_ORIGINS` (comma-separated) | Extra browser origins allowed to call the API |

### `db`, `activeProject`

| Key | Default | Env | Purpose |
| --- | --- | --- | --- |
| `db.path` | `ORC_HOME/orc.db` | `ORC_DB_PATH` | SQLite file |
| `activeProject` | none | `ORC_ACTIVE_PROJECT` | Default project for CLI and MCP calls |

### `agent_loop`

Automatic pickup is off by default. Choose the [task flow](./task-flows.md) and review requirements before enabling it.

| Key | Default | Env |
| --- | --- | --- |
| `agent_loop.enabled` | `false` | `ORC_AGENT_LOOP_ENABLED` |
| `agent_loop.poll_interval_minutes` | `5` | `ORC_AGENT_LOOP_POLL_INTERVAL` |
| `agent_loop.max_workers` | `1` | `ORC_AGENT_LOOP_MAX_WORKERS` |
| `agent_loop.default_backend` | `claude` | `ORC_AGENT_LOOP_DEFAULT_BACKEND` |
| `agent_loop.session_idle_timeout_minutes` | `20` | `ORC_AGENT_LOOP_IDLE_TIMEOUT` |
| `agent_loop.session_max_lifetime_minutes` | `120` | `ORC_AGENT_LOOP_MAX_LIFETIME` |
| `agent_loop.worker_auto_approve` | `true` | `ORC_AGENT_LOOP_AUTO_APPROVE` |
| `agent_loop.default_flow` | `orc-default` | `ORC_AGENT_LOOP_DEFAULT_FLOW` |
| `agent_loop.review_flow` | `orc-review-only` | `ORC_AGENT_LOOP_REVIEW_FLOW` |
| `agent_loop.max_node_retries` | `2` | `ORC_AGENT_LOOP_MAX_NODE_RETRIES` |
| `agent_loop.max_flow_runs_per_task` | `6` | `ORC_AGENT_LOOP_MAX_FLOW_RUNS` |

`agent_loop.max_workers` is shared by flow agent steps, agent jobs and knowledge base digests. An agent job or digest that finds every slot busy shows as **Queued** and starts when a slot frees, in trigger order. It fails if no slot frees within 15 minutes, and the error names the sessions holding the slots. The job timeout starts only when the run starts. A run still queued when ORC restarts fails and needs to be triggered again.

### `runner` (jobs)

| Key | Default | Env |
| --- | --- | --- |
| `runner.default_timeout_secs` | `300` | `ORC_RUNNER_TIMEOUT` |
| `runner.max_concurrent_jobs` | `5` | `ORC_RUNNER_MAX_JOBS` |
| `runner.log_retention_days` | `30` | `ORC_RUNNER_LOG_DAYS` |

### `context`, `memory`

| Key | Default | Env | Purpose |
| --- | --- | --- | --- |
| `context.snapshot_max_bytes` | `2048` | `ORC_SNAPSHOT_MAX_BYTES` | Session snapshot budget |
| `context.layer1_task_limit` | `10` | `ORC_LAYER1_TASKS` | Tasks in the `context` result |
| `context.layer1_memory_limit` | `30` | `ORC_LAYER1_MEMORIES` | Memories in the `context` result |
| `memory.max_content_chars` | `800` | none | Longest memory content |

### `agent_output`

Size limits for agent output (Claude, Codex, OpenCode and other ACP agents, Pi). A single protocol message over `max_message_bytes` fails the turn. Once a turn's tool output passes `max_turn_bytes`, each further tool input and result is stored and streamed as its first 4 KB with a `[trimmed N characters]` note, and the turn keeps running. The agent itself still sees the full output.

| Key | Default | Env | Purpose |
| --- | --- | --- | --- |
| `agent_output.max_message_bytes` | `67108864` (64 MiB) | `ORC_AGENT_MAX_MESSAGE_BYTES` | Largest single protocol message from an agent |
| `agent_output.max_turn_bytes` | `8388608` (8 MiB) | `ORC_AGENT_MAX_TURN_BYTES` | Tool output one turn keeps in full. Every turn is stored in the conversation, so this bounds how much opening a conversation loads |

### `knowledge`

| Key | Default | Env |
| --- | --- | --- |
| `knowledge.root` | beside `db.path` | `ORC_KNOWLEDGE_ROOT` |
| `knowledge.parser` | `auto` | `ORC_KNOWLEDGE_PARSER` |
| `knowledge.embedding.provider` | `none` (`none`, `ollama`, `openai`) | `ORC_KNOWLEDGE_EMBEDDING_PROVIDER` |
| `knowledge.embedding.base_url` | provider default | `ORC_KNOWLEDGE_EMBEDDING_URL` |
| `knowledge.embedding.model` | provider default | `ORC_KNOWLEDGE_EMBEDDING_MODEL` |
| `knowledge.embedding.api_key` | none | `ORC_KNOWLEDGE_EMBEDDING_API_KEY` |
| `knowledge.max_upload_bytes` | `104857600` (100 MB) | none |

### `terminals`, `ssh`

| Key | Default | Env | Purpose |
| --- | --- | --- | --- |
| `terminals.enabled` | `true` | `ORC_TERMINALS_ENABLED` | Browser terminals |
| `terminals.max` | `8` | none | Concurrent terminals (1-64) |
| `terminals.shell` | unset | `ORC_TERMINALS_SHELL` | Shell executable, or a JSON array of executable and literal arguments |
| `ssh.host` | none | `ORC_SSH_HOST` | `~/.ssh/config` host alias to run agents, terminals and git on |
| `ssh.remote_port` | none | `ORC_SSH_REMOTE_PORT` | Port the reverse tunnel opens on the SSH host so agents there reach ORC |

### `rules`, `mcp`, `github`

| Key | Default | Env | Purpose |
| --- | --- | --- | --- |
| `rules.enabled` | `true` | `ORC_RULES_ENABLED` | Enforce [agent rules](./agent-rules.md) |
| `rules.retention_days` | `30` | none | Days to keep deny, approval, job, script, rewrite, context and error rows before pruning |
| `rules.max_decision_rows` | `200000` | none | Hard row cap for retained rule decisions; overflow is pruned oldest first |
| `mcp.default_mode` | `meta` | none | MCP tool surface: `meta` or `full` |
| `mcp.code_execution` | `true` | none | Make `tool_execute` available in meta mode on local stdio and authenticated HTTP connections. |
| `github.token` | none | `ORC_GITHUB_TOKEN` | Token for ORC's GitHub calls (pull requests, reviews) |

### Channels (Telegram, Slack)

Open **Settings → Connections → Channels** and add a connection. Pair an authorized recipient and test delivery. Setting an environment variable alone does not create a channel.

| Connection | Credential references |
| --- | --- |
| Telegram | `env:ORC_TELEGRAM_TOKEN` |
| Slack bot | `env:ORC_SLACK_BOT_TOKEN`, `env:ORC_SLACK_APP_TOKEN` |
| Slack user | `env:ORC_SLACK_USER_TOKEN`, `env:ORC_SLACK_USER_COOKIE` |

On a Slack user connection, a channel join comes from `slack:system:channel_join`. The member named in the notice does not count as the sender or a mention. To handle joins, allow that sender on the recipient and match it in an inbound sender rule. Rules that accept every sender can also match notices. System senders cannot use named-user privileges.

#### Let agents read messages

By default agents see only the messages sent to them and, on Slack, that thread's recent replies. To let them open links, read conversations or search, edit the connection and set **Agent reading**:

- **Chosen conversations**: only the conversations you list. Search covers only these, and ORC rejects an ID the connection could never read. If one was deleted or you left it, search skips it and tells the agent which.
- **Everything this connection can see**: see the table for what that includes.

| Connection | Read | Search | Conversation ID | Everything includes |
| --- | --- | --- | --- | --- |
| Slack app | Yes | No, Slack does not let an app search | The part of a Slack link that starts with `C`, `D` or `G` | Every conversation the ORC app is in |
| Slack user | Yes | Yes | Same as the Slack app | Every channel, group and direct message your Slack user can open |
| GitHub | Issues and pull requests, with comments and reviews | Yes | The connection's `owner/repository` | That one repository, even if the token can see more |
| Telegram | No, a bot cannot read older messages | No | | |

The setting covers agents in every project that can use ORC's MCP tools. Agents cannot change it through MCP.

### `speech`, `tts`

| Env | Purpose |
| --- | --- |
| `ORC_SPEECH_PROVIDER` | `openai`, `groq` or `qwen` |
| `ORC_SPEECH_LANGUAGE` | Transcription language |
| `ORC_TTS_PROVIDER` | `openai` or `qwen` |
| `ORC_TTS_VOICE` | Voice (provider default) |
| `ORC_TTS_MODE` | `voice_only` or `always` |
| `ORC_OPENAI_API_KEY`, `ORC_GROQ_API_KEY`, `ORC_QWEN_API_KEY` | Speech provider keys |

## Other environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ORC_HOME` | `~/.orc` | Data root: location of the database, `config.json`, `secret.key`, logs and the daemon files (`daemon.pid`, `daemon.json`, `daemon.log`, `desktop-daemon.log`). |
| `ORC_API_BASE` | from `api.host`/`api.port` | ORC origin for the CLI, stdio MCP and hooks |
| `ORC_SESSION_ID` | none | Session attribution for MCP and CLI writes |
| `ORC_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `ORC_LOG_DIR` | `ORC_HOME` | Parent of the `logs/` directory |
| `ORC_LOG_FILE` | on | `0` disables the log file |
| `ORC_WEB_DIST` | bundled | Serve a different dashboard build |
| `ORC_SQLITE_VEC_PATH` | bundled | sqlite-vec library for vector search |
| `AGENTAPI_URL` | `http://localhost:3284` | agentapi server for the `agentapi` backend |
| `ANTHROPIC_API_KEY` | none | `claude` backend |

## Ports

| Port | Serves |
| --- | --- |
| `7700` | REST API (`/api/*`), dashboard (`/`), MCP (`/mcp`), OpenAPI (`/openapi.json`), Swagger UI (`/docs`) |

## Logs

`~/.orc/logs/orc.log` holds JSON lines. It rotates at 10 MB and keeps three rotated files (`orc.log.1` to `orc.log.3`). The terminal gets the same entries in readable form on stderr.

```bash
grep '"level":"error"' ~/.orc/logs/orc.log | tail -20
tail -f ~/.orc/logs/orc.log | jq .
orc --log-level debug daemon start
```

## Run as a background service

`orc daemon start` runs in the foreground. To start it at login and keep it running:

```bash
orc daemon install     # register and start now
orc daemon uninstall   # remove the registration
```

| Platform | Mechanism | Restarts on crash |
| --- | --- | --- |
| macOS | launchd agent `~/Library/LaunchAgents/com.orc.daemon.plist` | Yes |
| Linux | systemd user service `~/.config/systemd/user/orc-daemon.service` | Yes (on failure) |
| Windows | Registry Run key `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\OrcDaemon` | No |
