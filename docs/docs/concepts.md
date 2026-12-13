# Concepts

This page defines the objects ORC stores and how they relate, one short section each.

## Projects

A project groups tasks, memories, jobs, knowledge bases, skills and scratchpads. It usually maps to one repository.

| Field            | Meaning                                                        |
| ---------------- | -------------------------------------------------------------- |
| `name`           | Readable, unique name used by the CLI, MCP and URLs            |
| `scope`          | Folder on the execution host where the project's work runs     |
| `git_remote_url` | Optional HTTPS or SSH remote; metadata only, nothing is cloned |
| `status`         | `active`, `paused` or `archived`                               |
| `max_workers`    | Optional per-project cap on concurrent task workers            |

```bash
orc project add my-app -d "Main application"
orc project use my-app          # later commands default to my-app
orc task list -p infra          # override for one command
```

Resolution order: `-p <name>`, then `activeProject` from config. MCP tools take `project: "<name>"`, or inherit it from the `/mcp?project=` connection URL.

## Tasks and status flow

A task is one unit of work: title, body, priority (`low`, `normal`, `high`, `critical`), optional skill, agent backend and model, flow, Git branch/worktree, and GitHub issue/PR links. Tasks link to each other as dependencies.

```text
todo → queued → doing → review → done
                  │         │
                  ▼         ▼
               blocked   changes_requested → doing
                  │
                  ▼
                paused                 (any) → cancelled
```

| Status               | Meaning                                        |
| -------------------- | ---------------------------------------------- |
| `todo`               | Not started                                    |
| `queued`             | Claimed and waiting for a worker slot          |
| `doing`              | A session is running on it                     |
| `review`             | Agent submitted work; waits for approval       |
| `changes_requested`  | Sent back with feedback                        |
| `blocked`            | Waiting on a dependency or an external fix     |
| `paused`             | Stopped, for example after `max_review_rounds` |
| `done` / `cancelled` | Terminal                                       |

`required_review: true` (the default) keeps a task in `review` until you approve. Dependents unblock when their dependencies finish.

## Task flows

Every task runs a flow graph. `orc-default` is plan → build → verify → review with bounded rework; `orc-human-review` adds your sign-off; `orc-review-only` reviews existing work. Flows are nodes (`agent`, `gate`, `human`, `terminal`) joined by declarative edges, with visit limits, budgets and a wall clock so loops always end.

See [Task flows](./task-flows.md).

## Agent backends

A backend is the coding agent that runs a task node, job or chat session.

| Backend        | Runs                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `claude`       | Claude Agent SDK in-process (default)                                                                                        |
| `claude-cli`   | The `claude` binary in print mode: resume, fork and model choice, without approvals, Stop, steering or live permission modes |
| `codex-cli`    | The `codex` binary                                                                                                           |
| `acpx`         | ACP CLI, which drives other agents (Gemini, Copilot, Kiro, ...)                                                              |
| `acp`          | An explicitly configured direct ACP command with negotiated capabilities                                                     |
| `opencode`     | OpenCode over direct ACP (`opencode acp`) with negotiated capabilities                                                       |
| `cursor`       | Cursor Agent CLI over direct ACP (`cursor-agent acp`) with negotiated capabilities                                           |
| `agentapi`     | A coder/agentapi server wrapping any local agent                                                                             |
| `a2a`          | A remote A2A endpoint                                                                                                        |
| any other name | A configured `agent_loop.acp_commands` entry, otherwise passed to acpx as the agent name                                     |

`orc doctor` reports which backends are usable on the machine. `GET /api/backends` returns the same data.

## Sessions

A session is one coding-agent conversation. ORC tracks two kinds:

- **Managed sessions** that ORC started: task workers, job runs, chat and terminal agents. They record backend, model, execution host, cwd, transcript, tokens and linked task.
- **Live sessions** that you started yourself in Claude Code, Codex, Cursor or Gemini. ORC discovers them from native history and lifecycle hooks and shows them as working, waiting or ended.

The chat page's session list shows both, with search, read-only transcripts, **Continue in chat** for resumable providers and a copyable resume command. Sessions can also be archived to ORC and handed off to another machine.

See [Live sessions](./live-sessions.md) and [Session handoff](./session-handoff.md).

## Memory

A memory is a short project fact: a port, a convention, a gotcha, a decision. Each has a unique lowercase-hyphenated `name`, a `description` of when it matters, `content` (up to 800 characters by default) and a `priority` from 0 to 100. `context` loads the top memories into every session. Every edit is versioned and revertible.

```bash
orc mem add ulid-ids -d "Check before adding an ID field" -c "All IDs are ULIDs" --priority 90
orc mem history ulid-ids
```

Memories import from and export to Claude Code and Codex native memory folders with `orc mem import|export`.

## Knowledge bases

A knowledge base holds reference documents for agents to search and cite. It belongs to a project or is global. Documents come from uploads (PDF, Office, HTML, CSV, Markdown, text), Markdown written in the dashboard, or registered folders that are copied in and rescanned.

Search combines title matches, SQLite full-text search and, when embeddings are configured, vectors. Results cite passages as `kb:<doc>@<rev>#<n>` and the search page exposes keyword/semantic mode, scope and label facets. Each knowledge base sets which call sources may edit it (`ui`, `cli`, `api`, `mcp`). A digest is a scheduled agent that maintains a knowledge base from comments, memories and session summaries. It asks for a tool whitelist; `claude`, `claude-cli` and `pi` enforce it, while another backend runs the digest without it.

