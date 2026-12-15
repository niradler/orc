# MCP

HTTP (`/mcp`) and stdio support protocol revision `2026-07-28`. Start with
`server/discover` to learn which extensions ORC offers. Clients that start with
`initialize` can still use the 2025 protocol. Discovery uses the same HTTP
authentication and project scope as tool calls.

Start with [client setup](./connect-agents.md). Call `context` with the project name and confirm the result before making changes. Jump to [authentication](#auth), [client configuration](#client-config) or the [tool catalog](#tools).

## Transports

| Transport                    | Endpoint                    | Use when                                                   |
| ---------------------------- | --------------------------- | ---------------------------------------------------------- |
| HTTP (streamable, stateless) | `http://127.0.0.1:7700/mcp` | The agent can reach the ORC API; remote or Docker installs |
| stdio                        | `orc mcp`                   | The agent runs on the same machine as ORC                  |

The stdio server reads the local ORC database and calls the API for work only the daemon does (job runs, scheduling), so the daemon must be running. It finds the API through `ORC_API_BASE`, falling back to `api.host` / `api.port` from config.

HTTP clients that need to attribute work to a live agent session add
`?session=<session-id>` to the MCP URL or send an `X-ORC-Session: <session-id>`
header. ORC resolves the ORC live session id, an ORC chat id or the agent's
native id, and both direct MCP session tools and `tool_execute` sandbox calls
use it as the caller identity. ORC adds both `?session=<id>` and
`X-ORC-Session` (plus `ORC_SESSION_ID` in the agent process environment)
automatically to every chat, flow and job session it starts. Stdio MCP reads
`ORC_SESSION_ID` (or `CLAUDE_CODE_SESSION_ID`) from the agent's environment.

An authenticated HTTP connection without a session binding acts as a
**coordinator**. ORC creates (or reuses) one lightweight root chat session per
client name and binds the connection to it, so external orchestrators can use
`session_start`, `session_list`, `session_status`, `session_read`,
`session_send`, `session_wait` and `session_stop` without a pre-existing session
id. Name the client with `?client=<name>` or the `X-ORC-Actor-Name` header;
unnamed clients share the `mcp` coordinator. The name is self-declared
attribution, not isolation: any connection holding the API secret may claim any
name and then acts as that client's coordinator — its session, children, and
spawn budget. Bearer authentication against the shared API secret is the
security boundary. `session_start` and `session_list` return
`coordinator_session_id`, and `session_start` also returns the effective
Settings `defaults` (`agent`, `model`, `provider_id`); the coordinator's chat
settings are refreshed from the live defaults on every request, so children
inherit those same values even when the defaults change after the coordinator
was created. Manual edits to a coordinator thread's own chat settings do not
persist across MCP requests — bind with `?session=` for a fixed configuration.
Coordinator children default `notify` to `none` — follow them with
`session_wait`/`session_status`. There is no push channel to an external MCP
client: enabling a report (`notify: "all"`, or legacy `true` read as `all`)
only makes ORC run the coordinator session's own turn to process the note,
which is useful for a self-driving orchestrator and wasteful otherwise.

A coordinator can hand work to the Assistant or a persistent agent the same way
a person can: `session_send {"session_id":"assistant","mode":"queue"}` starts a
turn when it is idle, and `session_wait {"session_id":"<target>","until":"message"}`
returns the reply. When the turn stops on a question, `session_wait` asks the
caller: as `input_required` on its task when the call opted into the tasks
extension with form elicitation, or as live elicitation on stdio. The answer goes
back to the agent and the wait continues. A caller that cannot answer, declines,
or meets a secret question gets `pending_question` (the questions, `run_id`,
`request_id` and an `answer_link` to the chat). An agent client answers it with
`session_answer {"session_id","request_id","answers":{"q-0":"blue"}}`, or a person
answers at the link. ORC speaks MCP 2025-11-25, where Claude Code declares form
elicitation and no tasks, so a Claude Code client answers with `session_answer`. To limit what an
external client can do, give it an expiring access token or a `?mode=restricted` connection, which allows only `notify`.
The coordinator appears in Chat and Sessions like any root conversation, and
the same ownership guardrails apply: it can steer or stop only its own
descendants. The coordinator identity does not enable `speak` or desktop
preview tools; those follow the explicit session/preview binding. With no API
secret configured, unbound connections keep the explicit-identity requirement.
Coordinator creation is recorded in `audit_list` (entity `session`) with the
client name. A connection with a single default project roots its coordinator in that
project's folder, so children that inherit it start there. Without a default
project the coordinator is rooted on the installation's default execution
host (`ssh.host` in Settings) in that host's home folder, so children run where
the agent CLIs are installed and signed in rather than inside the ORC container;
changing the default host re-anchors existing coordinators on their next use.
Per-call `project`, `cwd` and `host` still choose the folder and machine for each
child, so one connection can drive projects dynamically.
Coordinators are not garbage-collected: each distinct client name permanently
leaves one root session and one audit entry, and unnamed connections share the
single `mcp` coordinator — including its ten-spawns-per-hour budget.

## Saved flow tools

Use `flow_catalog` with `templates: true` to discover starters and example inputs.
Search with `flow_list` using `source: "template"` and `q`.
Clone with `flow_preview`, passing a project name, `copy_from: "template:wiki-curator"`
and `definition: {"name":"release-wiki"}`. Overrides replace whole top-level fields.
See [Library and flow templates](./task-flows.md#saved-flows-in-assistant).

Use `flow_catalog` to find saved definitions. Supply the project name and
definition to `flow_preview`. Reopen a draft with `flow_draft`, explore visit
outcomes with `flow_simulate`, then commit the reviewed ID with `flow_save`.
Show a draft with `FlowPreview {draftId}` and an Assistant factory run with
`FlowPreview {runId}`. For the task flow shown by `flow_status`, pass that task's ID
as `FlowPreview {taskId}`. See [saved flows](./task-flows.md#saved-flows-in-assistant).

Use `flow_run` with a stable key, `flow_runs` for history, `flow_inspect` for
live evidence, `flow_signal` for correlated events and `flow_cancel` to stop.
Agent sessions use `flow_report` with their own `run_id`, `node_run_id` and
declared `outcome`. Include a concise `summary`, `evidence` references and
output `vars`. Human decisions stay in the authenticated UI or API.

## Dev-port proxy tools

| Tool | Inputs | Result |
| --- | --- | --- |
| `proxy_create` | `port`, `mode` (`hostname` or `path`), optional `ttl_minutes` (default 60), optional `session_id` | Forward with launch URL and expiry |
| `proxy_list` | Optional `session_id` | Session forwards and available operator capabilities |
| `proxy_stop` | `id`, optional `session_id` | Stop access and active proxy connections without stopping the app |

`session_id` defaults to the bound calling session. Unbound/coordinator
connections must supply the target session. Project-scoped connections cannot
manage forwards for sessions outside their selected projects. `proxy_list` is a
scriptable read; create and stop are serialized scriptable writes.

First start an HTTP dev server on loopback in the ORC daemon's network namespace.
Use `proxy_list` to inspect allowed ports, modes and TTL limits, then create a
forward. For path mode, create the forward first and configure the app's base
path from the returned URL before opening it. Tools do not rewrite app code or
start dev servers. The recipient of a shared launch link must sign into ORC.
See [port-proxy configuration](./configuration.md#temporary-dev-port-proxy).

The `github_sync` tool synchronizes a project's GitHub issues into ordinary ORC
tasks. Pass `project` (name), optional `config: { enabled, status_labels }`, and
`run` (default `true`). Set `run: false` to inspect or save configuration only.
Omitting `status_labels` uses the defaults; custom maps must contain every status
with distinct labels. The tool defaults to the connection's project and
requires the running API for configuration writes and sync. The result's `error`
is non-null for incomplete sync.

Imported issues use existing `task_list`, `task_get` and `task_update`; list/detail
output identifies GitHub issues and sync errors. Titles/descriptions stay managed
in GitHub. Status changes reconcile both ways on the next API sync cycle. See
[GitHub task synchronization](./task-flows.md#github-issues-as-tasks).

How agents connect to ORC's MCP server, how tool discovery works, and every tool it serves.

## Desktop preview tools

These tools require a connected Electron desktop viewing the requested ORC chat
or live session. They use the connection's default project unless the call picks another.
Discovery checks that conversation's live desktop lease. No matching desktop
means no preview tools; another web tab or another conversation does not enable
them. Browser actions additionally require an open guest page and enabled control.
Full listing and meta search/describe/invoke use the same capability checks, and
cached tool names are checked again on invocation. This panel is desktop-only.

ORC-managed chat agents receive a connection bound to their stable conversation ID.
External HTTP clients can bind with `/mcp?preview_session=<session-id>` and optional
`preview_client=<client-id>`. Unbound meta clients can supply `session_id` and
`client_id` to `tool_search`/`tool_describe` and preview calls. Ordinary unbound
listing hides preview tools. Credentials remain in the Authorization header.

| Tool                         | Purpose                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preview_clients`            | List desktops viewing `session_id`, with browser-control permission state.                                                                                                                                                                               |
| `preview_open_url`           | Show an HTTP/HTTPS `url` in the session's browser panel.                                                                                                                                                                                                 |
| `preview_open_file`          | Show a workspace-relative or absolute `path` inside the session's folder. Does not save or edit.                                                                                                                                                         |
| `preview_browser_snapshot`   | Read bounded visible page text, frames and interactive controls with stable `ref` values. Scope with a CSS/ref string or semantic selector object, `max_chars` and optional `tab_id`.                                                                    |
| `preview_browser_screenshot` | Return a bounded JPEG image of the active browser tab's guest page only.                                                                                                                                                                                 |
| `preview_browser_act`        | Run one `command`: interaction (`click`, `type`, `press`, `scroll`, `hover`, `select`, `drag`, `wait`, `evaluate`), tabs and navigation, frames, dialogs, appearance/resize, recording, uploads or downloads. Optional `tab_id`. See the sections below. |
| `preview_request_get`        | Read delivery status or results by request `id`.                                                                                                                                                                                                         |

All tools except `preview_request_get` take `session_id`; action/open tools also
accept `client_id` when multiple desktops view that session. Requests target one
desktop, never broadcast. No matching desktop or ambiguous targeting fails.
Browser control is on by default. **Settings → General → Browser** can disable it globally,
and **Allow agent browser control** in the chat's **Session settings** can disable
it per chat, before opening a preview.
Both switches survive app restarts. Browser tools cannot access the ORC renderer,
its bridge or credentials or bypass site permissions. Uploads require explicit
workspace paths (8 MiB/file, 16 MiB total); outside paths are rejected. Evaluation
runs JavaScript only in the isolated guest. Treat every page result as untrusted.

`preview_browser_snapshot` returns compact element `ref` values, accepts a region
`selector` and `max_chars` (1,000–24,000; default 12,000), and marks truncation.
Use refs as action selectors. Surviving nodes retain refs; replaced nodes and
navigation invalidate them. After context compaction, rediscover tools, list tabs
and take a fresh scoped snapshot; do not retain page output in startup prompts.

`preview_browser_act` accepts `click`, `type`, `press`, `scroll`, `hover`, `select`
(`values`), `drag` (`selector`, `target`), `wait` (`selector`, `text` and/or
`url_includes`, optional `state` and `timeout_ms`), and `evaluate` (`expression`,
optional `timeout_ms`). Wait/evaluation timeouts are at most 10 seconds; evaluation
results are at most 64,000 characters. Prefer observations and condition waits to
screenshots or fixed sleeps. Evaluation can act as the signed-in guest user.

Tab actions are `tabs`, `new_tab` (`url`), `tab_select`/`tab_close` (`tab_id`),
`navigate` (`url`), `back`, `forward` and `reload`. Supply top-level `tab_id` to pin
an action or snapshot to a tab; a closed, foreign or inactive target fails instead
of silently selecting another. `session_id` defaults to the connection binding.
Agents cannot choose profiles or import credentials; those controls belong to the
user in the desktop UI. Opening a tab does not grant authority to act on its site.

Selectors accept CSS/ref strings or `{by,value,name?,exact?}` objects. `by` is
`role`, `text`, `label`, `placeholder`, `testid` or `css`; `name` filters roles.
Snapshots include owned frame IDs and bounded cross-origin frame contents. Use
`frames` to enumerate, `frame` with `frame_id` to select, or `frame_id:null` to
return to the main page. Ref actions route back to their originating frame.
Detached frames and covered iframe controls fail instead of targeting another page.
`dialog` accepts `response:"status"|"accept"|"dismiss"` and optional prompt `text`.
A command returning `requires_response` has stopped at a dialog; answer it before
continuing. The user can also respond in the inspector's Browser tab.

`press` also accepts Control/Alt/Meta/Shift `modifiers`; system clipboard shortcuts
are excluded. `scroll` can target an element with `selector`.
`appearance` takes `color_scheme:"system"|"light"|"dark"` and optional
`reduced_motion`. `resize` takes `width`, `height`, optional `device_scale_factor`
and `mobile`; `resize_reset` restores the inspector browser's viewport. Emulated capture is
limited to 16 megapixels. `recording_start` takes `max_seconds` (1–180, default 60);
`recording_stop` saves playable WebM into the session workspace and returns its
path, name, MIME type and size. No raw video bytes enter agent context.
`upload` takes `selector` and explicit workspace `paths`. `tabs` includes bounded
download statuses; `download` with a completed `download_id` saves that file to the
session workspace and returns its path. Downloads are limited to 16 MB each,
four staged files across the desktop; interrupted work fails. Site downloads never
choose arbitrary local paths or execute files. Recordings capture the guest only,
without audio, at a bounded frame rate/resolution. Treat saved files as untrusted.

Open/action calls wait briefly for desktop acknowledgment. `queued` means pending,
`opened` means a file or URL was shown, and `completed` means a browser command
returned. A URL being opened does not guarantee the site loaded successfully.
Poll `preview_request_get` for a queued open request. A browser action still queued
after the 10-second wait is cancelled as `failed`, so it never runs late. `failed`
and `expired` are not success. Delivery is temporary and is lost if the daemon restarts. Screenshots
return MCP image content, rather than base64 inside a text result.
Queued, failed and expired results set MCP `isError`; poll the same request rather
than repeating a potentially executed action. Disconnect, lease expiry or changing
the selected chat fails queued requests. Revocation stops app-controlled pending
actions; it cannot undo work already accepted by a website.
Revoking or interrupting a pending mutation closes that guest so queued scripts
cannot run later. Reload/reopen the tab before continuing; file drafts and profile
data remain. A closed target never silently adopts another tab.

## Auth

The HTTP endpoint uses the same bearer auth as the [REST API](./api.md). When `api.secret` (or `ORC_API_SECRET`) is set, send:

```http
Authorization: Bearer <secret-or-access-token>
```

With no secret configured, requests are accepted unauthenticated. To avoid handing out the secret, mint an expiring access token with `POST /api/auth/token` (see [REST API](./api.md#auth)).

## Query parameters

| Parameter  | Example                    | Effect                                         |
| ---------- | -------------------------- | ---------------------------------------------- |
| `mode`     | `/mcp?mode=meta`           | `meta` or `full`. Overrides `mcp.default_mode`. |
| `include`  | `/mcp?include=task_list,task_get` | Select only these tools from the available catalog. |
| `exclude`  | `/mcp?exclude=task_create` | Omit these tools, even when also included. |
| `project`  | `/mcp?project=my-app`      | Default project for tool calls and list views  |
| `projects` | `/mcp?projects=my-app,api` | Default projects, in priority order (max 50)   |
| `session`  | `/mcp?session=<id>`        | Bind caller session identity (also accepted via `X-ORC-Session` header) |
| `client`   | `/mcp?client=grok-bot`     | Name the coordinator for an unbound authenticated connection            |

By default all otherwise available tools remain available. Pass each filter once with comma-separated, exact ORC tool names. Unknown names and empty entries return HTTP 400. In meta mode the wrappers stay available. The filters apply to the underlying tools in search, descriptions, direct calls, `tool_invoke` and scripts run by `tool_execute`. For example, `/mcp?mode=meta&include=task_list,task_get&exclude=task_get` leaves only `task_list`. External Spec operations are selected by their ORC wrapper names such as `spec_invoke`, not by individual external tool names.

Use these parameters to tailor a client's catalog. A caller can change the URL, so enforce access permissions separately on the server.

Project names are case-insensitive; unknown names are rejected. Use `project` or `projects`, not both. These are defaults, not a permission boundary: tools autofill the project when a call omits it, and any call may name a different project (or pass `projects`). Use `?project=` to skip repeating the same project, not to isolate clients.

For stdio, `orc mcp --mode meta` selects the shared discovery and invocation surface. `ORC_SESSION_ID` (or `CLAUDE_CODE_SESSION_ID`) attributes tool calls to an agent session.

### Team requests

With a configured connection, the private Assistant can call `team_ask` with `peer`, `project`, `agent` (default `team`) and `action` (`status` or `message`). Only `message` accepts a question in `message`. Use the same arguments and the returned `request_id` to recover a result. See [Team access](./assistant.md#team-access).

## Client config

HTTP:

```json
{
  "mcpServers": {
    "orc": {
      "url": "http://127.0.0.1:7700/mcp?project=my-app",
      "headers": { "Authorization": "Bearer <secret-or-access-token>" }
    }
  }
}
```

stdio:

```json
{
  "mcpServers": {
    "orc": {
      "command": "orc",
      "args": ["mcp"],
      "env": {
        "ORC_API_BASE": "http://127.0.0.1:7700",
        "ORC_SESSION_ID": "cursor"
      }
    }
  }
}
```

Per-agent setup: [Connect agents](./connect-agents.md).

## Modes

| Mode   | `tools/list` returns                                             | Default                  |
| ------ | ---------------------------------------------------------------- | ------------------------ |
| `meta` | Search, describe, invoke, and sandboxed execution when available | Yes (`mcp.default_mode`) |
| `full` | Every ORC tool with its schema                                   |                          |

Meta mode keeps the agent's context small. The agent discovers tools on demand:

| Meta tool       | Input                                                         | Returns                                                                                                                                                |
| --------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tool_search`   | `query?` or `queries?`, `limit`, `scriptable?`, `connection?` | Matching native tools plus external Spec tools labeled `[external: <connection>]`. No query lists the catalog by toolset and the external connections. |
| `tool_describe` | `name` or `names`, `connection?`                              | Descriptions, JSON input schemas and script availability; external tools are labeled.                                                                  |
| `tool_invoke`   | `name`, `arguments?`, `connection?`                           | Runs the tool (or an external Spec tool with `connection`); arguments are validated against its schema                                                 |
| `tool_execute`  | `code`, `timeout_ms?`                                         | Runs a bounded script and returns its result and logs.                                                                                                 |

In meta mode a direct call to a real tool name also works, so clients that already know a name skip discovery.

```text
tool_search({ query: "create task" })
tool_describe({ name: "task_create" })
tool_invoke({ name: "task_create", arguments: { title: "Fix login redirect", project: "my-app" } })
```

### Code execution in meta mode

Use the same `tool_search` and `tool_describe` for direct calls and scripts. Pick `tool_invoke` for one call and `tool_execute` to batch independent reads or reduce results before they reach the conversation. Check the target state before retrying a write because a script can fail after committing it. Execution is enabled by default for authenticated HTTP and local stdio. Set `mcp.code_execution` to `false` to disable it. Conversation-bound connections also serve `speak`.

ORC checks each scripted call against the calling session's workspace rules using the resolved target name and arguments. A block returns `FORBIDDEN`. An approval rule pauses execution until the user responds. If ORC cannot identify the caller and a protection rule could apply, invoke the target directly so the agent can enforce its rules.

Send `tool_execute` an object with `code` and an optional `timeout_ms`. The code is a JavaScript async function body with `await` and `return`.

| Inside the script                                             | What it returns                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await tools.search(query, { limit, offset, connection })`    | `{ tools, total, connections }` with names, short descriptions and read/write effects. External Spec matches carry `connection` and `external: true`; an empty query pages eligible tools and lists external connections.                                                             |
| `await tools.describe(name, { connection })`                  | Description, input JSON Schema, read/write effect, and output guidance where available. External tools are labeled `external: true` with their `connection`.                                                                                                                          |
| `await tools.call(name, args, { connection?, timeout_ms? })`  | Never throws: `{ ok: true, data, text }` on success (`data` is structured data for typed/JSON tools such as `task_list`, `flow_status`, `project_list`, `session_list`, `session_send`, plus raw `text`) or `{ ok: false, error: { code, message } }` on failure or per-call timeout. |
| `await tools.allSettled(calls, { connection?, timeout_ms? })` | Runs a batch of `{ name, args?, connection?, timeout_ms? }` descriptors or `tools.call(...)` promises concurrently and returns one `{ ok, ... }` envelope per item so a failure or timeout never discards successful results.                                                         |
| `tools.pick(objOrArray, keys)`                                | Projects an object or array of objects to only the listed keys before returning.                                                                                                                                                                                                      |
| `await tools.elicit(message, requestedSchema)`                | Ask for input with a form schema and return `{ action, content }` (`action` is `accept`, `decline` or `cancel`). Live connections use spec elicitation; stateless HTTP and background tasks route the question to ORC Notifications and configured chat channels. See [Elicitation](#elicitation). |

```js
const [tasks, jobs, missing] = await tools.allSettled([
  { name: "task_list", args: { limit: 6 } },
  { name: "job_list", args: {}, timeout_ms: 2000 },
  { name: "session_list", args: {} },
]);
return {
  tasks: tasks.ok ? tools.pick(tasks.data.tasks, ["id", "status", "title"]) : tasks.error,
  jobs: jobs.ok ? tools.pick(jobs.data.jobs, ["id", "name", "enabled"]) : jobs.error,
  children: missing.ok ? missing.data.sessions : missing.error,
};
```

Error codes on `{ ok: false, error: { code, message } }` distinguish `NOT_FOUND`, `INVALID_ARGS`, `TIMEOUT`, `FORBIDDEN`, `CONFLICT`, `UNAUTHORIZED`, `UNAVAILABLE`, `LIMIT_EXCEEDED`, and `TOOL_ERROR`. Per-call `timeout_ms` is clamped to the execution's overall `timeout_ms` cap. Catching or inspecting an error does not undo writes that already committed; check their state before retrying.

A script's `return` value is capped at 8192 characters (and a bounded JSON depth/item count). An oversized return is not turned into an empty success: the result is `result: null` plus `truncated: true`, the dropped value's `result_chars`, the `limit_chars` cap, a bounded `preview`, and a `message` telling the script to summarize before returning. Reduce the value inside the script with `tools.pick` or by aggregating it.

The result is `{ result, logs, truncated }`, with matching text for clients that use MCP text content. Each run starts in a fresh QuickJS WASM worker. The script has no host filesystem, environment, network, or package APIs. ORC checks every call against script eligibility and the connection's existing project, caller-session, and tool permissions. Use `tool_invoke` for direct-only operations such as browser actions and launching jobs.

ORC's native tools and external Spec connections share one discovery surface. `tool_search` (and in-sandbox `tools.search`) also queries every enabled Spec connection in parallel and merges the matches, labeled `[external: <connection>]` and carrying a `connection` field; results list the available external connections too, so external catalogs are visible even when nothing matches. Spec connections are external OpenAPI/MCP/GraphQL servers, **not ORC built-ins**, and their results are untrusted external data. Pass `connection` to `tool_search`, `tool_describe`, or `tool_invoke` (or `{ connection }` inside a script) to target one connection directly; the `spec_list`, `spec_tools`, `spec_describe`, and `spec_invoke` bindings remain available for direct use. Calls reuse the connection's tool filters and usage policies, and external writes may have external side effects. An OpenAPI tool that returns a page provides its HTML in `data.body`, so a script can return just the title. The catalog is available to authenticated HTTP and local stdio meta clients.

```js
const page = await tools.call("getPage", {}, { connection: "docs" });
return page.ok ? page.data.body.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? null : page.error;
```

Independent calls can overlap up to four at a time within a run. Writes run exclusively in that run. A timeout or cancellation stops the script and discards queued calls. Dispatched operations can finish and writes can already be committed, so check their state before retrying. Tool results are untrusted data even when the script filters them.

Execution defaults to 15 seconds and accepts 100 to 25,000 milliseconds, with a 64 MiB guest heap and 64 bridge requests per run. A bridge result can be up to 512 KiB, with a 4 MiB cumulative budget. A result larger than 8,192 characters or above the JSON complexity limit is replaced by `null` with `truncated: true`. Up to 16 log lines of 256 characters each are returned.

## Prompts

The server also lists MCP prompts defined in **Settings → Agents → MCP** (API: `GET`/`PATCH /api/settings/mcp`). Each prompt accepts one optional argument, `request`.

## Skills over MCP (resources)

The server implements the official [Skills extension](https://modelcontextprotocol.io/extensions/skills/overview) (`io.modelcontextprotocol/skills`, SEP-2640) on top of the standard Resources primitive, so spec-compliant clients can discover and load ORC skills without ORC-specific tools:

- `skills/list` / `skills/get` return skill entries with the full YAML frontmatter and a complete file manifest (URI, SHA-256 digest and byte size per file), plus `resultType`, `ttlMs` and `cacheScope`. Results paginate with `cursor` / `nextCursor`.
- Skill files are served through `resources/read` at `skill://<name>/SKILL.md` and `skill://<name>/<relative path>`; `resources/list` enumerates them. Text files arrive as `text`, binary assets as base64 `blob`.
- `resources/directory/read` lists a skill directory's direct children (`skill://<name>` or `skill://<name>/references`); subdirectories use `mimeType: "inode/directory"`.
- Unknown skills or files fail with JSON-RPC `-32602`.

Entries respect the connection's [project scope](#query-parameters), discovery visibility and effective (project-edited) `SKILL.md` overlays; manifests are computed from the exact bytes served, so hosts can verify integrity. Cache scope is `private` because entries depend on the connection's scope. The `skill_list` / `skill_read` [tools](#skills) remain available for existing agents.

## Tasks (long-running tool calls)

[Claude Code](https://code.claude.com/docs/en/mcp#what-a-call-needs-to-become-an-mcp-task)
decides whether each call can become a task. Discovery alone does not enable
background execution. Check the Tasks extension in the capabilities of the
individual call. Without opt-in, ORC returns the ordinary tool result.
This applies to direct calls and ORC tools reached through `tool_invoke`.
Pi’s `task_start` also sends `_meta["orc.dev/task"]` with an optional `ttlMs`
to request a handle even for a normally synchronous tool. This preference
requires the standard Tasks capability.

The server can return a durable **task handle** instead of blocking, so a client can disconnect and poll for the result later. Task state lives in the database and survives restarts; results stay available for a TTL after the task finishes. Two wire flavors share one store:

- **SDK task-augmented requests (2025-11-25):** the client opts in per call by sending `params.task` on `tools/call`. The server replies `{ task: { taskId, status, ttl, createdAt, ... } }`, the client polls `tasks/get`, and fetches the final payload with `tasks/result`. `tasks/list` and `tasks/cancel` are also supported. Any tool can be augmented this way.
- **Tasks extension (`io.modelcontextprotocol/tasks`):** the client opts in via `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`. The server then decides per call (server-directed) and returns `resultType: "task"` for long-running tools (`session_start`, `session_wait`, `job_run`, `tool_execute`); other tools still return synchronously. `tasks/get` carries the final `result` (or `error`) inline, `tasks/update` delivers mid-flight input, and `tasks/cancel` acknowledges with `resultType: "complete"`.

Statuses are `working`, `input_required`, `completed`, `failed`, `cancelled`. Cancellation is cooperative. Tasks are bound to the connection's [project scope](#query-parameters); a scoped connection cannot read another scope's tasks. Unknown or expired task IDs fail with `-32602`. A restart marks in-flight tasks `failed` with a clear status message rather than leaving them hanging.

porc's `OrcMcpClient` wraps v1 task-augmented calls: `callTask` returns a handle, `waitForTask` polls to a terminal state and fetches the payload, and `cancelTask` stops one. The Pi extension exposes the same operations as `task_start`, `task_status`, `task_result` and `task_cancel` ([Pi and porc](./pi.md)).

## Elicitation

The server can ask the user for input mid-call using standard MCP [elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation) (form mode). Inside `tool_execute`, a script calls `await tools.elicit(message, requestedSchema)` and resumes with `{ action, content }` after the user answers. The script should handle `decline` and `cancel` explicitly. Responses are coerced to the requested schema types (string, number, integer, boolean), and form mode never collects secrets.

ORC picks the transport that can actually reach the user:

- **Tasks with form support** return the question in `tasks/get`. Send the answer through `tasks/update`. You can reconnect through another client with the same project scope while the executor is running.
- **2025 stdio** clients with form support receive a standard `elicitation/create` request.
- **Synchronous HTTP and 2026 stdio calls, and tasks without form support,** cannot round-trip a server-initiated request. ORC creates a durable [human request](./human-requests.md) instead and delivers it to ORC Notifications, the web UI and configured Telegram/Slack channels. The `tool_execute` sandbox pauses its wall-clock budget while waiting (up to 5 minutes) and the answer resumes the same script. A single-choice schema becomes chat buttons; several fields ask for one JSON reply. Unanswered requests expire; the script receives `cancel`.

The durable request is bound to the calling agent session and project scope, so it appears with that session's notifications and expires with it. Set `ORC_MCP_ELICIT_WAIT_MS` to change the wait budget (1s–300s) and `ORC_MCP_ELICIT_NOTIFY` to choose channels (`telegram`, `slack`, `slack-user`; at most two).

## Calling tools over REST

Hook scripts and other non-MCP clients run any tool with:

```bash
curl -s -X POST http://127.0.0.1:7700/api/mcp/tool \
  -H "Authorization: Bearer $ORC_API_SECRET" -H "Content-Type: application/json" \
  -d '{"name":"context","args":{"project":"my-app"}}'
```

The response is `{ "result": "<tool text>" }`.

## Tools

Start each session with `context`.

### Core

| Tool             | Description                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `context`        | Compact context index: active tasks and the project's memories by priority                                                        |
| `search`         | Search knowledge base documents first, then memories and tasks                                                                    |
| `project_list`   | List all projects with id, status, `scope`, execution `host`, description and any scheduled deletion date                          |
| `project_create` | Create a project: unique name, optional description, status, tags, `scope`, execution `host` (`"local"` or SSH alias) and `git_remote_url`; returns the stable id, name and a UI link |
| `project_delete` | Delete safely: archive now, purge after `ttl_days` (default 30). `restore: true` cancels; `ttl_days: 0` deletes immediately       |

#### Reuse or create a project, then store project-scoped data

```text
project_list({})                                       // does a fitting project already exist?
project_create({ name: "my-app", description: "Shop rewrite" })   // only when none matches
memory_create({ project: "my-app", name: "api-port", description: "Dev API port", content: "7701" })
```

Names are unique case-insensitively: a duplicate `project_create` fails with a conflict that names the existing project's id, and a retry never creates a second one — reuse the reported id. `project_create` works on any authenticated connection, including one with a default `project`/`projects` (see [Query parameters](#query-parameters)).

Deletion always archives first, so a mistake stays recoverable. `project_delete({ project, ttl_days: 30 })` archives the project and schedules permanent removal 30 days later; `restore: true` cancels the schedule and reactivates it. `ttl_days: 0` deletes immediately and cannot be undone. At removal, tasks, jobs and sessions are kept without a project, while memories, scratchpads, project comments, secrets and the workspace environment are deleted. Knowledge bases and assigned skills must be deleted or reassigned first. Use `orc project archive <name>` for a plain archive with no deletion, and `orc project delete <name>` (`--now` to purge) for the same scheduled path from the CLI.

### Memory

Use `global: true` without `project` on any memory tool to target only explicitly shared
facts. Ordinary project reads, lists and context include global facts unless the project
has the same name locally. The local value wins even when the shared priority is higher.
List results identify the scope. Changes, history and revert always target one scope.

```js
memory_list({ global: true })
memory_read({ project: "my-app", name: "eta-zone" })
memory_create({ global: true, name: "eta-zone", description: "Estimate timezone", content: "UTC" })
```

Only a verified built-in Assistant turn or an explicitly granted persistent agent can
write globally through MCP. Use authenticated ORC chat. An external session ID alone
does not establish identity. Other agents can propose a change without publishing it
through `session_send({ session_id: "agent:assistant", mode: "notify", prompt: "Propose a shared convention to report ETAs in UTC." })`
where existing messaging permissions allow. Leave private notes out of proposals.

| Tool             | Description                                                      |
| ---------------- | ---------------------------------------------------------------- |
| `memory_list`    | List memories; without `project`, lists every accessible project grouped by project |
| `memory_read`    | Read a memory by name                                            |
| `memory_create`  | Save a short project or explicitly shared fact             |
| `memory_update`  | Update a memory's description, content or priority               |
| `memory_delete`  | Delete a memory that is wrong or no longer useful                |
| `memory_history` | Changes to a memory, newest first, with before/after state       |
| `memory_revert`  | Restore the state from before a change                           |

### Tasks

| Tool                | Description                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `task_list`         | List active tasks as a compact index                                                                                              |
| `task_get`          | Fetch task details by IDs: status, progress, git links, body, latest comments                                                     |
| `task_create`       | Create a task                                                                                                                     |
| `task_update`       | Update status, fields or git links, or add a comment                                                                              |
| `task_batch_create` | Create several tasks with dependency links atomically                                                                             |
| `task_link`         | List, add or remove links between tasks (`blocks`, `blocked_by`, `relates_to`, `duplicates`, `clones`, `subtask_of`, `parent_of`) |

### Flows

See [Task flows](./task-flows.md).

| Tool          | Description                                                                |
| ------------- | -------------------------------------------------------------------------- |
| `flow_list`   | List flow graphs (built-in and user)                                       |
| `flow_read`   | Read a flow definition: nodes, edges, limits, entry point                  |
| `flow_create` | Create a reusable user flow from JSON                                      |
| `flow_attach` | Attach a named flow or an inline graph to a task                           |
| `flow_status` | Active nodes, outcome ledger, visit counts and halt reason of a task's run |
| `flow_report` | Report your outcome with the current prompt's `node_run_id` to identify this execution |

### Goals

See [Task flows → Goals](./task-flows.md#goals).

| Tool          | Description                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `goal_create` | Start a goal: ORC loops a worker and an external check until it passes, within a budget          |
| `goal_status` | Live status by goal id or task id: iteration, stage, stall, tokens, last check and check history |
| `goal_stop`   | Stop a goal's flow and mark it stopped                                                           |

`goal_create` takes `objective`, `check` (shell command, exit 0 = met), optional
`metric_pattern`, `agents` (ladder order), `iterations`/`tokens`/`hours` budget,
`stall_limit`, `skill`, `project`, and `task` to attach to an existing task.
A default project applies when `project` is omitted; pass any project to work elsewhere.

### Knowledge bases

Ask Assistant to move selected documents, for example “Move Tide schedule from Alpha’s Reference KB to Beta’s Reference KB, keeping its history.” Assistant can find the two IDs with `kb_list` using `scope: "all"` and select documents with `kb_documents`. Check the source, destination, paths, IDs and revisions in the approval request. Approve within two minutes or decline to leave everything in place.

`kb_move` requires an active built-in Assistant chat and edit access to both project KBs. It moves 1–50 documents together, including revision history, uploaded originals and stable citations. Search in the destination becomes available as indexing completes. A changed selection or occupied path requires a fresh review. Wait for processing to finish first. Include cited documents, originals and derived documents together. Folder sources, KB assets and document comments cannot transfer across projects.

| Tool              | Description                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| `kb_list`         | Owning project or global scope, document counts and edit rights     |
| `kb_search`       | Search documents (exact title/path, full-text and vectors, fused)                  |
| `kb_evidence`     | Budgeted evidence pack of cited passages for a question                            |
| `kb_read`         | Read a document (whole, one section, a line range) or a passage by citation handle |
| `kb_documents`    | List documents in a knowledge base                                                 |
| `kb_move` | Request approval with `source_kb_id`, `destination_kb_id` and `document_ids` |
| `kb_write`        | Create a Markdown document or fully replace one                                    |
| `kb_add_url`      | Fetch a web page into a KB as a cited source (URL, fetch date, content hash); a known URL is refetched. Failed fetches leave a KB comment |
| `kb_document`     | Edit a document, refresh a URL source with `refetch`, move it to Trash with `delete`, or recover it with `undelete`                                                                |
| `kb_manage`       | Create, update or delete a knowledge base. Use `action: "enable_learnings"` with `project` to enable its Learnings KB and digest.                                          |
| `kb_comment`      | Comments on a KB or document: requests, corrections, sources to digest             |
| `kb_digest`       | Manage the digest agent. New schedules default to paused unless you pass `enabled: true`                                    |
| `kb_maintenance`  | Upkeep queue: stale derived documents, failed files, broken links                  |
| `digest_complete` | Finish an assigned digest run                                                      |

Deleting a document hides it from reads, search, lists and digests. Keep its ID and call
`kb_document` with `action: "undelete"` and `document_id` to recover the original ID, revisions,
comments and links. Its path stays reserved. Search resumes after reindexing.
The `restore` action still copies an earlier revision into a new revision.

Editors can also open **Trash** on the knowledge base overview. Deleted documents stay there
until restored or purged. After 30 days a signed-in dashboard editor can choose **Purge** and
type the exact path to permanently erase the document, revisions, comments and stored files.
Purge requires browser sign-in with API authentication configured. An interrupted purge can
be retried from Trash and cannot be undone. MCP cannot purge documents.
Deleting the entire knowledge base permanently removes its Trash too. Registered folder
copies continue to follow their folder's lifecycle.

### Skills

See [Skills](./skills.md). Spec-compliant clients can also use the standard [Skills over MCP resources](#skills-over-mcp-resources) surface (`skills/list`, `skills/get`, `resources/read`).

| Tool               | Description                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `skill_list`       | List installed skills (built-in and user)                                                      |
| `skill_read`       | Read a skill by name, a supporting file with `ref`, or a signed download with `download: true` |
| `skill_create`     | Create a user skill folder with `SKILL.md` and optional supporting files                       |
| `skill_update`     | Update effective `SKILL.md` instructions                                                       |
| `skill_file_write` | Edit or add a supporting text file of a user skill                                             |
| `skill_history`    | Instruction change history                                                                     |
| `skill_revert`     | Revert a skill change                                                                          |

### Agents and packages

See [Reusable agent packages](./agent-packages.md).

| Tool                   | Description                                                                                                            |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `agent_list`           | Discover shared APM `.agent.md` role profiles (not execution harnesses; see `session_start`'s `agent` for harness ids) |
| `agent_read`           | Read a profile: original YAML/Markdown, role, model, tools, handoffs                                                   |
| `agent_create`         | Create a shared, validated `.agent.md` definition                                                                      |
| `agent_update`         | Replace an agent definition                                                                                            |
| `agent_delete`         | Delete an agent definition                                                                                             |
| `agent_package_list`   | List shared OpenAPM and Agent Plugins packages                                                                         |
| `agent_package_read`   | Read a package manifest and file inventory, or one file with `ref`                                                     |
| `agent_package_import` | Import an intact package                                                                                               |
| `agent_package_update` | Replace a package's manifest and file set                                                                              |
| `agent_package_delete` | Remove a package from the shared catalog                                                                               |

### Jobs

| Tool           | Description                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------- |
| `job_list`     | List jobs with enabled state, trigger, run count and ID                                                         |
| `job_run`      | Trigger a job by name                                                                                           |
| `job_create`   | Create a job: `POST /jobs` fields plus `project`                                                                |
| `job_update`   | Change a job by `job` (id or name) with `PATCH /jobs/{id}` fields                                               |
| `job_delete`   | Delete a job by `job` (id or name) with its runs                                                                |
| `job_status`   | Run status, exit code and error; `logs: true` adds output                                                       |

An agent job runs a prompt on a schedule with its own agent, model and profile:

```json
{
  "name": "weekday-brief",
  "trigger_type": "cron",
  "cron_expr": "0 9 * * 1-5",
  "enabled": true,
  "action": {
    "type": "agent",
    "prompt": "Brief me on open tasks",
    "agent": "claude",
    "model": "claude-sonnet-4-5",
    "profile": "assistant",
    "permissions": "read_only"
  }
}
```

`job_create`, `job_update` and `job_delete` act only on jobs within the calling session's
permission mode: agent permissions or launch options above it are refused, and command jobs,
jobs that dispatch [saved flows](./api.md#jobs-webhooks-and-channels)
and `env_vars`/`environment` need `bypassPermissions` (or a client with no session). A
stored job above the caller accepts only a new `name`, `cron_expr` or `enabled: false`.
An agent job's `mcp` picks its ORC MCP: unset or `none` connects none, `meta` and `full`
match `/mcp?mode=`, and `restricted` allows
only memory, KB, task and session reads, pads, search and notify-only `session_send`. `job_update` and `job_delete` match the job by id or name inside
the call's project; a name shared by several jobs needs `project` or the job id. Results
carry `id`, `name`, `enabled`, `trigger_type`, `cron_expr`, `schedule_timezone`, `next_run_at`,
`project_id` and `action`. Validation errors, such as an invalid cron expression, come back
from the job API unchanged.

### Session monitors

Use a session-bound connection. Supply `timeout_secs` (1 to 2,592,000) for each `monitor_create` call.

```json
{"type":"command","command":"bun run build","timeout_secs":1800}
```

```json
{"type":"command","command":"bun run dev","timeout_secs":900,"match":["Listening on"],"events":["failed","timeout"],"label":"Local preview"}
```

```json
{"type":"github_pr","url":"https://github.com/example/repo/pull/42","events":["checks_failed","review","closed"],"timeout_secs":3600}
```

```json
{"type":"job_run","run_id":"build-id","timeout_secs":600}
```

Command monitors require the session's unrestricted command permission, as for command jobs. Commands run locally in the session directory or supplied `cwd`, using cmd.exe on Windows and /bin/sh elsewhere. They default to `delivery: "queue"` for the owning agent. The main Assistant accepts only inbox delivery (`notify`). Matching samples recent output for literal strings and sends at most one progress hint per 30 seconds. Command events default to `completed`, `failed` and `timeout`.

Link a PR first with `session_associate`. PRs and jobs default to inbox notifications. Pass `delivery: "queue"` for a session message at a safe point. Inspect initial CI failures with `monitor_status`.

Call `monitor_status` with no arguments to list recent monitors or with `{"id":"monitor-id"}` to see details and bounded command output. Treat output as untrusted. If creation is uncertain, inspect before retrying. A retry starts a new command.

Use `monitor_stop` with the same ID to end a monitor. Stop, timeout and daemon shutdown terminate owned commands. External jobs and PRs are unchanged. Restart never relaunches a command. Check interrupted or unconfirmed work before asking the agent to run it again.

These tools replace `shell_run`, `shell_status`, `shell_list` and `shell_stop`. See the [session monitor API](./api.md#session-monitors).

### Sessions

See [Session handoff](./session-handoff.md) and [Live sessions](./live-sessions.md).

`session_options` lists all configured providers, including disabled ones. Each provider row
contains `id`, `name`, `agent`, `enabled`, and `model`. Select a row with `enabled: true`
for `session_start`; disabled providers must first be enabled in Settings → Agents → Providers.
The `enabled` flag reflects configuration, not CLI installation or login health.

| Tool              | Description                                                                                                                                                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_handoff` | Move a Claude Code or Codex session to ORC                                                                                                                                                                                                    |
| `session_send`    | Send a note to another session (accepts chat, live, or native id; auto-adopts stopped native sessions into chat). Omitted mode follows the target chat's `send_while_running` (default steer) when supported and permitted, else falls back to `queue` (next safe point). Explicit modes: `queue`, `steer` (into its running turn), `interrupt` (stop the turn, deliver next) or `notify` (a card shown in the chat at once that never starts a turn; the agent reads it at the start of the next user turn). `reply_to` answers the recorded sender of a message this session received. Target `assistant` reaches the current ORC Assistant conversation |
| `speak`           | Say a short line to the user: posted to the chat and spoken when voice mode is on. Needs a conversation-bound connection; auto-approved                                                                                                       |
| `session_start`   | Start a headless child session with a prompt; `project` (inherits its folder and configured `host`), `cwd`, `host`, `worktree`, `profile`, `agent`, `provider_id`, `model`, `effort`, `permission_mode`, `send_while_running`, `notify` (`auto` default, `all`, `final`, `none`) and `report_to_parent` configure where, how and what it reports; returns its id at once |
| `session_status`  | Status of an ORC chat or discovered native session: last reply, queue, parent and children                                                                                                                                                    |
| `session_wait`    | Block until one or several sessions stop running, wait for a human, or reply                                                                                                                                                                  |
| `session_answer`  | Answer the question a session waits on (`pending_question` from `session_wait`)                                                                                                                                                               |
| `session_list`    | Unified, deduplicated, paginated list of ORC chats and discovered native sessions (`scope: all\|children\|chats\|native`, `project`, `parent`, `agent`, `status`, `host`, `include_hidden`, `q`, `sync`, `limit`, `offset`). Hidden sessions are omitted unless `include_hidden` is set |
| `session_update` | Update title, visibility, project, chat settings, or `notify` (effective at the next turn end). |
| `session_associate` | Attach or detach a task, GitHub issue or pull request. Set `target` to `{ "kind": "task", "id": "task-id" }`, `{ "kind": "github_issue", "url": "issue-url" }` or `{ "kind": "github_pr", "url": "pull-request-url" }`. A chat connection defaults to its current session. |
| `session_attach_image` | Attach a saved PNG, JPEG, GIF, WebP or BMP image up to 800 KB from the current session's workspace. In chat, the result appears in the message and Inspector image gallery. |
| `session_delete`  | Hide a failed, stopped or finished session you started so it leaves the default list; `restore: true` brings it back. This is the `session_update` hidden flag with a direct name; the transcript stays readable                                                                                       |
| `session_options` | Inspect effective session defaults, configured hosts, provider accounts, composer profiles, and (with `agent` or `include_models`) discovered models, efforts, and capabilities                                                               |
| `session_stop`    | Stop a started session's turn and, by default, the sessions it started                                                                                                                                                                        |
| `session_search`  | Search archived passages by archive `session` ID and turn time. ISO timestamps `after` (inclusive) and `before` (exclusive) exclude undated passages; `agent` accepts any supported harness id (`claude`, `codex`, `opencode`, `pi`, `cursor`, `gemini`, `copilot`, `qwen`, `droid`, `kimi`, `kiro`)                                                |
| `session_read`    | Read a cited archived-session passage or a page of turns; unarchived ORC chats and discovered native sessions fall back to their live transcript                                                                                              |
| `session_sync`    | Request a one-hour upload capability for local session sync                                                                                                                                                                                   |

For a retry of the same `session_send`, reuse its `request_id`. ORC returns
the original receipt without steering or interrupting the recipient again.
Give each new message a fresh ID. Use `reply_to` to answer a session request.
For a new assignment after a status card, send directly to the child's
`session_id`. See [Choosing a reporting pattern](./live-sessions.md#continue-or-message).

On a coordinator connection, `session_start` and `session_list` also return
`coordinator_session_id`, and `session_start` adds the effective Settings
`defaults` (`agent`, `model`, `provider_id`) on both success and preflight/start
errors. Its `agent` parameter names an execution harness — the schema enumerates
the built-in ids and accepts custom Settings agent ids. When `project` has a
configured execution `host`, `session_start` infers it automatically unless
`host` is passed explicitly.

### Scratchpads

| Tool         | Description                                                      |
| ------------ | ---------------------------------------------------------------- |
| `pad_list`   | List scratchpads: Markdown docs, Excalidraw diagrams, HTML pages |
| `pad_get`    | Read a scratchpad's header and raw file                          |
| `pad_create` | Create a scratchpad                                              |
| `pad_update` | Update a scratchpad or patch top-level fields of a JSON doc tagged `chat-data` |
| `pad_delete` | Delete a scratchpad; archives first, purges after `ttl_days` (default 30), `restore: true` cancels |

For a [live chat visual](./desktop-and-web.md#live-chat-visuals), create a `doc`
with `tags: ["chat-data"]` and a JSON object serialized into `content`. Call
`pad_update` with `{"id":"<pad-id>","if_revision":1,"patch":{"activeStage":"Test"}}`
to change a single field. Use the current revision from `pad_get` and reread on a
conflict. Omitted fields stay unchanged. Values replace whole fields, including
arrays and nested objects. A null value stores null. Supply a nonempty patch
without `content` or `via: "url"`. A full content update still replaces the file.

Deleting a scratchpad follows the same recoverable-delete rule as projects: the pad
stays readable and listed with its deadline until the purge. `ttl_days: 0` removes it
immediately. The REST API exposes the shared shape as `DELETE ?ttl_days` and
`POST /{id}/restore`, and the maintenance sweep purges due rows for every registered
resource.

### Human requests

See [Human requests](./human-requests.md) and [Command requests](./command-requests.md).

| Tool                        | Description                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------- |
| `human_request`             | Ask the user a question, approval, reviewed command, or multi-field secret request |
| `human_request_get`         | Read a request's state/answer; claims one-time secret delivery (`secret: true`)    |
| `human_request_acknowledge` | Acknowledge an answer after consuming it                                           |
| `human_request_snooze`      | Snooze a pending request until a future time or duration                           |
| `human_request_unsnooze`    | Wake a snoozed pending request immediately                                         |
| `command_request`           | Ask the user to run a command                                                      |
| `project_secret_list`       | List project secret references (`project/<name>`) and metadata only (never values) |

### Channels

| Tool                     | Description                                     |
| ------------------------ | ----------------------------------------------- |
| `channel_list`           | Configured channels, readiness and capabilities |
| `channel_targets`        | Approved destinations and aliases such as `me`  |
| `channel_send`           | Send a message through a channel                |
| `channel_message_get`    | Inspect a delivery receipt                      |
| `channel_message_update` | Edit an accepted message                        |

### Audit

| Tool         | Description                                                                                                              |
| ------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `audit_list` | Review audit entries (knowledge, task, job, rule, settings, terminal, auth), optionally by `entity_type` or `session_id` |

### Agent lifecycle

Pass `inventory_agent` to `session_start` to launch a temporary worker with a
named specialist, for example `studio/reviewer`. The separate `profile` argument
still selects a composer preset. The worker receives the profile instructions
and must satisfy both inherited and profile tool limits. This operation does
not install packages. To reach an existing persistent agent instead, use
`session_send` with the stable address `agent:<id>`. See [Persistent agents](./assistant.md#persistent-agents).
