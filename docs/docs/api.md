# REST API

## Saved flows

All endpoints use the authenticated `/api/factory` prefix. See
[saved flows](./task-flows.md#saved-flows-in-assistant) for behavior.

| Method and path                    | Operation                                                                                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /flows`, `GET /flows/{id}`    | Browse by optional `project_id` or read a revision.                                                                                                                                      |
| `POST /drafts`, `GET /drafts/{id}` | Preview a definition with `project_id`, optional edit `flow_id` and `revision`, or `copy_from`. Retrieve changes and current validation errors.                                          |
| `POST /drafts/{id}/simulate`       | Supply `outcomes` as arrays in visit order and optional `input`. No dispatch occurs.                                                                                                     |
| `POST /drafts/{id}/save`           | Save the reviewed draft. Preview again after a revision conflict.                                                                                                                        |
| `POST /runs`                       | Supply `project_id`, `flow_id` and a unique `key` per start. Optional `revision`, `input`, `task_id` and `budget` with `seconds` and `tokens`. Reusing the key returns the original run. |
| `GET /runs`, `GET /runs/{id}`      | Filter by project, task or flow ID using `project_id`, `task_id` or `flow_id`. Read a run with its steps, evidence, linked tasks and budget usage.                                       |
| `POST /runs/{id}/answer`           | Send a human decision with `step_id` and `outcome`. Reconciling an uncertain effect also requires a verified `summary`.                                                                  |
| `POST /runs/{id}/cancel`           | Cancel an active run and its children.                                                                                                                                                   |
| `POST /events`                     | Supply `project_id`, `flow_id`, delivery `key`, `event`, `correlation` and optional `payload`. Duplicate and unmatched events return `accepted: false`.                                  |

## Proxy settings

Authenticated `GET /api/settings/port-proxy` reads proxy settings;
`PUT /api/settings/port-proxy` replaces them using the shared
`PortProxySettingsSchema`. This is the API behind **Settings → Port proxy**.
Unknown fields and runtime/credential writes are rejected. Changed saves stop
all active forwards immediately, with no daemon restart. See
[proxy settings](./configuration.md#temporary-dev-port-proxy) for fields and limits.

## Dev-port forwards

These authenticated routes share the inspector and MCP lease manager:

| Method | Route                                          | Behavior                                                                                   |
| ------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| GET    | `/api/sessions/{sessionId}/port-forwards`      | List forwards and operator capabilities                                                    |
| POST   | `/api/sessions/{sessionId}/port-forwards`      | Create with `port`, `mode` (`hostname` or `path`), and optional `ttl_minutes` (default 60) |
| DELETE | `/api/sessions/{sessionId}/port-forwards/{id}` | Revoke access and active connections; keep dev server running                              |

A forward returns `id`, canonical `session_id`, `port`, `mode`, authenticated
`launch_url`, `preview_url`, and `expires_at` in Unix seconds. Open or share the
launch URL, not a preview hostname as an access credential. Listing includes
`capabilities.enabled`, a setup `reason`, `hostname_available`, `allowed_ports`
and `max_ttl_minutes`. The optional `project_ids` query limits session access to
those projects; a scoped MCP connection always supplies its project restriction.
Only sessions on the API execution host are supported.

Proxy traffic goes through `/proxy/{id}/` or a configured generated hostname.
Preview hosts are dispatched before ORC's own API/static/terminal routes, so an
app's `/api/*` belongs to that app. Hostname bootstrap uses the reserved
`/_orc_proxy/launch` POST path. See [configuration](./configuration.md#temporary-dev-port-proxy)
for enablement and compatibility requirements.

The ORC HTTP API: base URL, auth, the OpenAPI spec, the TypeScript SDK and the route groups.

## Base URL

| Item             | Value                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------- |
| Base URL         | `http://127.0.0.1:7700` (`api.host` / `api.port`, or `ORC_API_HOST` / `ORC_API_PORT`) |
| Route prefix     | `/api`                                                                                |
| OpenAPI 3.1 spec | `GET /openapi.json`                                                                   |
| Swagger UI       | `GET /docs`                                                                           |
| Health (no auth) | `GET /api/health`                                                                     |
| MCP endpoint     | `/mcp` (see [MCP](./mcp.md))                                                          |

Errors return `{ "error": "<message>", "code": "<CODE>" }` with a matching status, for example `VALIDATION_ERROR` (400).

## Auth

When `api.secret` (or `ORC_API_SECRET`) is set, every `/api/*` route, `/openapi.json` and `/docs` require one of:

| Credential      | How                                                         |
| --------------- | ----------------------------------------------------------- |
| API secret      | `Authorization: Bearer <secret>`                            |
| Access token    | `Authorization: Bearer <token>` from `POST /api/auth/token` |
| Browser session | Cookie set by `POST /api/auth/session` (web dashboard)      |

With no secret, the API is open. ORC logs a security warning when it binds a non-loopback host without a secret.

Create an access token:

```bash
curl -s -X POST http://127.0.0.1:7700/api/auth/token \
  -H "Content-Type: application/json" \
  -d '{"secret":"'"$ORC_API_SECRET"'","expires_at":1767225600}'
```

`expires_at` is Unix seconds; it defaults to `api.session_days` from now and is capped at 365 days.

Unauthenticated exceptions: `GET /api/health`, the sign-in routes, `POST /webhooks/{token}` (signed deliveries), `POST /webhooks/github-channels/{id}` (GitHub HMAC), and signed short-lived capability URLs (skill downloads, scratchpad content, session uploads).

### Team and A2A

Owner-authenticated `GET /api/settings/team` reads public settings. `POST /api/settings/team` accepts the discriminated operations in OpenAPI. Only `mint` returns an issued credential, once. API authentication must be configured.

The [ORC Team profile](./assistant.md#team-access) uses A2A 1.0 JSON-RPC over HTTPS with the `A2A-Version: 1.0` header. Use a scoped direct bearer or exchange the enrollment credential at the issuer’s `POST /a2a/token` with `{"destination":"<installation UUID>"}`. Use the resulting token at the destination’s authenticated `GET /a2a/agent-card.json` and `POST /a2a/jsonrpc`. The profile supports `SendMessage` with `configuration.returnImmediately=true`, a UUID message ID, role `ROLE_USER` and a single data part with source and target UUIDs, reported sender, agent, project, action, optional question and hop 1. Poll `GetTask` by ID. Streaming, push and cancellation are outside this profile.

## Usage

### Desktop preview

The desktop panel uses authenticated `/api/desktop-preview/*` routes:
`GET session?session_id=…` resolves a trusted session; `GET file?session_id=…&target=…`
reads bounded workspace text/images; `PUT file` saves text using
`{session_id,target,content,original}` and returns 409 if disk content changed.
Paths are constrained to that session's working folder and execution host.

`POST clients` registers `{client_id,session_id,agent_access,browser_ready}` and returns a
private lease. Renewal, `GET clients/{id}/requests`, `POST clients/{id}/close` and
`POST requests/{id}/ack` require `X-Preview-Lease` as well as normal API auth.
`GET clients?session_id=…` lists targets (`agent_access`, `browser_ready`) without
exposing leases. `POST requests` queues `{session_id,client_id?,kind:"url"|"file",target}`;
`POST browser` queues `{session_id,client_id?,command,tab_id?}` only for an opted-in
target with an open browser page (`browser_ready`), otherwise it returns 409.
`GET requests/{id}` reports `queued`, `opened`, `completed`, `failed` or `expired`.
`POST requests/{id}/cancel` fails a still-queued request so it never runs late; the
MCP server calls it when a browser action is still queued after its 10-second wait.
Queued work expires; it is not persisted across daemon restarts.

Browser files stay inside the session workspace: `POST artifact?session_id=…&name=…`
saves a browser download (octet-stream body), `POST recording?session_id=…` saves a
WebM recording, and `GET upload?session_id=…&target=…` returns a workspace file as
base64 for a browser upload. Artifact and recording bodies are capped at 16 MB.
See [MCP preview tools](./mcp.md#desktop-preview-tools) for browser commands and
permission behavior.

`GET /api/sessions/live/{id}/cache` returns numeric prompt-cache evidence recorded by
the agent: `latest` (including optional recorded time and a conservative
`may_be_cold_after` hint, `context_tokens` as the agent counts its context, and
`context_window` when the transcript records the model's window, as Codex does) and `totals`. Claude, Codex and Pi are read from the
stored native transcript; OpenCode is read from its own session database on the
execution host. Missing or unsupported evidence is `null`. No prompt text,
credentials or transcript paths are returned.
The route uses normal API authentication and the session's stored execution host;
clients cannot supply a file path. The SDK exposes `orc.sessions.cacheUsage(id)`.

`GET /api/sessions/live/{id}/analytics` returns the same analytics as the chat
route for the chat that owns this native session. It resolves the chat by the
session's source link, then by its native session id, and answers `404` when no
chat owns the session. The SDK exposes `orc.sessions.analytics(id)`.

`GET /api/usage/report` returns request-level usage for the selected period:
totals, per-agent and per-model distributions, UTC day or hour buckets, and
coverage for sessions that are not indexed yet or come from agents without
request-level usage. Query parameters are `days`
(`1`, `7`, `30` default, `90`, or `0` for all time), `granularity` (`day` default
or `hour`), and optional `agent` and `model` filters. Pass `model=__unknown__` to
select requests without a model. Each aggregate includes input, output,
cache-read, cache-write, reasoning and unsplit (`other`) tokens plus request,
session and estimated-request counts. Request and estimate counts are sums over
represented requests, so a daily rollup counts every request it stands for. Raw
requests are kept for 95 days; older usage is rolled up per session, UTC day and
model, so `days=0` still returns complete totals and distributions without
per-request rows. The route returns `Cache-Control: no-store`
and uses normal API authentication. The SDK exposes `orc.usage.report({ days:
"30" })`.

`GET /api/usage/history?days=30` remains available for clients that need imported
session lifetime totals grouped by agent and UTC session start date. `days`
accepts `7`, `30` (default), `90`, or `0`. These are session cohorts, not tokens
consumed during the period.

`GET /api/usage/quotas` returns local Codex, Claude and Alibaba Cloud quota windows
with percentage used, reset timestamps, availability and check time. Alibaba Cloud
appears when the Bailian CLI (`bl`) is installed. Requests share a 60-second
cache; `GET /api/usage/quotas?refresh=true` bypasses that cache and coalesces
concurrent reads. Model-scoped allowances remain separate windows; Alibaba Cloud
includes every reported token-plan period. None of these routes returns credentials. See
[Usage in Settings](./configuration.md#usage-in-settings) for indexing, estimate
and coverage limits. The SDK exposes `orc.usage.history("30")`,
`orc.usage.report({ days: "30" })` and `orc.usage.quotas()`.

## Pagination

`GET /api/projects`, `GET /api/jobs` and `GET /api/skills` take `limit` and `offset` and return `next_offset`; follow it until it is `null`. Projects and jobs default to 50 per page (max 100); skills default to 30 (max 500).

## Examples

```bash
H="Authorization: Bearer $ORC_API_SECRET"

curl -s -H "$H" http://127.0.0.1:7700/api/projects/by-name/my-app
curl -s -H "$H" "http://127.0.0.1:7700/api/tasks?status=doing&limit=20"
curl -s -H "$H" -X POST "http://127.0.0.1:7700/api/jobs/<job-id>/trigger?sync=true"
curl -s -H "$H" -H "Content-Type: application/json" -X POST http://127.0.0.1:7700/api/kb/search \
  -d '{"query":"rollback procedure"}'
```

## TypeScript SDK

`@orc/sdk` (`packages/sdk`) wraps the API. It reads `ORC_API_BASE` (or the configured host and port) and `api.secret` unless you pass them.

```ts
import { createOrcClient } from "@orc/sdk";

const orc = createOrcClient({
  baseUrl: "http://127.0.0.1:7700",
  secret: process.env.ORC_API_SECRET,
});
const { data, error } = await orc.tasks.list({ status: "doing" });
```

| Option       | Purpose                                                           |
| ------------ | ----------------------------------------------------------------- |
| `baseUrl`    | API origin, without `/api`                                        |
| `secret`     | Bearer secret or access token                                     |
| `project_id` | Active project for knowledge scope                                |
| `actor`      | `{ name, session_id }` attribution for knowledge reads and writes |
| `source`     | Call source for knowledge edit rights (`api` by default)          |

Every method returns `{ data, error }`; `error` is `{ error, code }` and never throws. Types generated from the OpenAPI spec live in `packages/sdk/src/openapi.gen.ts` (regenerate with `bun run generate` in `packages/sdk`).

## Route groups

All paths below are under `/api` unless shown otherwise. `GET /openapi.json` lists every route with its schema.

### Projects, tasks, flows and goals

| Method                 | Path                         | Purpose                                                                          |
| ---------------------- | ---------------------------- | -------------------------------------------------------------------------------- |
| `GET` `POST`           | `/projects`                  | List (`status`, `tag`, `limit`, `offset`) / create                               |
| `GET` `PATCH` `DELETE` | `/projects/{id}`             | Read / update / delete (archives first; `?ttl_days=30` default, `0` deletes now) |
| `POST`                 | `/projects/{id}/restore`     | Restore an archived project and cancel its scheduled deletion                    |
| `GET`                  | `/projects/by-name/{name}`   | Look up by name (case-insensitive)                                               |
| `GET`                  | `/projects/{id}/summary`     | Task, memory and job counts                                                      |
| `GET` `POST`           | `/projects/{id}/comments`    | Project comments                                                                 |
| `GET`                  | `/workspaces`                | Prepared workspaces (`project_id`, `path`)                                       |
| `GET` `POST`           | `/tasks`                     | List (`project_id`, `status`, `tag`, `limit`) / create                           |
| `POST`                 | `/tasks/batch`               | Create tasks with dependency links atomically                                    |
| `GET` `PATCH` `DELETE` | `/tasks/{id}`                | Read / update / delete                                                           |
| `GET` `POST`           | `/tasks/{id}/comments`       | Task comments                                                                    |
| `GET` `POST`           | `/tasks/{id}/links`          | Task links, both directions                                                      |
| `DELETE`               | `/tasks/{id}/links/{linkId}` | Remove a link                                                                    |
| `GET` `POST`           | `/flows`                     | List / create flow graphs                                                        |
| `GET`                  | `/flows/{name}`              | Read a flow                                                                      |
| `POST`                 | `/flows/validate`            | Validate without saving                                                          |
| `GET` `POST`           | `/tasks/{id}/flow`           | Get a task's run / attach a flow                                                 |
| `POST`                 | `/tasks/{id}/flow/resume`    | Resolve a human node                                                             |
| `POST`                 | `/tasks/{id}/flow/halt`      | Stop a running flow                                                              |
| `GET` `POST`           | `/goals`                     | List goals / start a goal (worker + external check loop)                         |
| `GET`                  | `/goals/{id}`                | Live goal status and check history                                               |
| `POST`                 | `/goals/{id}/stop`           | Stop a goal's flow                                                               |
| `GET`                  | `/tasks/{id}/goal`           | The goal attached to a task, or null                                             |
| `GET`                  | `/tags`                      | Unique tags across resources                                                     |
| `GET`                  | `/search`                    | Search all projects and resources                                                |

Projects accept an optional `workspace` object with `setup_script`, `dev_script`,
`setup_timeout_secs`, `port_base`, `port_count` and `env`. `env` is the same
`{ name, value, secret }` array as job environments: secret values are encrypted
at rest, read back as `value: null`, and retained when that saved `null`
placeholder is sent again. Omitting `workspace` on update preserves it; sending
one without a stored secret's value returns 400. An invalid or missing stored
value falls back to defaults: no scripts, a 900-second setup timeout, ten ports
starting from 3100, and no variables.

`GET /workspaces` returns workspace records with `setup_status`, `setup_output`,
the allocated `port_base`/`port_count` block, `preview_url` and the owning
project. Filter by `project_id`, or pass `path` for exactly one folder; a folder
inside a managed worktree returns that worktree's record. Records exist only for
projects with a setup script, a dev script or a custom port range. Setup runs
once per managed worktree; a project's main checkout gets a port block but no
setup.

### Memory

| Method                 | Path                                                                | Purpose                                            |
| ---------------------- | ------------------------------------------------------------------- | -------------------------------------------------- |
| `GET` `POST`           | `/memories`                                                         | List (`project_id`, `q`, `sort`, `limit`) / create |
| `GET` `PATCH` `DELETE` | `/memories/{name}`                                                  | Read / update / delete                             |
| `GET`                  | `/memories/{name}/history`                                          | Change history                                     |
| `POST`                 | `/memories/{name}/revert`                                           | Revert a change                                    |
| `GET`                  | `/memory-limits`                                                    | Size limits                                        |
| `GET`                  | `/memory-transfer/sources`                                          | Native memory folders                              |
| `POST`                 | `/memory-transfer/import`, `/memory-transfer/export` (+ `/preview`) | Import / export native memory files                |

### Knowledge bases

| Method                 | Path                           | Purpose                                                                                                                                         |
| ---------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET` `POST`           | `/kb/bases`                    | List / create knowledge bases                                                                                                                   |
| `GET` `PATCH` `DELETE` | `/kb/bases/{id}`               | Read / update / delete                                                                                                                          |
| `GET` `POST`           | `/kb/bases/{id}/documents`     | List / create Markdown documents                                                                                                                |
| `POST`                 | `/kb/bases/{id}/upload`        | Upload a file                                                                                                                                   |
| `POST`                 | `/kb/bases/{id}/bulk`          | Label, move or delete the selected documents                                                                                                    |
| `POST`                 | `/kb/bases/{id}/labels/manage` | Rename, merge or delete a label                                                                                                                 |
| `POST`                 | `/kb/bases/{id}/assets`        | Store a pasted image; returns its same-origin URL (`GET /kb/assets/{id}/{file}`)                                                                |
| `GET`                  | `/kb/bases/{id}/export/okf`    | Download a conformant OKF v0.3 bundle                                                                                                           |
| `GET` `PATCH` `DELETE` | `/kb/documents/{id}`           | Read / update / delete a document                                                                                                               |
| `POST`                 | `/kb/documents/{id}/edit`      | Partial edit against `expected_revision`                                                                                                        |
| `GET`                  | `/kb/documents/{id}/revisions` | Revision history                                                                                                                                |
| `POST`                 | `/kb/search`                   | Search (exact, full-text, vector, fused)                                                                                                        |
| `POST`                 | `/kb/evidence`                 | Budgeted evidence pack with citations                                                                                                           |
| `GET`                  | `/kb/citations/{handle}`       | Resolve `kb:<doc>@<rev>#<n>`                                                                                                                    |
| `GET` `POST`           | `/kb/bases/{id}/comments`      | Comments                                                                                                                                        |
| `GET` `PUT` `DELETE`   | `/kb/bases/{id}/digest`        | Digest agent (`PUT` accepts any backend; one that cannot enforce a tool whitelist runs the digest without it); `POST .../digest/run` starts one |
| `GET` `POST`           | `/kb/bases/{id}/sources`       | Synced local folders                                                                                                                            |
| `GET` `PATCH`          | `/kb/settings`                 | Parser and embedding settings                                                                                                                   |
| `GET`                  | `/kb/status`                   | Counts, jobs, embeddings, parsers                                                                                                               |

### Skills, agents and packages

| Method               | Path                                 | Purpose                                                                          |
| -------------------- | ------------------------------------ | -------------------------------------------------------------------------------- |
| `GET` `POST`         | `/skills`                            | List (`q`, `project_id`, `source`, `limit`, `offset`, `include_hidden`) / create |
| `GET` `DELETE`       | `/skills/{name}`                     | Read / delete                                                                    |
| `PUT`                | `/skills/{name}/instructions`        | Audited instruction edit                                                         |
| `PUT`                | `/skills/{name}/file`                | Edit or add a supporting file                                                    |
| `GET`                | `/skills/{name}/history`             | Instruction history; `POST .../revert` reverts                                   |
| `GET` `PUT`          | `/skills/{name}/projects`            | Project assignments                                                              |
| `POST`               | `/skills/{name}/download`            | Mint a ten-minute signed file download                                           |
| `POST`               | `/skills/discover`, `/skills/import` | Discover / import GitHub skills                                                  |
| `POST`               | `/skills/{name}/sync`                | Sync an imported skill                                                           |
| `GET`                | `/skills/local-agents`               | Skills in local agent folders; `POST .../import` copies them in                  |
| `POST`               | `/skills/export` (+ `/preview`)      | Export as native skill folders                                                   |
| `GET` `PUT`          | `/skills/settings/visibility`        | Discovery visibility                                                             |
| `GET` `POST`         | `/agents`                            | List / create agent profiles                                                     |
| `GET` `PUT` `DELETE` | `/agents/{id}`                       | Read / update / delete                                                           |
| `GET` `POST`         | `/agent-packages`                    | List / import packages                                                           |
| `GET` `PUT` `DELETE` | `/agent-packages/{name}`             | Read / update / delete                                                           |
| `POST`               | `/agent-packages/{name}/export`      | Export a package                                                                 |

### Session monitors

Authenticated routes under `/api` use the owner session. A session-bound caller may also manage descendants.

| Method | Path                      | Result                                                                                     |
| ------ | ------------------------- | ------------------------------------------------------------------------------------------ |
| POST   | `/monitors`               | Start a command or observe a linked PR or job. Returns `{monitor}` (201).                  |
| GET    | `/monitors?session_id=ID` | Owner and up to 100 monitors, active first                                                 |
| GET    | `/monitors/{id}`          | Monitor, elapsed seconds and optional command status, exit code, log path and bounded tail |
| POST   | `/monitors/{id}/stop`     | Stop the monitor, cancel pending messages and terminate its owned command                  |

```json
{
  "session_id": "owner",
  "source": { "kind": "command", "command": "bun run build", "label": "Build" },
  "timeout_secs": 1800
}
```

For [MCP examples](./mcp.md#session-monitors), move `type` to `source.kind` and put command, PR or job fields inside `source`. Keep `timeout_secs`, optional `delivery` and optional external polling `interval_secs` at the top level. Timeouts range from one second to 30 days. External polling defaults to 60 seconds with a minimum of 30. Each session can run 10 monitors, each project 50. Independent monitors may follow the same source.

PR events include `checks_failed`, `review`, `conflict` and `closed`. The first sample records existing CI failures without waking the agent. Closure or merge ends observation even on the first sample and sends an update if subscribed. Sampling covers up to 100 check contexts and 100 recent review threads.

[Monitor settings](./configuration.md#notification-audit-and-history-retention) default to seven days of finished history, 100 settled events per monitor and 10 MB of rotating output per new command. The log tail spans both files. Pending deliveries and unconfirmed stops are preserved. Avoid secrets in commands and output. Existing detached jobs remain accessible for inspection and stop under `/background-jobs`. New launches must use `/monitors`. Restart interrupts active monitors without replay. A `stop_failed` state means termination is unconfirmed. Verify the process before retrying.

### Jobs, webhooks and channels

For [channel replies](./assistant#channel-replies), use a route action such as
`{"type":"agent","agent":"default","instance_id":"assistant","project_id":"release","session":"continue"}`.
The instance's side session runs in its home project with its own provider, model, tools, permission mode and rules. Run settings such as `permissions`, `model` and `options` belong to worker routes and do not override a persistent agent’s settings.
Without `instance_id`, the route starts a project worker. Preview only checks rule matching.

| Method                 | Path                                         | Purpose                                                                                                                                                                                                                                  |
| ---------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET` `POST`           | `/jobs`                                      | List (`enabled`, `project_id`, `limit`, `offset`) / create                                                                                                                                                                               |
| `GET` `PATCH` `DELETE` | `/jobs/{id}`                                 | Read / update / delete. A knowledge base digest's job takes only `enabled`, `trigger_type`, `cron_expr` and `timeout_secs`; enabling it is allowed for any backend, warning when that backend cannot enforce the digest's tool whitelist |
| `POST`                 | `/jobs/{id}/trigger`                         | Run now; `?sync=true` waits and returns output                                                                                                                                                                                           |
| `GET`                  | `/jobs/{id}/runs`                            | Run history                                                                                                                                                                                                                              |
| `GET`                  | `/jobs/{id}/runs/{runId}/logs`               | Run logs                                                                                                                                                                                                                                 |
| `GET`                  | `/jobs/{id}/runs/{runId}/session`            | Resolve this run's native conversation; returns `{ session_id }` for the session viewer, or `null` if unavailable                                                                                                                        |
| `GET` `POST`           | `/webhooks`                                  | List / create webhooks                                                                                                                                                                                                                   |
| `PATCH` `DELETE`       | `/webhooks/{id}`                             | Update / delete                                                                                                                                                                                                                          |
| `POST`                 | `/webhooks/{token}` (no `/api`)              | Receive a signed job webhook                                                                                                                                                                                                             |
| `POST`                 | `/webhooks/github-channels/{id}` (no `/api`) | Verify and queue a GitHub channel comment                                                                                                                                                                                                |
| `GET`                  | `/channels/{id}/retries`                     | List retryable GitHub comments                                                                                                                                                                                                           |
| `POST`                 | `/channels/{id}/retries/{retryId}`           | Queue a retry for a failed GitHub agent startup                                                                                                                                                                                          |
| `GET`                  | `/channels`, `/channels/providers`           | Channels and providers                                                                                                                                                                                                                   |
| `POST`                 | `/channels/{id}/route-test`                  | Preview the first matching inbound rule, without invoking an agent                                                                                                                                                                       |
| `POST`                 | `/channels/messages`                         | Send a message to a fixed destination; `*` (any chat) destinations only carry replies and refuse API sends                                                                                                                               |
| `GET` `PUT`            | `/channels/notification-policy`              | Read/save global forwarding opt-in and ORC link origin                                                                                                                                                                                   |
| `POST`                 | `/channels/notification-preview`             | Test draft type/category/severity/outcome/project filters without sending                                                                                                                                                                |
| `GET`                  | `/channels/notification-deliveries`          | Recent delivery status and safe errors; `limit` 1–100                                                                                                                                                                                    |

A Job with `action: {"type":"flow","flow_id":"…"}` starts a saved flow in the
Job's project. Its result includes `flow_run_id`. Job success confirms dispatch.
Use `GET /factory/runs/{id}` to check the steps and final result.

Use `trigger_type: "task"` with a Flow action for a project's default automatic
work pickup. Each project can have one such Job. Set `enabled: true` to use it
when [automatic pickup](./configuration.md#agent_loop) is enabled. The Job
receives its task from the scheduler. Use the system Job for a manual pickup
check. Disable the project Job to pause pickup without reverting to a different flow.

Signed webhooks that target flows require a delivery ID (GitHub's
`X-GitHub-Delivery`, or `X-Orc-Delivery` or `Idempotency-Key` for generic hooks).
Provide a stable ID of 1–256 characters on retries. The Job passes the signed
JSON object as untrusted `webhook` data. Add `"correlation":"deployment.id"` to
the action to match on a nested string or integer. A second webhook Job with
the same flow ID and correlation path plus `"event":"deployed"` signals that
flow's event wait. The signal Job returns `accepted: false` when no active run
matches. Matched deliveries and their flow dispatches commit together.
The combined run input is limited to 64 KiB.

Within a flow, a `job` node references a script Job in the same project by
`job_id`. Its `inputs` object becomes JSON on stdin. A value like
`{"var":"webhook.deployment.id"}` reads from the run. ORC never substitutes
these values in shell commands. A node named `collect` publishes
`collect_job_run_id`, `collect_exit` and up to 16,000 characters of redacted
`collect_output`. The Job keeps its configured shell, environment, timeout,
host and directory overrides. Inherited directories use the flow workspace.
A `notify` node sends `message` to `channel` formatted as `connection/target`
and records the channel receipt. Unknown or partial delivery requires
reconciliation before proceeding.

Jobs accept optional `settings` and `environment` in create/update requests.
`settings` is replaced as a whole when supplied: `host` is an SSH alias, `null`
pins the local host, and omission follows the selected execution host; `timezone`
is an IANA timezone for cron. `shell` is `{ executable, args }`, with the script
appended as the final argument. `workspace` is
`{ mode: "directory" | "worktree", base_ref, cleanup_on_success }` for agent jobs.
Legacy jobs without settings retain their previous shell and directory behavior.
`inherit_project_directory: false` preserves a command job’s host working directory
when adding settings to a legacy job; new jobs otherwise inherit their project path.
The Jobs response includes `working_dir`, `settings`, `schedule_timezone` and a
timezone-aware `next_run_at` for enabled cron jobs.

`environment` is an array of `{ name, value, secret }`. Secret values are encrypted
at rest and read back as `value: null`; submitting that saved name with `secret: true`
and `value: null` retains its value. Omitting the array preserves all entries;
supplying an array replaces it, and an empty array clears it. Names are unique
(case-insensitive), `ORC_` names are reserved, and values are single-line. Exact
secret values are redacted from job logs and saved agent summaries. Legacy `env_vars`
inputs remain supported as nonsecret values; reads expose them through `environment`.
Do not supply both forms in one write. An agent action is `{ type: "agent", prompt }`
plus the agent spec shared with channel rules: `agent`, optional `model`, optional
`effort` (the model's reasoning effort, applied as that runtime's launch option),
`profile` (an agent profile used as the persona) and `options` (the validated launch
options for that agent), and `permissions`: `ask` (default), `read_only`, `accept_edits` or
`auto`. Jobs run unattended, so tool requests the level does not cover are denied.
`effort` is checked against the agent's own levels (Claude, Codex and Pi); OpenCode
accepts the model's live values, and agents without effort reject the field. An
action without `effort` keeps any effort already stored in `options`; send `""` to
clear it. Launch options that approve more than `permissions` allows are rejected.
Jobs saved with the older `backend` and `auto_approve` fields read back in this shape.

Job runs expose `session_id` for the audit record and `native_session_id` for the
provider identity. The run-session resolver checks run ownership and discovers only
that native conversation on its recorded execution host. It does not switch the
global execution host. Existing authentication protects both endpoints.

`GET /chat/models` returns each model's `id` and `label`, plus `description` and
`efforts` (supported effort values) when the agent reports them.
It also accepts optional `host` and `cwd` for a job destination.
Omit `host` to follow the selected host, use `__local__` to pin local, or supply an
SSH alias. An existing `threadId` owns its host/directory and rejects these overrides.
`GET /chat/commands?agent=` returns the agent's own slash commands and skills
(Claude, Codex and OpenCode; other agents return none) and `GET /chat/files?path=` lists one
folder under the working directory; both take the same `threadId`, `host` and `cwd`.

### Sessions, chat and terminals

| Method                 | Path                                                  | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`                  | `/sessions`                                           | Recorded agent sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GET`                  | `/sessions/{id}`                                      | Session detail with events                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET`                  | `/sessions/live`                                      | Top-level coding-agent sessions seen by the file watcher; `include_hidden=true` also returns hidden ones, `include_children=true` adds the subagent sessions of the listed ones at any depth (Claude Code, Codex, Cursor, OpenCode), each with `parent_id` set to its parent's id. `spawned_from_id` is the id of the session that started a top-level session as an independent one (Claude Desktop `start_session`). `model` is the model the transcript last reported and `permission_mode` the latest permission mode (Claude `permissionMode`, Codex `approval_policy/sandbox_policy`, OpenCode agent such as `build` or `plan`); both are `null` when unknown. `waiting_for` says why a session waits for a human (`permission`, `question` or `dialog`) and which `tool` waits (Claude permissions and questions; Codex `request_user_input` questions; OpenCode questions, with `tool` `null`); `background_work` is `true` while a session idles between turns with background work still running (Claude Code background shells); `working_children` and `waiting_children` count child sessions and native subagents with a turn in flight or parked on a human question or approval, so a parent whose own turn ended still reads as working while its children work — its `status` itself stays turn-truth |
| `GET`                  | `/sessions/live/{id}`                                 | One discovered session, for the read-only viewer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PATCH`                | `/sessions/live/{id}`                                 | Attach or detach a task, GitHub issue or pull request, rename (`display_title`) or hide (`hidden`) a live session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET`                  | `/sessions/live/{id}/transcript`                      | Paged transcript                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GET`                  | `/sessions/live/{id}/analytics`                       | Analytics for the chat that owns this session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET`                  | `/sessions/live/{id}/artifacts`                       | Scratchpads, tasks, GitHub issues and pull requests associated with the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET`                  | `/sessions/live/{id}/pull-status?url=PR_URL`          | Linked PR state, branch, head, checks and review decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET`                  | `/sessions/live/{id}/pull-review?url=PR_URL`          | Linked PR diff, reviews and discussion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST`                 | `/sessions/live/{id}/pull-review/comments?url=PR_URL` | Post a discussion comment, inline comment or reply to a linked PR at the supplied head                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET`                  | `/sessions/live/{id}/cache`                           | Recorded prompt-cache usage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET`                  | `/sessions/live/{id}/subagents`                       | The subagents a session ran at any depth, in start order, each with `tool_call_id`: the tool call that started it (null for Cursor, which records none), and `parent_id`: the subagent that spawned it, or null when the session itself did                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GET`                  | `/sessions/live/{id}/children`                        | Sessions this session started, each with its status and the same `working_children` / `waiting_children` / `stopping` rollup                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GET` `POST`           | `/sessions/live/{id}/messages`                        | Read or queue a message for a live session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST`                 | `/session-messages`                                   | Queue a message from an agent session (`X-ORC-Session`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST`                 | `/session-messages/{id}/cancel`                       | Cancel a queued message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST`                 | `/session-messages/{id}/move`                         | Reorder a queued message                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET`                  | `/sessions/live/search`                               | Search sessions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET`                  | `/sessions/live/{id}/send-preview`                    | What a Send to host move would carry, and whether the session is eligible                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST`                 | `/sessions/live/{id}/send-to`                         | Move a session to another ORC installation (destination URL, token, headers and project in the body; credentials are used for the request only). Orchestration failures return the recorded send with `status: error`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET`                  | `/sessions/live/{id}/sends`                           | The session's send history, newest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET`                  | `/sessions/archive`                                   | Search archived session passages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST`                 | `/session-handoffs`                                   | Start a session handoff                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GET` `POST`           | `/chat/threads`                                       | Chat threads; each carries `workingChildren` / `waitingChildren` (child work rollup) and `stopping` (a Stop was requested and the turn has not ended yet)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `GET`                  | `/chat/threads/{id}/session`                          | Native session state for a thread: `changed`, `running`, `workingChildren`, `waitingChildren`, `stopping`, the settled `live` status and queued human answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET`                  | `/chat/threads/by-message/{id}`                       | Find the thread holding a user message id (send recovery)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST`                 | `/chat/threads/{id}/fork`                             | Fork a chat at an assistant response                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET` `PUT`            | `/settings/assistant`                                 | ORC Assistant provider, model and handoff thresholds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST`                 | `/chat/assistant/thread`                              | The current ORC Assistant session, created on first use                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GET`                  | `/chat/threads/{id}/analytics`                        | Chat, tool, turn, context and compaction analytics                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST`                 | `/chat/stream`                                        | Stream a chat turn                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `GET` `POST`           | `/terminals`                                          | List / start terminals                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GET` `PATCH` `DELETE` | `/terminals/{id}`                                     | Read / rename / kill                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET`                  | `/terminals/{id}/git/status`                          | Git status of a terminal or chat-session checkout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GET`                  | `/git/worktrees`                                      | Checkouts of a repo                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `GET`                  | `/git/branches`                                       | Local, remote and default branches of a repo                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Chat streams include `turn` events with `startedAt` (Unix milliseconds), followed
at completion by `finishedAt`, `durationMs` and `outcome` (`completed`, `stopped`,
`interrupted` or `failed`). `interrupted` marks a turn a daemon restart cut short:
the provider session identity survives, so the next message resumes it. The same
optional `turn` object is persisted on assistant messages.
`durationMs` prefers the backend's reported duration and otherwise uses server
elapsed time. Replay includes the original start; legacy messages may omit `turn`.
Before a tool call, a `narration` event moves accumulated prose out of the current
reply and into its folded activity. Its `text` preserves that prose for expansion.

Assistant messages record the `model` that produced the turn when the session has
one selected; it is additive, so older transcripts simply omit it. Agents that
publish a checklist emit `plan` events with an `id`, an optional `title` and
`entries` (`id`, `status` — `pending`, `in_progress`, `completed` or `failed` —
and `content`). Providers re-send the whole plan, so a repeated identical update
changes nothing and an entry keeps one row as its status advances. A provider
without a plan signal emits no `plan` event. Stored activity kinds this build
does not know are kept as a `providerActivity` passthrough instead of being
dropped or failing the transcript.

A turn opens with a `thread` event carrying the conversation metadata and only
that turn's user message; the full transcript is read from `GET /chat/threads/{id}`.
`GET /chat/threads/{id}/analytics` counts messages, turns, tool calls and failures
from the stored chat transcript for every coding agent. When the agent's native
session records token usage, it joins per-request usage to each turn (`model`,
`usage`, `costUsd` and `usageSource`), summarizes session totals with an explicit
`unattributed` bucket, `byModel` breakdown, `cacheHitRate`, `cacheSavingsUsd` and
`totalCostUsd`, and adds context growth, cache reuse and compaction markers.
Pricing uses built-in defaults plus `preferences.model_pricing` overrides saved
through `PATCH /settings`; unpriced models return `costUsd: null`. Agents without
readable usage return `context.supported: false` with a reason instead of failing
the request.
`POST /chat/stream` accepts an optional `clientMessageId` (UUID) and stores it as
the user message id, rejecting a repeat with `409`. If a first send's response is
lost, poll `GET /chat/threads/by-message/{clientMessageId}` — `404` until the
server stores the message, then the full thread — and attach to
`/chat/threads/{id}/live` instead of sending the message again.

A first send may include `workspace` with `host`, `cwd`, `worktree` and `base`.
When `worktree` is true, the server creates an isolated `orc/<id>` worktree from
`base` (a local or remote-tracking branch already present in the checkout);
omitting `base` uses the checkout's current `HEAD`.

A send into a conversation whose turn is still running returns `409` with code
`SESSION_BUSY` and `details.canTakeOver` / `details.reason`. Resending the same
request with `confirmBusy: true` stops the turn this daemon owns, waits for its
transcript and terminal lease to be saved, and continues the same native session.
A turn owned by another live ORC daemon on this machine is refused either way;
a lease records its host and pid, and only a process on this host can be proven
live. While a daemon is shutting down, new turns are refused with `503` and code
`DAEMON_DRAINING`; the conversation stays resumable and the send can be retried
after the restart.

First sends reserve `clientMessageId` before agent and workspace preparation.
Repeating that ID without a thread returns `409` with code `CHAT_MESSAGE_EXISTS`,
including while preparation is pending. Recover the original thread by message ID;
retrying the same queued message does not start another turn. The web client bounds
recovery requests and backoff to 15 seconds, or 60 seconds after a server error,
header timeout or `CHAT_MESSAGE_EXISTS`, then pauses the message in its queue.

`POST /chat/threads/{id}/fork` copies the conversation up to one assistant
response into a new thread and returns it. It prefers the agent's native session
fork, which keeps the provider's own conversation, when the response is the latest
one and the adapter supports it (Claude, Codex, Pi, and ACP agents whose handshake
advertises `session/fork`). A native fork is deferred until the new chat's first
message, so no provider process starts for a fork you never use. Otherwise the new
chat replays a bounded context (100,000 characters) that includes text, summarized
tool calls, results, status entries and attachment names; the opening request is
kept when older messages are omitted.

The returned thread records `forkedFrom` (`threadId`, `messageId`, `mode` —
`native` or `context` — plus `sourceTitle`, `fallbackReason` and `partial` when
relevant), `forkPending` while a native fork has not started yet, and `forkContext`
(`messageCount`, `truncated`, `includesActivity`) for a context fork. A context fork
is rejected with `400` when the source has older native history ORC cannot read, so
the copy never silently drops the beginning of a long conversation. Forking is
rejected with `409` while the source or another turn is running.

`POST /terminals` accepts `project_id` to use that project's workspace environment
and ports, and `dev: true` to run its dev script in a shell terminal. A dev
terminal rejects an agent `kind` or `providerId`, and fails when the project has no
dev script. Terminal responses include `project_id`, `worktree_path`, `dev` and
`preview_url`. For a dev terminal, the first printed `http(s)` URL becomes
`preview_url` and stays until that terminal exits.

`GET /settings` returns `composer_revision` for `favorite_models` and
`composer_profiles`. A `PATCH /settings` that saves either must send that revision;
a stale one returns `409` so a save from another tab is never overwritten.

`POST /terminals` accepts `model`, `effort` and `permissionMode` for a new agent
terminal and maps them to the CLI's flags (see
[Terminal workspace](./terminal-workspace.md)). A choice the CLI does not support, or
any of them on a shell, dev, setup or resumed terminal, is rejected with `400`.

`POST /terminals` with `live_session_id` resumes that session's native CLI
conversation. Adding `fork: true` starts a new session from the same history
instead: Claude runs `--resume <id> --fork-session` and Pi runs `--fork <id>`. The
fork is a separate terminal with no live-session link, so the source row, its task
link and any resume terminal stay untouched. Backends without a native CLI fork
answer `400`; fork their conversation in chat instead.

`PATCH /sessions/live/{id}` accepts an `association` with an `action` of
`attach` or `detach` and a typed `target`. Use `{ "kind": "task", "id": "…" }`
for a task or `{ "kind": "github_issue", "url": "https://github.com/owner/repo/issues/42" }`
for an issue or `{ "kind": "github_pr", "url": "https://github.com/owner/repo/pull/42" }` for a pull request. Send the association separately from session settings. The same
session can have several associations. `GET /sessions/live/{id}/artifacts` lists
them alongside work created by the session. Attaching an issue does not write to
GitHub or create a task. `GET /github/issue?url=…` reads the current title and
state from GitHub using the existing credential configuration.
For settings, the route accepts `display_title` (a trimmed name of 1–200 characters, or null to fall back to the
agent's title) and `hidden` (true or false). `display_title` and `hidden_at` are
stored on the session row, so a re-sync that rewrites the agent title or notices
new activity keeps both. `GET /sessions/live` and `/sessions/live/search` omit
hidden rows unless asked with `include_hidden=true`.

All `/sessions/live/{id}` endpoints (`GET`, `PATCH`, `/status`, `/transcript`,
`/stop`, `/cache`, `/analytics`, `/children`) resolve any valid session
identifier: chat thread UUID, live gateway record ID, or native runtime ID
(such as `ses_...`). `GET /sessions/live/{id}/status` returns live mid-turn
activity (`last_activity_at`, `last_activity`, `activity_count`, advancing
`updated_at`), explicit `start_error` on spawn or turn failure, and cross-id
links (`native_session_id`, `live_session_id`). `GET /sessions/live/{id}/transcript`
falls back to the stored chat thread messages when no native transcript file is
present on disk, and `POST /sessions/live/{id}/stop` also stops discovery-only
live records that have no backing chat thread.

### Human requests, rules and scratchpads

| Method                 | Path                                                      | Purpose                                                                                                                                                        |
| ---------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET` `POST`           | `/human-requests`                                         | List / create (`question`, `approval`, `command`, `secret`)                                                                                                    |
| `GET`                  | `/human-requests/{id}`                                    | Agent read; marks non-secret answered responses seen (never returns raw secret values)                                                                         |
| `GET`                  | `/human-requests/{id}/view`                               | Human review without delivery/read side effects                                                                                                                |
| `POST`                 | `/human-requests/{id}/claim`                              | One-time secret delivery claim (`secret: true`); clears ephemeral values immediately                                                                           |
| `POST`                 | `/human-requests/{id}/respond`, `/acknowledge`, `/cancel` | Answer and close                                                                                                                                               |
| `GET` `POST`           | `/projects/{id}/secrets`                                  | List project secret metadata (never values) / create or rotate                                                                                                 |
| `PUT` `DELETE`         | `/projects/{id}/secrets/{name}`                           | Rotate or update metadata / delete a project secret                                                                                                            |
| `POST`                 | `/projects/{id}/secrets/{name}/check`                     | Validate a project secret reference without revealing its value                                                                                                |
| `GET`                  | `/rules`                                                  | Rule history; `?cwd=` scopes to current policies covering a directory (hook clients), `?workspace=` exact match; `history_truncated` marks a full 200-row page |
| `GET`                  | `/rules/catalog`                                          | Rule templates                                                                                                                                                 |
| `POST`                 | `/rules/check`, `/rules/activate`, `/rules/revert`        | Validate / activate / revert                                                                                                                                   |
| `GET` `POST`           | `/scratchpads`                                            | List / create                                                                                                                                                  |
| `GET` `PATCH` `DELETE` | `/scratchpads/{id}`                                       | Read / update / delete (archives first; `?ttl_days=30` default, `0` deletes now)                                                                               |
| `POST`                 | `/scratchpads/{id}/restore`                               | Cancel a scheduled deletion                                                                                                                                    |

### System

| Method                | Path                        | Purpose                                                                                                                                                                                                    |
| --------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`                 | `/health`                   | Health, version, uptime (no auth)                                                                                                                                                                          |
| `POST`                | `/auth/token`               | Create an access token                                                                                                                                                                                     |
| `GET` `POST` `DELETE` | `/auth/session`             | Web UI sign-in                                                                                                                                                                                             |
| `GET` `PATCH`         | `/settings`                 | Workspace preferences                                                                                                                                                                                      |
| `GET` `PATCH`         | `/settings/mcp`             | MCP defaults and prompts                                                                                                                                                                                   |
| `GET`                 | `/backends`                 | Agent backends and whether each can run, plus `tool_allowlist` for each: whether a session there can be restricted to an explicit tool whitelist (a knowledge base digest prefers one but runs without it) |
| `GET`                 | `/setup`                    | First-run status: detected agents (installed / signed in / version / fix command), projects suggested from their session history, and the default agent                                                    |
| `GET`                 | `/events`                   | Resource-change event stream                                                                                                                                                                               |
| `GET` `PUT`           | `/ssh`                      | SSH execution host                                                                                                                                                                                         |
| `GET`                 | `/system/about`             | Server version, platform, runtime, data folder, start time                                                                                                                                                 |
| `GET`                 | `/system/logs`              | Recent structured daemon and worker logs (`lines`, `level`, `ns`, `q`, `source=orc\|daemon\|all`)                                                                                                          |
| `POST`                | `/system/restart`           | Restart ORC                                                                                                                                                                                                |
| `POST`                | `/system/shutdown`          | Stop ORC gracefully: refuse new chat turns, drain the active ones, persist their session identity, then exit                                                                                               |
| `POST`                | `/mcp/tool`                 | Run any MCP tool: `{ "name", "args" }`                                                                                                                                                                     |
| `GET`                 | `/audit`                    | Central lifecycle and knowledge audit log                                                                                                                                                                  |
| `GET` `POST`          | `/integrations/connections` | spec-cli connections                                                                                                                                                                                       |

`/events` sends `ready`, then `change` events with `{ "resources": [...] }`.
`sessions` means a session's listed fields changed (status, title, model, project
and so on); `session-activity` means only its last activity or token counts moved.
When the server knows which sessions changed, the event lists them in `sessions`
(gateway, native and chat thread ids): `session-activity` with ids means their
transcripts moved, and `usage` with ids means their usage was indexed.
`desktop-preview` means a preview request is waiting for a desktop.


### Notifications and audit

All paths below use the `/api` prefix and the normal API authentication.

| Method  | Path                  | Purpose                                                                                                                  |
| ------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET`   | `/notifications`      | Current history, `has_more` and the unread count for the same scope; optional `project_id` (or `unassigned`) scopes both |
| `PATCH` | `/notifications/{id}` | Shared `{read?: boolean, dismissed?: boolean}`                                                                           |
| `POST`  | `/notifications/read` | Mark current notifications read; optional `project_id` (or `unassigned`) scopes it                                       |

Listing accepts `limit` (1–100, default50), `offset` (default0) and
`unread=true|false` (defaultfalse). Each notification includes a generic `type`,
`source_id`, `title`, `body`, `level` (`needs-you` or `done`), nullable `project_id`,
internal `path`, `requires_action`, and millisecond timestamps `created_at`,
`expires_at`, `read_at`, `dismissed_at` (the last two nullable).
Expiry and dismissal do not mutate the source request. SDK methods are
`client.notifications.list`, `.update` and `.markAllRead`.

`GET /audit` accepts `entity_type` (`notification`, `human_request`, `project_secret`, `job_run`,
`task`, `settings`, `job`, `rule`, `terminal`, `auth`, `memory`, `skill`, `kb`), `session_id`, `since` (Unix seconds),
`limit` (1–100, default50), and `project_id` or `scope=global|all`.
`scope=all` includes project and global entries. `snapshot=preview` substitutes
a bounded marker for snapshots larger than4096 bytes; default `full` preserves
the original snapshot. The Audit UI uses previews and displays the latest100
matching events. Audit timestamps use Unix seconds. Both notification and audit
reads enforce their configured retention periods; see [Notifications](./notifications.md).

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

`GET /backends` includes a versioned `capabilities` object for each integration.
`GET /chat/capabilities?agent=<id>&threadId=<optional-thread-uuid>` returns
`{ backend, capabilities }` without starting a provider. Capability flags describe
resume, model selection, image input, tool output, approvals, questions, live
permissions, native interruption, steering, MCP, fork and rollback. `subagents` is
`true` for agents whose chats stream a live subagent tree (Claude, Codex, OpenCode)
and absent for the rest. `approvalFeedback` is `true` when a denial can carry a
reason to the agent (Claude, Codex, direct ACP agents such as OpenCode).
`source` is `adapter`, `negotiated` or `unknown`;
unsupported and unknown operations are false.
Chat SSE emits `capabilities` events and persists negotiated values with the thread.

`GET /chat/github-issue/sessions?url=<issue-url>&projectId=<optional-project-id>`
lists sessions linked to a GitHub issue. `POST /chat/github-issue/start` opens an
active linked chat or creates one in a new worktree. It accepts an issue `url`
and optional `title`, `projectId`, `taskId`, checkout `cwd`, `fresh`, and
`delaySeconds` (0 to 60, default 10). If a matching checkout needs to be
selected, it returns `409 ISSUE_CHECKOUT_REQUIRED`.

`POST /chat/threads/{id}/issue-start` accepts `{ "action": "edit" | "send" }`.
Edit releases the queued prompt to the composer. Send makes it eligible for the
next available chat worker. Both return `409` if the prompt already started.

`POST /chat/runs/{id}/permission` answers a pending `permission_request` with
`{ "requestId": "...", "decision": "approved" | "session" | "denied", "feedback"?: "..." }`.
`session` also answers the same request automatically for the rest of the
conversation. A request with `allowSession: false` (the agent asked not to remember it,
an ACP agent offered no `allow_always`, or an ORC rule requires a human answer) rejects
`session` with `400` and is never answered automatically. `feedback` (up to 4000
characters) is the reason sent with a denial; sending it with another decision returns
`400`. A request that is no longer pending returns `409`.

`POST /chat/runs/{id}/answer` answers a pending `question_request` with
`{ "requestId": "...", "answers": { "<question id>": ["..."] } }` and returns
`{ ok: true, message }`, where `message` is the user message recorded in the
conversation: one readable line per question, secret answers shown as `(hidden)`
and a sole dismissal as `(dismissed)` (a dismissal reads even for a secret
question, since it is the user's own action; alongside real values the dismissal
sentinel is dropped). Recording means accepted for delivery: an inbox-backed
question resolves on the inbox write, and a later native delivery failure
surfaces in the inbox. A request that is no longer pending returns
`409`; missing or empty answers return `400`.

`POST /chat/runs/{id}/cancel` stops the running turn and returns `{ ok: true }`; a run
that already finished returns `409`. On interrupt-capable backends (Pi, Codex,
OpenCode and Cursor over direct ACP) it sends the native interrupt and keeps the session resumable, so
the next send continues the same conversation; on Claude and ACPX it closes the agent
process. Pending approvals and questions are cancelled either way.

`POST /chat/runs/{id}/steer` takes `{ "requestId": "<uuid>", "input": "Focus on the failing test" }` and
returns the updated conversation once the message is dispatched into the active
native turn. The web chat calls it by default when a steering-capable backend is
responding; the conversation's `config.sendWhileRunning` (`"steer"` by default or
`"queue"`) decides what Enter/Send does. `PATCH /chat/threads/{id}/config` takes at
least one of `agentOptions` or `sendWhileRunning`; `sendWhileRunning` applies while
a turn is running, while `agentOptions` waits for it to finish. Codex, Claude and Pi
confirm native acceptance before returning; OpenCode
over direct ACP has no steer acknowledgment, so a later refusal is reported as a
status message and steering is turned off for that turn. It
requires a live steering-capable session (Codex, Claude, Pi and OpenCode over direct
ACP); stale and unsupported runs return `409`, and so does a run with an
unanswered approval or question, so a new message never reaches the agent in place of
the answer. The web chat queues it until the turn ends. A `409` with the code
`STEER_UNCONFIRMED` means the text may already be in the conversation, so the
client must not send it again as a new turn; a plain `CONFLICT` means nothing was
delivered and the message can be queued instead.
It keeps the original native thread and turn. Empty input is invalid. These routes
use the same authentication as the rest of the API. The SDK exposes
`client.chat.capabilities(agent, threadId?)` and `client.chat.steer(runId, input, requestId?)`.
Reuse the same request ID and input when retrying. A duplicate ID with different
content returns `409`; a live run accepts at most 32 distinct steering requests.
The message is recorded at dispatch — the moment it was sent is its place in the
transcript, independent of when the agent acknowledges delivery. An initial save
failure sends nothing. Unconfirmed delivery is retained in history and cannot be
resent with the same ID; a delivery-status save failure reports a warning while
keeping the saved intent. An agent that explicitly refuses the text rolls the
record back (a plain `CONFLICT`); clients reconcile the transcript at turn end.

A steer or an answer joins the running turn without ending it, and the transcript
keeps chronological order: the assistant prose streamed before the human message
is sealed as its own assistant message above it, and the rest of the turn follows
below. Chat SSE emits an `interjection` event carrying the recorded user message
at that point, then a slim `thread` event naming the run and a `turn` event with
the turn's start time; a reattach replays only the events after the interjection,
because the sealed prose is already stored, and re-emits any approval or question
still pending so a replay cutoff never hides a prompt the turn waits on. A tool
call (including same-id updates), plan or subagent that spans the split keeps its
entry in the segment that started it; its result updates that segment rather than
starting a nameless copy below. Once the agent's event stream ends the turn is
closed to interjections: a new steer is refused (queue it instead), and a late
answer confirmation appends below the completed reply instead of sealing a copy
of it.

## Persistent agent inventory

Authenticated operator endpoints under `/api` share the definition contract used
by boot and the Agents view. Sessions use the scoped delivery tools.

| Method and path                    | Use                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- |
| GET`/agent-instances`              | List definitions, local folders and invalid entries                                                       |
| PUT `/agent-instances/{id}`        | Supply `definition` and, for edits, the complete prior definition in `previous`. A stale edit returns 409 |
| POST`/agent-instances/{id}/thread` | Open or resume the current conversation                                                                   |
| GET`/agent-instances/{id}/export`  | Read a portable definition without runtime state or grants                                                |

The SDK exposes `agentInstances`. See [Persistent agents](./assistant.md#persistent-agents).