Documents are Markdown with revisions and links (`[[Target]]`, `[[Target|alias]]` and relative `.md` links). The dashboard edits them with one shared live-preview editor; document modes are Read and Edit, and raw source is a toggle. Intake accepts uploads and registered folders. Folders are copied in and rescanned; Markdown frontmatter follows the [Open Knowledge Format](https://github.com/open-knowledge-format/open-knowledge-format/blob/main/SPEC.md) (OKF v0.3), where `title`, `description`, `tags` and `type` map to native fields and labels while other keys stay in the content. A knowledge base exports as an OKF bundle, so an Obsidian vault or Notion Markdown export can move in and the same knowledge can move out without lock-in. `verified`, `generated`, `status` and `stale_after` are surfaced in the reader and used in ranking. Images pasted into a document are stored by ORC and served from a same-origin asset URL; remote images stay links.

## Scratchpads

A scratchpad is a working file you and agents revise together. Every save is a new revision with its author.

| Kind      | Content                                     |
| --------- | ------------------------------------------- |
| `doc`     | Markdown; mermaid blocks render as diagrams |
| `diagram` | Excalidraw JSON                             |
| `html`    | One standalone HTML page                    |

```bash
orc pad new doc "Auth plan" -f plan.md -p my-app
orc pad pull <id> plan.md
orc pad push <id> plan.md -r <revision>
```

Agents use `pad_create`, `pad_get`, `pad_list` and `pad_update` with `if_revision` to avoid overwriting your edits.

## Jobs

A job separates what runs from when it runs.

| Action      | Does                                                     |
| ----------- | -------------------------------------------------------- |
| Run command | Runs a shell command                                     |
| Run agent   | Runs an agent with saved instructions, backend and model |
| Create task | Creates a task, optionally starting its flow             |

| Trigger    | Fires                             |
| ---------- | --------------------------------- |
| `manual`   | On `orc job run` or the dashboard |
| `cron`     | On a cron schedule                |
| `watch`    | On file changes                   |
| `webhook`  | On a signed HTTP delivery         |
| `one-shot` | Once                              |

New jobs are disabled until you enable them. Every run keeps status, logs and links to its session or task.

## Webhooks

A webhook source is a reusable signed endpoint that triggers jobs. Generic sources verify `X-Orc-Signature-256`; GitHub sources verify `X-Hub-Signature-256`. One source can drive several jobs, each with its own event and action filters. Delivery history keeps metadata and a payload hash, not the body. The receiver sits outside bearer auth; the per-source HMAC secret is its authentication.

## Channels

Channels connect ORC to Telegram and Slack — either a Slack app (bot) or your own Slack user session on workspaces where an app cannot be installed. In **Settings → Connections → Channels** you add a connection, pair approved recipients, and define ordered inbound rules that route messages to agents. Agent replies return to the same conversation. Agents send on their own with `channel_send` or `POST /api/channels/messages`. Attention notifications are a separate opt-in. See [Notifications → Inbound rules](./notifications.md#inbound-rules).

## Human requests

A human request is a question, approval or command an agent needs you to answer. It appears in the header's **Notifications** menu, can notify you through configured human-request channels and push, and returns your answer to the waiting agent call. Managed agents create them automatically for structured questions and tool approvals; agents can also call `human_request`. Each request shows its execution host.

See [Human requests](./human-requests.md) and [Command requests](./command-requests.md).

## Rules

Rules evaluate coding-agent events before selected tools run and return a deterministic decision (deny, or abstain and let the call proceed), add guidance, rewrite a command through a processor, or enqueue a job after a matching event. Policies are opt-in, scoped to a workspace folder, and versioned. On by default; turn off with `rules.enabled: false` or `ORC_RULES_ENABLED=false`.

See [Agent rules](./agent-rules.md).

## Skills and agent profiles

A skill is a `SKILL.md` folder of instructions, scripts and references that agents load with `skill_read`. An agent profile (`.agent.md`) defines a specialist that any backend can run. Packages bundle skills, profiles and instructions. See [Skills](./skills.md) and [Agent packages](./agent-packages.md).

A profile's instructions are delivered like the chat system prompt, not repeated with every message: agents with a system prompt slot (Claude, Codex, Pi) apply them on every turn, while agents without one (OpenCode/ACP, ACPX, the Codex CLI) receive them with the first message that reaches the agent and keep them in the session history. Resumed conversations are not sent them again, and steering mid-turn never re-sends them.

## Audit

ORC keeps a central audit log of knowledge changes and notification, human-request, job-run and task lifecycle events, plus who changed jobs (create, update, delete), activated or reverted rules, changed settings, opened or removed terminals, and signed in or issued tokens. Each entry records the actor (web UI, CLI/API or the agent name) and session, with changed field names but never commands, environment values or secrets; failed sign-ins are sampled to one per minute. Read it in Activity → Audit or `GET /api/audit`; `audit_list` also exposes knowledge history over MCP. Audit retention defaults to 90 days, configurable independently from the 30-day notification history, and the log is also capped at 200,000 rows (oldest removed first). See [Notifications](./notifications.md). Memories and skills also keep their own change history with revert.
