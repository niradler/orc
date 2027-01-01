# REST API

Use `GET /openapi.json` on your running installation for exact request bodies, response types and supported operations. Open `/docs` to try a request.

[Authentication](#auth) · [Examples](#examples) · [SDK](#typescript-sdk) · [Route index](#route-groups) · [Control an agent](#agent-capabilities-and-steering)

## Base URL

| Item | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:7700` (`api.host` / `api.port`, or `ORC_API_HOST` / `ORC_API_PORT`) |
| Route prefix | `/api` |
| OpenAPI 3.1 spec | `GET /openapi.json` |
| Swagger UI | `GET /docs` |
| Health (no auth) | `GET /api/health` |
| MCP endpoint | `/mcp` (see [MCP](./mcp.md)) |

Errors return `{ "error": "<message>", "code": "<CODE>" }` with a matching status, for example `VALIDATION_ERROR` (400).

## Auth

When authentication is enabled, use one of these credentials for protected routes, the OpenAPI schema and Swagger UI.

| Credential | How |
| --- | --- |
| API secret | `Authorization: Bearer <secret>` |
| Access token | `Authorization: Bearer <token>` from `POST /api/auth/token` |
| Browser session | Cookie set by `POST /api/auth/session` (web dashboard) |

Without a secret, the API is open. For automation, create an expiring token in Settings and store it in your client’s secret manager. Token expiry uses Unix seconds and is capped at 365 days.

Unauthenticated exceptions: `GET /api/health`, the sign-in routes, `POST /webhooks/{token}` (signed deliveries), `POST /webhooks/github-channels/{id}` (GitHub HMAC), and signed short-lived capability URLs (skill downloads, scratchpad content, session uploads).

### Team and A2A

For [team access](./assistant.md#team-access), use HTTPS and the `A2A-Version: 1.0` header. Give each peer only the access it needs.

## Examples

```bash
H="Authorization: Bearer $ORC_API_SECRET"

curl -s -H "$H" http://127.0.0.1:7700/api/projects/by-name/my-app
curl -s -H "$H" "http://127.0.0.1:7700/api/tasks?status=doing&limit=20"
curl -s -H "$H" -H "Content-Type: application/json" -X POST http://127.0.0.1:7700/api/kb/search \
  -d '{"query":"rollback procedure"}'
```

## Pagination

`GET /api/projects`, `GET /api/jobs` and `GET /api/skills` take `limit` and `offset` and return `next_offset`; follow it until it is `null`. Projects and jobs default to 50 per page (max 100); skills default to 30 (max 500).

## TypeScript SDK

Install `@orcai/sdk`. Check `error` before using `data`.

```ts
import { createOrcClient } from "@orcai/sdk";

const orc = createOrcClient({ baseUrl: "http://127.0.0.1:7700", secret: process.env.ORC_API_SECRET });
const { data, error } = await orc.tasks.list({ status: "doing" });
```

| Option | Purpose |
| --- | --- |
| `baseUrl` | API origin, without `/api` |
| `secret` | Bearer secret or access token |
| `project_id` | Active project for knowledge scope |
| `actor` | `{ name, session_id }` attribution for knowledge reads and writes |
| `source` | Call source for knowledge edit rights (`api` by default) |

## Route groups

All paths below are under `/api` unless shown otherwise. `GET /openapi.json` lists every route with its schema.

### Projects, tasks, flows and goals

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/projects` | List (`status`, `tag`, `limit`, `offset`) / create |
| `GET` `PATCH` `DELETE` | `/projects/{id}` | Read / update / delete (archives first; `?ttl_days=30` default, `0` deletes now) |
| `POST` / `PATCH` | `/projects` / `/projects/{id}` | Set `learnings_enabled` to opt in or pause the project digest. Defaults to off. |
| `POST` | `/projects/{id}/restore` | Restore an archived project and cancel its scheduled deletion |
| `GET` | `/projects/by-name/{name}` | Look up by name (case-insensitive) |
| `GET` | `/projects/{id}/summary` | Task, memory and job counts |
| `GET` | `/projects/{projectId}/task-flow-runs` | Up to five recent task runs per custom flow name and source |
| `GET` `POST` | `/projects/{id}/comments` | Project comments |
| `GET` | `/workspaces` | Prepared workspaces (`project_id`, `path`) |
| `GET` `POST` | `/tasks` | List (`project_id`, `status`, `tag`, `limit`) / create |
| `POST` | `/tasks/batch` | Create tasks with dependency links atomically |
| `GET` `PATCH` `DELETE` | `/tasks/{id}` | Read / update / delete |
| `GET` `POST` | `/tasks/{id}/comments` | Task comments |
| `GET` `POST` | `/tasks/{id}/links` | Task dependencies in both directions. GET also returns `attachments` and an optional `watched_task` for a standing goal |
| `DELETE` | `/tasks/{id}/links/{linkId}` | Remove a link |
| `PUT` `DELETE` | `/tasks/{taskId}/links/{kind}/{id}` | Attach or detach a resource by its identity. Use `pad` for `kind` and the same-project pad ID for `id`. Repeating a request leaves the same state. Neither operation changes task dependencies. |
| `GET` | `/scratchpads/{id}/links` | Read the pad’s attached tasks in `attachments` |
| `GET` `POST` | `/flows` | List / create flow graphs |
| `GET` | `/flows/{name}` | Read a flow |
| `POST` | `/flows/validate` | Validate without saving |
| `GET` `POST` | `/tasks/{id}/flow` | Get a task's latest run or select one with `run_id` / attach a flow |
| `POST` | `/tasks/{id}/flow/resume` | Resolve a human node |
| `POST` | `/tasks/{id}/flow/halt` | Stop a running flow |
| `GET` `POST` | `/goals` | List goals / start a goal (worker + external check loop) |
| `GET` | `/goals/{id}` | Live goal status and check history |
| `POST` | `/goals/{id}/stop` | Stop a goal's flow |
| `GET` | `/tasks/{id}/goal` | The goal attached to a task, or null |
| `GET` | `/tags` | Unique tags across resources |
| `GET` | `/search` | Search all projects and resources |
| `POST` | `/export` | Bundle a project (`{"project": "<name or id>"}`) or one task (`{"task": "<id>"}`) with managed credentials removed. Review free text before sharing. `needs_reentry` lists what was left out |
| `POST` | `/import` | Import a trusted bundle from `/export`. Jobs, task auto-start, new channels, new webhooks and imported rules start disabled. Returns counts, skipped items, secrets issued for new webhooks and the `needs_reentry` list |

Use `GET /workspaces` to check the execution folder before starting work. See [workspace settings](./configuration.md#project-workspace-environment) for setup scripts, environment variables and ports. See [Move a project to the server](./self-hosted.md#move-a-project-to-the-server) for the transfer flow.

### Memory

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/memories` | List (`project_id`, `q`, `sort`, `limit`) / create |
| `GET` `PATCH` `DELETE` | `/memories/{name}` | Read / update / delete |
| `GET` | `/memories/{name}/history` | Change history |
| `POST` | `/memories/{name}/revert` | Revert a change |
| `GET` | `/memory-limits` | Size limits |
| `GET` | `/memory-transfer/sources` | Native memory folders |
| `POST` | `/memory-transfer/import`, `/memory-transfer/export` (+ `/preview`) | Import / export native memory files. Send `dir` to read a folder on the server, or `files: [{file, content}]` with contents the client read; with `files` set, `dir` is only a label |

### Knowledge bases

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/kb/bases` | List / create knowledge bases |
| `GET` `PATCH` `DELETE` | `/kb/bases/{id}` | Read / update / delete |
| `GET` `POST` | `/kb/bases/{id}/documents` | List / create Markdown documents |
| `POST` | `/kb/bases/{id}/upload` | Upload a file |
| `POST` | `/kb/bases/{id}/url` | Fetch a web page as a cited source document (URL, fetch date, content hash); a known URL is refetched |
| `POST` | `/kb/bases/{id}/bulk` | Label, move or delete the selected documents |
| `POST` | `/kb/bases/{id}/labels/manage` | Rename, merge or delete a label |
| `POST` | `/kb/bases/{id}/assets` | Store a pasted image; returns its same-origin URL (`GET /kb/assets/{id}/{file}`) |
| `GET` | `/kb/bases/{id}/export/okf` | Download a conformant OKF v0.3 bundle |
| `GET` `PATCH` `DELETE` | `/kb/documents/{id}` | Read, update or move a document to Trash |
| `GET` | `/kb/bases/{id}/trash` | List deleted document metadata as an editor |
| `POST` | `/kb/documents/{id}/undelete` | Restore the same document and revisions |
| `POST` | `/kb/documents/{id}/purge` | Signed-in dashboard only, after 30 days. Send the exact path as `confirm` and the listed `deleted_at` timestamp |
| `POST` | `/kb/documents/{id}/edit` | Partial edit against `expected_revision` |
| `POST` | `/kb/documents/{id}/refetch` | Fetch a URL source again; a changed page becomes a new revision |
| `GET` | `/kb/documents/{id}/revisions` | Revision history |
| `POST` | `/kb/search` | Search (exact, full-text, vector, fused) |
| `POST` | `/kb/evidence` | Budgeted evidence pack with citations |
| `GET` | `/kb/citations/{handle}` | Resolve `kb:<doc>@<rev>#<n>` |
| `GET` `POST` | `/kb/bases/{id}/comments` | Comments |
| `GET` `PUT` `DELETE` | `/kb/bases/{id}/digest` | Digest agent (`PUT` accepts any backend; one that cannot enforce a tool whitelist runs the digest without it); `POST .../digest/run` starts one |
| `GET` `POST` | `/kb/bases/{id}/sources` | Synced local folders |
| `GET` `PATCH` | `/kb/settings` | Parser and embedding settings |
| `GET` | `/kb/status` | Counts, jobs, embeddings, parsers |

### Skills, agents and packages

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/skills` | List (`q`, `project_id`, `source`, `limit`, `offset`, `include_hidden`) / create |
| `GET` `DELETE` | `/skills/{name}` | Read / delete |
| `PUT` | `/skills/{name}/instructions` | Audited instruction edit |
| `PUT` | `/skills/{name}/file` | Edit or add a supporting file |
| `GET` | `/skills/{name}/history` | Instruction history; `POST .../revert` reverts |
| `GET` `PUT` | `/skills/{name}/projects` | Project assignments |
| `POST` | `/skills/{name}/download` | Mint a ten-minute signed file download |
| `POST` | `/skills/discover`, `/skills/import` | Discover / import GitHub skills |
| `POST` | `/skills/{name}/sync` | Sync an imported skill |
| `GET` | `/skills/local-agents` | Skills in local agent folders; `POST .../import` copies them in |
| `POST` | `/skills/export` (+ `/preview`) | Export as native skill folders |
| `GET` `PUT` | `/skills/settings/visibility` | Discovery visibility |
| `GET` `POST` | `/agents` | List / create agent profiles |
| `GET` `PUT` `DELETE` | `/agents/{id}` | Read / update / delete |
| `GET` `POST` | `/agent-packages` | List / import packages |
| `GET` `PUT` `DELETE` | `/agent-packages/{name}` | Read / update / delete |
| `POST` | `/agent-packages/{name}/export` | Export a package |

### Session monitors

| Method | Path | Result |
| --- | --- | --- |
| POST | `/monitors` | Start a command or observe a linked PR or job. Returns `{monitor}` (201). |
| GET | `/monitors?session_id=ID` | Owner and up to 100 monitors, active first |
| GET | `/monitors/{id}` | Monitor, elapsed seconds and optional command status, exit code, log path and bounded tail |
| POST | `/monitors/{id}/stop` | Stop the monitor, cancel pending messages and terminate its owned command |

[Monitor examples](./mcp.md#session-monitors) cover commands, pull requests and job runs. Use the returned monitor ID to check progress or stop early.

### Jobs, webhooks and channels

For a project agent job, set `action.memory_digest` to `{"stale_days":30}` to check memory activity before scheduled reviews. ORC uses the built-in `orc-assistant/memory-digest` agent profile unless you specify another profile. It supplies the current project name and threshold to the worker. Omit `memory_digest` for an ordinary agent job. A manual run always requests a review.

For example, use this action on a local Git project with a configured Pi model. Select a model explicitly if the provider has no default.

```json
{
  "type": "agent",
  "agent": "pi",
  "permissions": "read_only",
  "mcp": "meta",
  "profile": "orc-assistant/memory-digest",
  "prompt": "Review this project's memories and report the results.",
  "memory_digest": { "stale_days": 30, "native_mode": "learn" }
}
```

`native_mode` accepts `off` (also the default when omitted), `learn` and `maintain`. The last two require a read-only worker and Meta tools. Use a trusted operator to opt in. The [native project memory guide](./assistant.md#review-native-project-memory) explains which files can change. The sources are Claude project Markdown under the default project folder and explicitly scoped Codex notes or single-project task groups in `MEMORY.md` under `memories` or `memories_v2`. Both providers require an explicit `cwd` matching the primary checkout. Use a YAML `cwd` field or a separate `cwd:` or `cwd=` line in individual notes. The job ignores arbitrary import directories and custom Claude memory locations.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/jobs` | List (`enabled`, `project_id`, `limit`, `offset`) / create |
| `GET` `PATCH` `DELETE` | `/jobs/{id}` | Read, update or delete a job. A read-only `system: true` flag means deletion is blocked. Send `{ "enabled": false }` to pause it. |
| `POST` | `/jobs/{id}/trigger` | Run now; `?sync=true` waits and returns output |
| `GET` | `/jobs/{id}/runs` | Run history |
| `GET` | `/jobs/{id}/runs/{runId}/logs` | Run logs |
| `GET` | `/jobs/{id}/runs/{runId}/session` | Resolve this run's native conversation; returns `{ session_id }` for the session viewer, or `null` if unavailable |
| `GET` `POST` | `/webhooks` | List / create webhooks |
| `PATCH` `DELETE` | `/webhooks/{id}` | Update / delete |
| `POST` | `/webhooks/{token}` (no `/api`) | Receive a signed job webhook |
| `POST` | `/webhooks/github-channels/{id}` (no `/api`) | Verify and queue a GitHub channel comment |
| `GET` | `/channels/{id}/retries` | List retryable GitHub comments |
| `POST` | `/channels/{id}/retries/{retryId}` | Queue a retry for a failed GitHub agent startup |
| `GET` | `/channels`, `/channels/providers` | Channels and providers |
| `PUT` `DELETE` | `/channels/{id}` | Save or remove a connection; removal stops the transport and deletes its routes, recipients and stored credentials |
| `POST` | `/channels/{id}/route-test` | Preview the first matching inbound rule, without invoking an agent |
| `POST` | `/channels/messages` | Send a message to a fixed destination; `*` (any chat) destinations only carry replies and refuse API sends |
| `GET` `PUT` | `/channels/notification-policy` | Read/save global forwarding opt-in and ORC link origin |
| `POST` | `/channels/notification-preview` | Test draft type/category/severity/outcome/project filters without sending |
| `GET` | `/channels/notification-deliveries` | Recent delivery status and safe errors; `limit` 1–100 |

A Job with `action: {"type":"flow","flow_id":"…"}` starts a saved flow in the
Job's project. Its result includes `flow_run_id`. Job success confirms dispatch.
Use `GET /factory/runs/{id}` to check the steps and final result.

- Keep a stable delivery ID when retrying a signed webhook. Check the existing run before repeating a side effect.
- A job’s `environment` array replaces its previous values. Send an empty array to clear it. Names beginning with `ORC_` are reserved.
- Use the [channel guide](./assistant.md#channel-replies) to choose a recipient and route before sending.

### Sessions, chat and terminals

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/sessions` | Recorded agent sessions |
| `GET` | `/sessions/{id}` | Session detail with events |
| `GET` | `/sessions/live` | List live sessions. Set `include_hidden=true` or `include_children=true` to expand results. |
| `GET` | `/sessions/live/{id}` | One discovered session, for the read-only viewer |
| `PATCH` | `/sessions/live/{id}` | Attach or detach a task, GitHub issue or pull request, rename (`display_title`), hide (`hidden`), or update an ORC chat's `notify`, `send_while_running`, model, effort or permission mode |
| `GET` | `/sessions/live/{id}/transcript` | Paged transcript |
| `GET` | `/sessions/live/{id}/analytics` | Analytics for the chat that owns this session |
| `GET` | `/sessions/live/{id}/artifacts` | Scratchpads, tasks, GitHub links and up to 20 recent associated flow runs (`flow_runs`). Optional `updated_at` for tasks and scratchpads and `started_at` for runs are Unix milliseconds |
| `GET` | `/sessions/live/{id}/pull-status?url=PR_URL` | Linked PR state, branch, head, checks and review decision |
| `GET` | `/sessions/live/{id}/pull-review?url=PR_URL` | Linked PR diff, reviews and discussion |
| `POST` | `/sessions/live/{id}/pull-review/comments?url=PR_URL` | Post a discussion comment, inline comment or reply to a linked PR at the supplied head |
| `GET` | `/sessions/live/{id}/cache` | Recorded prompt-cache usage |
| `GET` | `/sessions/live/{id}/subagents` | List subagents and their current activity. |
| `GET` | `/sessions/live/{id}/children` | Sessions this session started, each with its status and the same `working_children` / `waiting_children` / `stopping` rollup |
| `GET` `POST` | `/sessions/live/{id}/messages` | Read or queue a message for a live session (`mode`, `reply_to`) |
| `POST` | `/sessions/live/{id}/ui-actions` | Report the result of a pressed chat button (`press_id` and `results`, one entry per action with `action`, `params`, `outcome` and `error`); web chat only |
| `POST` | `/session-messages` | Queue a message from an agent session (`X-ORC-Session`) |
| `POST` | `/session-messages/{id}/cancel` | Cancel a queued message |
| `POST` | `/session-messages/{id}/move` | Reorder a queued message |
| `GET` | `/sessions/live/search` | Search sessions |
| `GET` | `/sessions/live/{id}/send-preview` | What a Send to host move would carry, and whether the session is eligible |
| `POST` | `/sessions/live/{id}/send-to` | Send a session and Git snapshot to another host. Review untracked files before sending. |
| `GET` | `/sessions/live/{id}/sends` | The session's send history, newest first |
| `GET` | `/sessions/archive` | Search archived session passages |
| `POST` | `/session-handoffs` | Start a session handoff |
| `GET` `POST` | `/chat/threads` | Chat threads; each carries `workingChildren` / `waitingChildren` (child work rollup) and `stopping` (a Stop was requested and the turn has not ended yet) |
| `GET` | `/chat/threads/{id}?window=tail` | Read the thread with its latest turns only (8 turns or 512 KiB). Tool output over 16 KiB is clipped and carries `resultChars`; `olderId` is the cursor for older messages. |
| `GET` | `/chat/threads/{id}/history?beforeId=…` | Read the stored page before a message id (20 turns or 1 MiB). `beforeId` in the reply is the next cursor; `before` takes over once stored messages run out. |
| `GET` | `/chat/threads/{id}/history?before=…` | Read an older page of the native transcript. |
| `GET` | `/chat/threads/{id}/tools/{toolId}` | Read one tool call with its full output. |
| `GET` | `/chat/threads/{id}/session` | Read native session state for the thread. |
| `GET` | `/chat/threads/by-message/{id}` | Find the thread holding a user message id (send recovery) |
| `POST` | `/chat/threads/{id}/fork` | Fork a chat at an assistant response |
| `GET` `PUT` | `/settings/assistant` | ORC Assistant provider, model, effort, runtime options, native tool allowlist, permission mode and handoff thresholds |
| `POST` | `/chat/assistant/thread` | The current ORC Assistant session, created on first use |
| `GET` | `/chat/threads/{id}/analytics` | Chat, tool, turn, context breakdown, cache and compaction analytics |
| `POST` | `/chat/stream` | Stream a chat turn |
| `GET` `POST` | `/terminals` | List / start terminals |
| `GET` `PATCH` `DELETE` | `/terminals/{id}` | Read / rename / kill |
| `GET` | `/terminals/{id}/git/status` | Git status of a terminal or chat-session checkout |
| `GET` | `/git/worktrees` | Checkouts of a repo |
| `GET` | `/git/branches` | Local, remote and default branches of a repo |

Open a local worktree in a terminal or chat session to receive live Git and file
updates for that checkout. Watching the parent repository skips nested
`.orc/worktrees` and `.claude/worktrees` folders, dependencies in `node_modules`,
and output in `.cache`, `.next` and `dist`.

#### Read session state

| Field | Meaning |
| --- | --- |
| `transcript_pending` | The process is visible before its transcript is available. |
| `waiting_for` | The session needs a permission decision, answer or dialog response. |
| `background_work` | A turn can be idle while a background command runs. |
| `working_children`, `waiting_children` | Check these counts before treating a parent’s work as finished. |
| `parent_id`, `spawned_from_id` | `parent_id` identifies a native subagent’s parent. `spawned_from_id` identifies the starter of an independent session launched by ORC or a coding agent. `starter` is set only for a run started from another session’s shell, such as `claude -p`. It adds the title and project of that session, which can be in another project. Display links grant no control rights. |

#### Send a turn

1. Check `GET /chat/models` and [backend capabilities](#agent-capabilities-and-steering).
2. Start the turn with `POST /chat/stream`. Keep the thread ID and client message ID.
3. If the stream disconnects, check `GET /chat/threads/{id}/live` before resending. Reuse the same client message ID only for the same submission.

An existing thread owns its host and working directory. To branch the conversation, use `POST /chat/threads/{id}/fork`. Review the new thread’s source before continuing.

### Human requests, rules and scratchpads

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/human-requests` | List / create (`question`, `approval`, `command`, `secret`) |
| `GET` | `/human-requests/{id}` | Agent read; marks non-secret answered responses seen (never returns raw secret values) |
| `GET` | `/human-requests/{id}/view` | Human review without delivery/read side effects |
| `POST` | `/human-requests/{id}/claim` | One-time secret delivery claim (`secret: true`); clears ephemeral values immediately |
| `POST` | `/human-requests/{id}/respond`, `/acknowledge`, `/cancel` | Answer and close |
| `GET` `POST` | `/projects/{id}/secrets` | List project secret metadata (never values) / create or rotate |
| `PUT` `DELETE` | `/projects/{id}/secrets/{name}` | Rotate or update metadata / delete a project secret |
| `POST` | `/projects/{id}/secrets/{name}/check` | Validate a project secret reference without revealing its value |
| `GET` | `/rules` | Rule history; `?cwd=` scopes to current policies covering a directory (hook clients), `?workspace=` exact match; `history_truncated` marks a full 200-row page |
| `GET` | `/rules/catalog` | Rule templates |
| `POST` | `/rules/check`, `/rules/activate`, `/rules/revert` | Validate / activate / revert |
| `GET` `POST` | `/scratchpads` | List / create |
| `GET` `PATCH` `DELETE` | `/scratchpads/{id}` | Read / update / delete (archives first; `?ttl_days=30` default, `0` deletes now) |
| `POST` | `/scratchpads/{id}/restore` | Cancel a scheduled deletion |

### System

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Health, version, uptime (no auth) |
| `POST` | `/auth/token` | Create an access token |
| `GET` `POST` `DELETE` | `/auth/session` | Web UI sign-in |
| `GET` `PATCH` | `/settings` | Workspace preferences |
| `GET` `PATCH` | `/settings/mcp` | MCP defaults and prompts |
| `GET` | `/backends` | List agent backends, availability and supported controls. |
| `GET` | `/setup` | First-run status: detected agents (installed / signed in / version / fix command), projects suggested from their session history, and the default agent |
| `GET` | `/events` | Resource-change event stream |
| `GET` `PUT` | `/ssh` | SSH execution host |
| `GET` | `/system/about` | Server version, platform, runtime, data folder, start time |
| `GET` | `/system/logs` | Recent structured daemon and worker logs (`lines`, `level`, `ns`, `q`, `source=orc\|daemon\|all`) |
| `POST` | `/system/restart` | Restart ORC |
| `POST` | `/system/shutdown` | Stop ORC gracefully: refuse new chat turns, drain the active ones, persist their session identity, then exit |
| `POST` | `/mcp/tool` | Run any MCP tool: `{ "name", "args" }` |
| `GET` | `/audit` | Central lifecycle and knowledge audit log |
| `GET` `POST` | `/integrations/connections` | spec-cli connections |

For live updates, subscribe to `/events`. After `ready`, refresh the affected resource on each `change` event.

### Notifications and audit

All paths below use the `/api` prefix and the normal API authentication.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/notifications` | Current history with optional `session_id`, `has_more` and the unread group count for the same scope; optional `project_id` (or `unassigned`) scopes both |
| `PATCH` | `/notifications/{id}` | Shared `{read?: boolean, dismissed?: boolean}` |
| `POST` | `/notifications/read` | Mark current notifications read. Optional `session_id` selects one session and optional `project_id` (or `unassigned`) scopes it |

Filter notifications with `unread=true`, or `action=true` for those that still need an answer. Use `GET /audit` to inspect actions by project, entity and time. Verify scope before combining project and global activity.

### GitHub issues

- `GET /github/issue-repositories` lists existing repositories for the selected scope.
- `GET /github/new-issue/options?repo=<owner/repo>&project_id=<project-id>` reads assignee, label, type, and milestone choices for a repository in the selected project.
- `POST /github/new-issue` creates an issue on GitHub in one of those repositories. It accepts assignees, labels, type, and milestone and reports any unconfirmed fields in `omitted_fields` on the created issue.
- `GET /github/issue-search?q=<keywords>&project_id=<optional-id>` searches the selected scope's known repositories.
- `GET /github/issue-detail?url=<issue-url>&page=<optional-page>` reads the issue and a page of comments live from GitHub.
- `GET /github/issue-detail/options?url=<issue-url>` reads repository label, assignee, milestone, and organization type choices.
- `GET /github/issue-detail/related?url=<issue-url>` reads related work and project links from GitHub.
- `PATCH /github/issue-detail?url=<issue-url>&expected=<updated_at>` updates supported issue fields. A stale timestamp or fields GitHub declined to change return `409`.
- `POST /github/issue-detail/comment?url=<issue-url>` posts a comment. If a request times out, refresh the issue before retrying.

### Agent capabilities and steering

Check `GET /chat/capabilities?agent=<id>&threadId=<id>` before offering controls. Capabilities vary by backend and session.

| POST under `/chat/runs/{id}` | What to send |
| --- | --- |
| `/permission` | `requestId` and `decision`. Use `approved` once, `session` only when allowed, or `denied` with optional feedback. |
| `/answer` | `requestId` and `answers` keyed by question ID. |
| `/steer` | A fresh `requestId` and `input` for the active turn. |
| `/cancel` | Stop the current turn and cancel pending requests. |

- **400** means the input is invalid. Check for empty answers or `allowSession: false`.
- **409** can mean the request already finished. Refresh the session before trying again.
- **`STEER_UNCONFIRMED`** means the message may have reached the agent. Inspect the transcript before resending.

Use `PATCH /chat/threads/{id}/config` with `sendWhileRunning: "queue"` to hold new messages for the next turn.

## Saved flows

All endpoints use the authenticated `/api/factory` prefix. See
[saved flows](./task-flows.md#saved-flows-in-assistant) for behavior.

| Method and path | Operation |
| --- | --- |
| `GET /flows`, `GET /flows/{id}` | Browse by optional `project_id` or read a revision. |
| `POST /drafts`, `GET /drafts/{id}` | Preview a definition with `project_id`, optional edit `flow_id` and `revision`, or `copy_from`. Retrieve changes and current validation errors. |
| `POST /drafts/{id}/simulate` | Supply `outcomes` as arrays in visit order and optional `input`. The trace includes `executions` used and `loops` with the estimated base cost, retry allowance and remaining budget at entry. No dispatch occurs. |
| `POST /drafts/{id}/save` | Save the reviewed draft. Preview again after a revision conflict. |
| `POST /runs` | Supply `project_id`, `flow_id` and a unique `key` per start. Optional `revision`, `input`, `task_id` and `budget` with `seconds` and `tokens`. Reusing the key returns the original run. |
| `GET /runs`, `GET /runs/{id}` | Filter by project, task or flow ID using `project_id`, `task_id` or `flow_id`. Read a run with its steps, evidence, linked tasks and budget usage. Loop steps can include `loop` with the gate, first visit, zero-based index, retry number and known total. |
| `POST /runs/{id}/answer` | Send a human decision with `step_id` and `outcome`. Reconciling an uncertain effect also requires a verified `summary`. |
| `POST /runs/{id}/cancel` | Cancel an active run and its children. |
| `POST /events` | Supply `project_id`, `flow_id`, delivery `key`, `event`, `correlation` and optional `payload`. Duplicate and unmatched events return `accepted: false`. |

## Usage

| GET route | Use |
| --- | --- |
| `/api/usage/report` | Filter by `agent`, `model`, `session_id`, `project_id` and time period. The report and each time bucket include estimated `cost` in USD split by plan, extra usage and unclassified requests. Check `unpriced_requests` and coverage. The latest observed `claude_limit` uses milliseconds for `observed_at` and Unix seconds for `resets_at`. |
| `/api/usage/quotas` | Read provider allowances and reset windows. Claude’s monthly window can include `credits` with `used` and `limit` in major currency units, `currency` and `decimal_places`. |
| `/api/sessions/live/{id}/cache` | Inspect recorded prompt-cache usage for one session. |

### Desktop preview

Use the authenticated `/api/desktop-preview` prefix. For agent calls, see [preview tools](./mcp.md#desktop-preview-tools).

| Route | Action |
| --- | --- |
| `GET /session` | Resolve a session by `session_id`. |
| `GET /attachment` | Pass `session_id` and `target` for an inline image or UTF-8 workspace file link, up to 800 KB. |
| `GET /file` | Read a workspace file by `session_id` and `target`. |
| `PUT /file` | Send `session_id`, `target`, `content` and `original`. On 409, reread before saving. |
| `GET /clients` | Find desktops viewing a session. Check `agent_access` and `browser_ready`. |
| `POST /requests` | Open a URL or file on one desktop. |
| `POST /browser` | Request a browser action from an opted-in desktop. |

## Proxy settings

Read `/api/settings/port-proxy` with `GET`. A `PUT` replaces the settings. **Changing settings stops all active forwards.**

## Dev-port forwards

| Method | Route | Behavior |
| --- | --- | --- |
| GET | `/api/sessions/{sessionId}/port-forwards` | List forwards and operator capabilities |
| POST | `/api/sessions/{sessionId}/port-forwards` | Create with `port`, `mode` (`hostname` or `path`), and optional `ttl_minutes` (default 60) |
| DELETE | `/api/sessions/{sessionId}/port-forwards/{id}` | Revoke access and active connections; keep dev server running |

Use [port proxy settings](./configuration.md#temporary-dev-port-proxy) to allow specific ports. Share launch links only with users who can sign in.

## Persistent agent inventory

| Method and path | Use |
| --- | --- |
| GET `/agent-instances` | List definitions, local folders and invalid entries |
| PUT `/agent-instances/{id}` | Supply `definition` and, for edits, the complete prior definition in `previous`. A stale edit returns 409 |
| POST `/agent-instances/{id}/thread` | Open or resume the current conversation |
| GET `/agent-instances/{id}/export` | Read a portable definition without runtime state or grants |

The SDK exposes `agentInstances`. See [Persistent agents](./assistant.md#persistent-agents).

## Shared global memories

Use `project_id: "@global"` to select shared records. Global writes need both API authentication and the [operator credential](./configuration.md#global-memory-operator) in `X-ORC-Memory-Operator`. For the SDK, set `memoryOperator`.

Use `PUT /api/memory-writers/{instance}` with `{"enabled":true}` to authorize a
provisioned named agent, or `{"enabled":false}` to revoke it. The SDK method is
`client.memories.setWriter(instance, enabled)`. The built-in Assistant needs no grant.
