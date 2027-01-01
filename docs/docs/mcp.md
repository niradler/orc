# MCP tools for agents

[Connect your client](./connect-agents.md) and check the project before making changes. In **meta** mode, start with these calls.

```js
tool_invoke({ name: "context", arguments: { project: "shop" } })
tool_search({ query: "session" })
tool_describe({ names: ["session_send", "session_wait", "session_answer"] })
```

[Delegate work](#delegate-work) · [Setup](#transports) · [Tool catalog](#tools) · [Background calls](#tasks-long-running-tool-calls)

## Delegate work

Send a question to Assistant or address a persistent agent as `agent:<id>`. In meta mode, pass each argument object to `tool_invoke`.

```js
session_send({
  session_id: "assistant",
  mode: "queue",
  prompt: "Which shop tasks need my review?"
})
```

Use `message.target_session_id` from the receipt to wait for the reply.

```js
session_wait({ session_id: "<target-session-id>", until: "message" })
```

| Result | Next action |
| --- | --- |
| Reply | Read the message and follow any task links. |
| Form or `input_required` | Answer in the client. The wait continues. |
| `pending_question` | Open `answer_link` or call `session_answer` with the returned IDs. |

For example, if the agent asks which release to review, use the question’s actual ID and an allowed answer.

```js
session_answer({
  session_id: "<session-id>",
  request_id: "<request-id>",
  answers: { "q-0": "April" }
})
```

Use the private form for sensitive input. Keep secrets out of messages and tool arguments.

## Transports

| Transport | Endpoint | Use when |
| --- | --- | --- |
| HTTP (streamable, stateless) | `http://127.0.0.1:7700/mcp` | The agent can reach the ORC API; remote or Docker installs |
| stdio | `orc mcp` | The agent runs on the same machine as ORC |

Keep the daemon running for jobs and scheduling. Set `ORC_API_BASE` if the local client needs a different API address.

`orc mcp` uses the running ORC server when `api.secret` is configured, so each connected app adds only a small process. Otherwise it runs on its own with the same tools.

- **Started the server later?** Restart the MCP connection in your app to switch to it.
- **Server restarted?** Calls in progress return an error, then the connection recovers by itself.
- **Running on its own?** `orc mcp` prints the reason to stderr, which most apps show in their MCP log.
- **Limit the tools** with `orc mcp --include task_list,task_get` or `--exclude task_create`.

## Auth

Use [REST authentication](./api.md#auth). Give external clients expiring tokens. Without a configured secret, HTTP requests can reach ORC without signing in.

```http
Authorization: Bearer <secret-or-access-token>
```

## Client config

Generate a snippet in **Settings → Connections → Integrations → MCP server**. Replace the example project with an existing one. Supply credentials through your client’s secret settings.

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
        "ORC_API_BASE": "http://127.0.0.1:7700"
      }
    }
  }
}
```

## Query parameters

| Parameter | Example | Effect |
| --- | --- | --- |
| `mode` | `/mcp?mode=meta` | `meta` or `full`. Overrides `mcp.default_mode`. |
| `include` | `/mcp?include=task_list,task_get` | Select only these tools from the available catalog. |
| `exclude` | `/mcp?exclude=task_create` | Omit these tools, even when also included. |
| `project` | `/mcp?project=my-app` | Default project for tool calls and list views |
| `projects` | `/mcp?projects=my-app,api` | Default projects, in priority order (max 50) |
| `session` | `/mcp?session=<id>` | Bind caller session identity (also accepted via `X-ORC-Session` header) |
| `client` | `/mcp?client=grok-bot` | Name the coordinator for an unbound authenticated connection |

Choose either `project` or `projects`. Supply each filter once with comma-separated tool names. Exclusions win. URL filters control discovery and do not enforce permissions.

### Session identity

- **ORC-managed sessions** already carry their identity.
- **External HTTP clients** can supply `X-ORC-Session` or `?session=` to bind a conversation.
- **Local stdio clients** use `ORC_SESSION_ID` or `CLAUDE_CODE_SESSION_ID`.
- **Authenticated HTTP clients without a binding** get a coordinator. When authentication is disabled, supply an explicit identity for session operations.

### Coordinator limits

| Question | Behavior |
| --- | --- |
| Who owns the work? | `session_start` and `session_list` return `coordinator_session_id`. A coordinator can steer or stop its own descendants. |
| What does the name do? | Each name reuses a persistent root and audit entry. Names are self-declared and provide no isolation. |
| What if I omit the name? | Unnamed clients share the `mcp` coordinator and its ten starts per hour. |
| Where does work run? | A single default project supplies its folder. Otherwise ORC uses the default host’s home folder. Override with `project`, `cwd` or `host`. |
| Which model runs? | Check `defaults` in the start result. New calls use current Settings defaults. |
| How do I get results? | Poll `session_status` or `session_wait`. Child notifications default to `none`. |

A coordinator alone cannot use `speak` or control a desktop preview. For notification-only messaging, use `mode=restricted` and `session_send` with `mode: "notify"`.

### Team requests

From the private Assistant, use `team_ask` with the configured `peer`, `project` and `agent`. [Connect installations](./assistant.md#team-access) first.

## Modes

| Mode | `tools/list` returns | Default |
| --- | --- | --- |
| `meta` | Search, describe, invoke, and sandboxed execution when available | Yes (`mcp.default_mode`) |
| `full` | Every ORC tool with its schema | |

Meta mode keeps the agent's context small. The agent discovers tools on demand:

| Meta tool | Input | Returns |
| --- | --- | --- |
| `tool_search` | `query?` or `queries?`, `limit`, `scriptable?`, `connection?` | Matching native tools plus external Spec tools labeled `[external: <connection>]`. No query lists the catalog by toolset and the external connections. |
| `tool_describe` | `name` or `names`, `connection?` | Descriptions, JSON input schemas and script availability; external tools are labeled. |
| `tool_invoke` | `name`, `arguments?`, `connection?` | Runs the tool (or an external Spec tool with `connection`); arguments are validated against its schema |
| `tool_execute` | `code`, `timeout_ms?` | Runs a bounded script and returns its result and logs. |

### Code execution in meta mode

Use `tool_execute` to filter results or batch independent reads. Check each result before acting. A timeout does not undo completed writes.

| Inside the script | What it returns |
| --- | --- |
| `await tools.search(query, { limit, offset, connection })` | Find tool names and available connections. |
| `await tools.describe(name, { connection })` | Description, input JSON Schema, read/write effect, and output guidance where available. External tools are labeled `external: true` with their `connection`. |
| `await tools.call(name, args, { connection?, timeout_ms? })` | Check `ok` before reading `data` or `error`. |
| `await tools.allSettled(calls, { connection?, timeout_ms? })` | Run independent calls and inspect each result. |
| `tools.pick(objOrArray, keys)` | Projects an object or array of objects to only the listed keys before returning. |
| `await tools.elicit(message, requestedSchema)` | Request a form and check the returned action. |

```js
const [tasks, jobs, missing] = await tools.allSettled([
  { name: "task_list", args: { limit: 6 } },
  { name: "job_status", args: {}, timeout_ms: 2000 },
  { name: "session_list", args: {} },
]);
return {
  tasks: tasks.ok ? tools.pick(tasks.data.tasks, ["id", "status", "title"]) : tasks.error,
  jobs: jobs.ok ? tools.pick(jobs.data.jobs, ["id", "name", "enabled"]) : jobs.error,
  children: missing.ok ? missing.data.sessions : missing.error,
};
```

## Prompts

Manage prompts in **Settings → Agents → MCP**. Use `prompts/list` to discover them.

## Skills over MCP (resources)

| Action | Method |
| --- | --- |
| Find instructions | `skills/list` or `skills/get` |
| Read a file | `resources/read` with `skill://<name>/SKILL.md` |
| List files | `resources/directory/read` with `skill://<name>` |

## Tasks (long-running tool calls)

Clients supporting background calls can request a task handle. Check the result before polling. Ordinary calls return synchronously.

| Client | Request | Finish |
| --- | --- | --- |
| SDK task support | Send `params.task` on `tools/call` | Poll `tasks/get`, then fetch `tasks/result`. |
| Tasks extension | Advertise `io.modelcontextprotocol/tasks` on the call | For `resultType: "task"`, poll `tasks/get` for the result or error. |

Use `tasks/cancel` to request cancellation. Check the final status before retrying.

## Elicitation

For tasks with forms, read the question with `tasks/get` and respond via `tasks/update`. Compatible stdio clients can display a live form. For a paused session, follow the [pending question instructions](#delegate-work).

## Calling tools over REST

Hook scripts and other non-MCP clients run any tool with:

```bash
curl -s -X POST http://127.0.0.1:7700/api/mcp/tool \
  -H "Authorization: Bearer $ORC_API_SECRET" -H "Content-Type: application/json" \
  -d '{"name":"context","args":{"project":"my-app"}}'
```

The response is `{ "result": "<tool text>" }`.

## Saved flow tools

1. Find a starter with `flow_list({ catalog: "templates" })`.
2. Pass a project, `copy_from: "template:wiki-curator"` and `definition: { name: "release-wiki" }` to `flow_preview`.
3. Reopen with `flow_preview({ draft_id })`, check routes by adding `outcomes` and save the reviewed draft with `flow_save`.
4. Start `flow_run` with a stable key. Use `flow_status` with `saved_runs: true` for history and `run_id` for evidence.

Use `flow_signal` for a matching event or `flow_cancel` to stop. Agents report their `run_id`, `node_run_id` and `outcome` through `flow_report`. Human decisions belong in the dashboard or API.

## Dev-port proxy tools

| `proxy` action | Inputs | Result |
| --- | --- | --- |
| `create` | `port`, `mode` (`hostname` or `path`), optional `ttl_minutes` (default 60), optional `session_id` | Forward with launch URL and expiry |
| `list` | Optional `session_id` | Session forwards and available operator capabilities |
| `stop` | `id`, optional `session_id` | Stop access and active proxy connections without stopping the app |

Start the service on loopback where the daemon can reach it. Check [allowed ports](./configuration.md#temporary-dev-port-proxy) with `proxy({ action: "list" })`. Supply `session_id` on an unbound connection.

## Desktop preview tools

Send your message from ORC Desktop to use its panel and embedded browser. Each turn targets the window that sent it. A regular web chat does not get those controls, even when the conversation is also open on desktop. For browser actions, open a page and allow control in **Settings → General → Browser** and **Session settings**.

For files on either platform, use `session_attach` and include the returned link in your reply. Click a workspace file link to open it in the Inspector. Images appear inline.

| Tool | Purpose |
| --- | --- |
| `preview_status` | List desktops viewing `session_id`, with browser-control permission state. Pass a request `id` to read its delivery status or result. |
| `preview_open` | Show an HTTP/HTTPS `url` in the session's browser panel, or a workspace-relative or absolute `path` inside the session's folder. Does not save or edit. |
| `preview_read` | Read bounded visible page text, frames and interactive controls with stable `ref` values. Scope with a CSS/ref string or semantic selector object, `max_chars` and optional `tab_id`. Use `format: "screenshot"` for a bounded JPEG of the active tab's guest page. |
| `preview_browser_act` | Send a browser command to the selected tab. Use the tool schema for supported actions. |

- For a separate external MCP client, request desktop access explicitly with `?preview_session=<session-id>`. Select `preview_client` if several desktops are connected. Passing a session ID as a tool argument does not enable desktop tools.
- A connection bound by `session` or `X-ORC-Session` uses the current chat turn's desktop window. ORC ignores `preview_session` and `preview_client` for that connection, so a preview target cannot change the caller's identity.
- Use a fresh snapshot to find a control’s `ref`. Inspect the result after each action. Treat page content as untrusted.
- Upload only explicit workspace paths, up to 8 MiB per file and 16 MiB total.

## Tools

Use `tool_describe` for required arguments, allowed values and defaults. Availability depends on the connection and project.

### Core

| Tool | Description |
| --- | --- |
| `context` | Compact context index: active tasks and the project's memories by priority |
| `search` | Search knowledge base documents first, then memories and tasks |
| `project_list` | List all projects with id, status, `scope`, execution `host`, description and any scheduled deletion date |
| `project_create` | Create a project: unique name, optional description, status, tags, `scope`, execution `host` (`"local"` or SSH alias) and `git_remote_url`; returns the stable id, name and a UI link |
| `project_delete` | Schedule removal, restore a pending deletion or purge immediately. |

#### Save a project fact

```text
project_list({})
project_create({ name: "my-app", description: "Shop rewrite" })  // Only if the project is missing
memory_create({ project: "my-app", name: "api-port", description: "Dev API port", content: "7701" })
```

Reuse an existing project on a name conflict. `project_delete` schedules removal after 30 days by default. Set `restore: true` to cancel. **A zero-day deadline is permanent.** Reassign knowledge bases and skills first.

### Memory

Project facts override shared facts with the same name. Use `global: true` without `project` to read only shared facts. Global writes require a verified Assistant turn or an explicitly authorized persistent agent.

| Tool | Description |
| --- | --- |
| `memory_list` | List memories; without `project`, lists every accessible project grouped by project |
| `memory_read` | Read a memory by name, or its changes newest first with `history: true` |
| `memory_create` | Save a short project or explicitly shared fact |
| `memory_update` | Update a memory's description, content or priority, or restore the state from before a change with `revert` |
| `memory_delete` | Delete a memory that is wrong or no longer useful |

### Tasks

| Tool | Description |
| --- | --- |
| `task_list` | List active tasks as a compact index |
| `task_get` | Fetch task details by IDs: status, progress, git links, body, latest comments |
| `task_create` | Create a task, or several with dependency links atomically with `tasks` |
| `task_update` | Update status, fields or git links, add a comment, or manage links with `link` |

`task_update` with `link` lists, adds or removes links (`blocks`, `blocked_by`, `relates_to`, `duplicates`, `clones`, `subtask_of`, `parent_of`). Attach a pad from the same project with:

```js
task_update({ id: "TASK_ID", link: { action: "add", target: { kind: "pad", id: "PAD_ID" } } })
```

Use `remove` with the same target to detach it. `link: { action: "list" }` includes pads and the watched task when available. Pass `link` without other changes.

Use `github_sync` with `project` to import [GitHub issues](./task-flows.md#github-issues-as-tasks). Pass `run: false` for configuration only. Check `error` before relying on imported tasks.

### Flows

See [Task flows](./task-flows.md).

| Tool | Description |
| --- | --- |
| `flow_list` | List flow graphs (built-in and user). `catalog` lists saved flows (`saved`) or starters (`templates`) |
| `flow_read` | Read a flow definition: nodes, edges, limits, entry point |
| `flow_create` | Create a reusable user flow from JSON |
| `flow_attach` | Attach a named flow or an inline graph to a task |
| `flow_status` | Active nodes, outcome ledger, visit counts and halt reason of a task's run |
| `flow_report` | Report your outcome with the current prompt's `node_run_id` to identify this execution |

### Goals

See [Task flows → Goals](./task-flows.md#goals).

| Tool | Description |
| --- | --- |
| `goal_create` | Start a bounded check loop or create a standing tracking task |
| `goal_status` | Live status by goal id or task id: iteration, stage, stall, tokens, last check and check history |
| `goal_stop` | Stop a bounded flow or record a standing goal decision |

For a bounded loop, `goal_create` takes `objective`, `check` (shell command, exit 0 = met), optional
`metric_pattern`, `agents` (ladder order), `iterations`/`tokens`/`hours` budget,
`stall_limit`, `skill`, `project`, and `task` to attach to an existing task.
A default project applies when `project` is omitted; pass any project to work elsewhere.

For a standing goal in private Assistant chat, call `goal_create` with an explicit project and only these fields.

```json
{"project":"warehouse","objective":"Confirm delivery","standing":{"kind":"follow_up","criteria":"I confirm arrival","next_step":"Ask me to check the receipt","autonomy":"suggest"}}
```

The tracking task ID is the standing goal ID. Use `goal_status` with `id` or `task` to see the saved criteria, evidence, next review and offer count. Use `goal_stop` with `id` and `decision` set to `pause`, `resume`, `decline`, `reopen`, `complete` or `abandon`. Only the owning agent’s private conversation can manage it.

- `standing.kind` accepts `achieve`, `maintain` and `follow_up`. Supply `criteria` and `next_step`. The objective allows 500 characters.
- Optional fields include `watch_task` (same project), `autonomy` (`observe`, `suggest` or `execute`), `review_at` (ISO timestamp with offset, default now), `review_hours` (1–8760, default 24) and `max_offers` (1–100, default 5). Execute requires `watch_task`.
- Use `job_save` with `job` on the existing heartbeat job. To change limits, preserve the full agent action and edit `action.heartbeat`. Keep `owner` unchanged. Set `time_zone` to an IANA zone, `start_hour` (0–23), exclusive `end_hour` (1–24), `daily_limit` (0–50) and `cooldown_hours` (1–720). Overnight windows are supported. Keep `permissions` as `read_only`, `mcp` as `none` and `notify_on` as `never`. The heartbeat evaluates saved task evidence directly. It does not run the action prompt.

### Knowledge bases

To move documents, use an active Assistant chat with edit access to both project knowledge bases.

| Tool | Description |
| --- | --- |
| `kb_list` | Owning project or global scope, document counts and edit rights. Pass `kb_id` to list its documents, with optional `folder` or `label` |
| `kb_search` | Search documents (exact title/path, full-text and vectors, fused). Pass `token_budget` for an evidence pack of cited passages |
| `kb_read` | Read a document (whole, one section, a line range) or a passage by citation handle |
| `kb_write` | Create a Markdown document or fully replace one. Pass `url` to fetch a web page as a cited source (URL, fetch date, content hash); a known URL is refetched. Failed fetches leave a KB comment |
| `kb_document` | Edit a document, refresh a URL source with `refetch`, move it to Trash with `delete`, or recover it with `undelete`. `move` requests approval with `source_kb_id`, `destination_kb_id` and `document_ids` |
| `kb_manage` | Create, update or delete a knowledge base. Use `action: "enable_learnings"` with `project` to enable its Learnings KB and digest. `action: "maintenance"` lists stale derived documents, failed files and broken links |
| `kb_comment` | Comments on a KB or document: requests, corrections, sources to digest |
| `kb_digest` | Manage the digest agent. New schedules default to paused unless you pass `enabled: true`. The assigned agent finishes its run with `action: "complete"` |

- Use `kb_document` with `action: "undelete"` and `document_id` to recover a deleted document.
- Use `restore` to copy an earlier revision into a new one.
- Permanent purge requires an authenticated dashboard editor and a 30-day wait. Deleting the entire base also removes its Trash.

### Skills

See [Skills](./skills.md). Spec-compliant clients can also use the standard [Skills over MCP resources](#skills-over-mcp-resources) surface (`skills/list`, `skills/get`, `resources/read`).

| Tool | Description |
| --- | --- |
| `skill_list` | List installed skills (built-in and user) |
| `skill_read` | Read a skill by name, a supporting file with `ref`, its change history with `history: true`, or a signed download with `download: true` |
| `skill_create` | Create a user skill folder with `SKILL.md` and optional supporting files |
| `skill_update` | Update effective `SKILL.md` instructions, edit or add a supporting text file with `path`, or revert a change with `change_id` |

### Agents and packages

See [Reusable agent packages](./agent-packages.md).

| Tool | Description |
| --- | --- |
| `agent_list` | Discover shared APM `.agent.md` role profiles (not execution harnesses; see `session_start`'s `agent` for harness ids). `packages: true` lists shared OpenAPM and Agent Plugins packages |
| `agent_read` | Read a profile: original YAML/Markdown, role, model, tools, handoffs. Pass `package` for a package manifest and file inventory, or one file with `ref` |
| `agent_update` | Create a shared, validated `.agent.md` definition, or replace one by passing its current `expected_raw` |
| `agent_delete` | Delete an agent definition, or a shared package with `package` and `expected_revision` |
| `agent_package_update` | Import an intact package, or replace its manifest and file set by passing `expected_revision` |

### Jobs

| Tool | Description |
| --- | --- |
| `job_run` | Trigger a job by name |
| `job_save` | Create a job (`POST /jobs` fields plus `project`), or change one by `job` (id or name) with `PATCH /jobs/{id}` fields |
| `job_delete` | Delete a user job by `job` (id or name) with its runs. Disable system jobs with `job_save` instead |
| `job_status` | List jobs with the `system` flag, enabled state, trigger, run count and ID. Pass `run_id` for status, exit code and error; `logs: true` adds output |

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
    "permissions": "read_only"
  }
}
```

The job’s `mcp` setting defaults to no connection. Use `meta`, `full` or `restricted` when it needs ORC tools.

Session-bound command jobs, saved-flow jobs and environment changes require `bypassPermissions`. Use a job ID if several projects share the same job name.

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

Attaching a PR with `session_associate` only links it to the chat. When asked to watch CI for the current revision, link the PR if needed, then call `monitor_create` once with `wait_for` instead of `events`.

```json
{"type":"github_pr","url":"https://github.com/example/repo/pull/42","wait_for":"checks","delivery":"queue","timeout_secs":3600}
```

ORC checks once at registration. Keep chatting or leave the session idle. Queue delivery resumes the owning chat when idle or delivers at its next safe point. Omit `delivery` for inbox updates only. Persistent agents require `notify`. Repeating the request for the same revision in the same session reuses the active wait. Check the returned delivery mode and deadline. To change either, stop the wait first.

The first failure or request for action produces one summary even while other checks run. ORC reports success only after the same complete set succeeds twice at least 15 seconds apart without a relevant webhook in between. Skipped and neutral checks appear separately. An identical result already waiting in the chat queue is delivered once.

If checks disappear, ORC waits for at least as many checks as it previously saw on that revision. Reruns can replace earlier checks. A permanently smaller set or an incomplete sample (more than 100 contexts) cannot establish success. Cancellation, closure, merge, a new head or expiry ends the wait silently. Use `monitor_status` to see why it ended.

Verified GitHub webhooks in the same project can bring a check forward. Otherwise the interval doubles from `interval_secs` (60 by default) up to five minutes or your longer starting interval. The original revision, deadline and confirmation survive restart. ORC makes at most 32 reads, including confirmation. Check the inbox for exhausted budget or lost access. Stopping a wait cancels an undelivered queue entry.

- Command monitors require unrestricted command permission. Only commands accept `label` and `match`.
- Link a pull request with `session_associate` before monitoring it. The `checks_failed` event distinguishes failed checks from checks that require action. The `review` event includes threads that resolve or reopen while visible in consecutive samples of the last 100 threads.
- With `notify` delivery, comments and thread updates are passive. New check failures, checks requiring action, merge conflicts and requests for changes need attention. Successful queue delivery stays in the session.
- Read the result with `monitor_status({ id })` or stop with `monitor_stop({ id })`.

### Sessions

[Send a message](#delegate-work) · [Continue a session](./live-sessions.md) · [Move to another host](./session-handoff.md)

| Tool | Description |
| --- | --- |
| `session_handoff` | Move a Claude Code or Codex session to ORC |
| `session_send` | Send a prompt to a session, `assistant` or `agent:<id>`. |
| `speak` | Say a short line to the user: posted to the chat and spoken when voice mode is on. Needs a conversation-bound connection; auto-approved |
| `session_start` | Start a child with a prompt. Select an enabled provider and check the returned ID. |
| `session_status` | Status of an ORC chat or discovered native session: last reply, queue, parent and children |
| `session_wait` | Block until one or several sessions stop running, wait for a human, or reply |
| `session_answer` | Answer the question a session waits on (`pending_question` from `session_wait`) |
| `session_list` | List chats and native sessions. Filter by project, parent, status or host. |
| `session_update` | Update title, visibility, project, chat settings, or `notify` (`true` or `false`, effective at the next turn end). An agent can set `permission_mode` only for a child it started directly and only up to its own current permission level. |
| `session_associate` | Link or unlink a task, GitHub issue or pull request. |
| `session_attach` | Pass `path` in the calling session’s workspace (up to 800 KB). Images appear inline. For a UTF-8 file, include the returned Markdown link in your reply. The link opens the current file. |
| `session_delete` | Hide a stopped, failed or finished session you started. |
| `session_options` | Inspect effective session defaults, configured hosts, provider accounts, composer profiles, and (with `agent` or `include_models`) discovered models, efforts, and capabilities |
| `session_stop` | Stop a started session's turn and, by default, the sessions it started |
| `session_search` | Search past conversations by session, date or agent. |
| `session_read` | Read a cited passage or a page of turns from a past or live conversation. |
| `session_sync` | Request a one-hour upload capability for local session sync |

Reuse `request_id` only when retrying the same message. Use `reply_to` for a response to an incoming request. A new assignment needs a new request ID.

#### How a child session answers its parent

Each prompt a parent sends to a child, including the one that starts it, is a saved request. The child can take as many turns as it needs.

| What happens while the request is open | What the parent gets |
| --- | --- |
| The child answers with `session_send` and `reply_to` | The answer. The request closes. |
| The child finishes without answering | One note with its last reply, marked as not an explicit answer. ORC waits until the child's own children finish. |
| The child fails, stops, is interrupted or needs a person | One note with the reason. The request stays open. |
| A person chats with the child and no request is open | Nothing |

Results are saved before delivery, work between different agents and survive a daemon restart. The parent receives them when it is free. Text from a turn that a person or an unrelated session took part in is never copied to the parent. Answering a question that the child asked does not count as taking part: the child uses your answer to finish the result its parent asked for.

In the `auto` and `bypassPermissions` modes a child is told to answer with `session_send`. In modes that ask before using tools, it is told to end with the result as its final reply, so the answer does not wait for your approval.

Use `session_status` to check on a child at any time.

Set `notify` to `false` on `session_start` or `session_update` to turn these notes off. Explicit answers still arrive. The default is on, except for children that a coordinator starts. Change it in **Settings → Agents → Chat**.

### Scratchpads

| Tool | Description |
| --- | --- |
| `pad_list` | List scratchpads: Markdown docs, Excalidraw diagrams, HTML pages |
| `pad_get` | Read a scratchpad's header and raw file |
| `pad_create` | Create a scratchpad |
| `pad_update` | Update a scratchpad or patch top-level fields of a JSON doc tagged `chat-data` |
| `pad_delete` | Delete a scratchpad; archives first, purges after `ttl_days` (default 30), `restore: true` cancels |

For a [live visual](./desktop-and-web.md#live-chat-visuals), create a `doc` with `tags: ["chat-data"]` and JSON content. Read the current revision before patching.

```js
pad_update({ id: "<pad-id>", if_revision: 1, patch: { activeStage: "Test" } })
```

Reread on conflict. A patch replaces each supplied field, including arrays and nested objects. Setting `ttl_days: 0` when deleting a pad permanently removes it.

### Human requests

See [Human requests](./human-requests.md) and [Command requests](./command-requests.md).

| Tool | Description |
| --- | --- |
| `human_request` | Ask the user a question, approval, reviewed command, or multi-field secret request |
| `human_request_get` | Read a request's state/answer; claims one-time secret delivery (`secret: true`) |
| `human_request_update` | `acknowledge` an answer after consuming it, `snooze` a pending request until a time or duration, or `unsnooze` it |
| `command_request` | Ask the user to run a command |
| `project_secret_list` | List project secret references (`project/<name>`) and metadata only (never values) |

### Channels

| Tool | Description |
| --- | --- |
| `channel_list` | Configured channels, readiness and capabilities. Pass `connection` for its approved destinations and aliases such as `me`, or `message_id` for a delivery receipt |
| `channel_read` | Read a conversation, thread or message link, or search messages, where [reading is allowed](./configuration.md#let-agents-read-messages) |
| `channel_send` | Send a message through a channel, or edit an accepted one with `message_id` |

### Audit

| Tool | Description |
| --- | --- |
| `audit_list` | Review audit entries (knowledge, task, job, rule, settings, terminal, auth), optionally by `entity_type` or `session_id` |

### Agent lifecycle

To start a temporary specialist, pass `inventory_agent` to `session_start`. Use `profile` for a composer preset. To reach an existing agent, send to `agent:<id>`.

## Retired tool names

Overlapping tools were merged. Calling an old name runs nothing and returns an error such as:

```text
kb_evidence was replaced by kb_search. Nothing ran. Call kb_search with {query, token_budget: 6000}.
```

Saved skills, flows and jobs, and any prompt or Assistant profile you edited, are not rewritten. Update them when you see this error. Unedited shipped prompts and the unedited Assistant profile are refreshed for you. These errors can be removed in **0.2.0**. After that, old names are unknown tools.

- `include` and `exclude` filters that name an old tool return HTTP 400 and name the replacement. Update the filter to connect.
- A filter, agent tool list or [rule](./agent-rules.md) matches the tool name. Listing a tool allows everything it now does: `job_save` both creates and changes jobs, and `memory_read` also reads history. Check any list you saved before the merge.
- Rules saved on an old name still apply to the matching use of its replacement. A block on `mcp__orc__memory_history` refuses `memory_read` with `history: true` and leaves other reads alone. The refusal names the rule and the old tool. The saved rule is not changed.
- A script run by a rule receives the new tool name, so update scripts that compare old names.

| Old name | Use | Arguments |
| --- | --- | --- |
| `kb_evidence` | `kb_search` | `{query, token_budget: 6000}` |
| `kb_add_url` | `kb_write` | `{kb_id, url}` |
| `kb_move` | `kb_document` | `{action: "move", source_kb_id, destination_kb_id, document_ids}` |
| `kb_maintenance` | `kb_manage` | `{action: "maintenance", kb_id}` |
| `kb_documents` | `kb_list` | `{kb_id, folder?, label?}` |
| `flow_inspect` | `flow_status` | `{run_id}` |
| `flow_runs` | `flow_status` | `{saved_runs: true, project?, task?, flow_id?}` |
| `flow_draft` | `flow_preview` | `{draft_id}` |
| `flow_simulate` | `flow_preview` | `{draft_id, outcomes, input?}` |
| `flow_catalog` | `flow_list` | `{catalog: "saved" \| "templates", project?}` |
| `agent_create` | `agent_update` | `{id, content}` |
| `agent_package_import` | `agent_package_update` | `{name, content, files, format?}` without `expected_revision` |
| `agent_package_list` | `agent_list` | `{packages: true}` |
| `agent_package_read` | `agent_read` | `{package, ref?}` |
| `agent_package_delete` | `agent_delete` | `{package, expected_revision}` |
| `skill_history` | `skill_read` | `{name, history: true}` |
| `skill_revert` | `skill_update` | `{skill_name, change_id, expected_change_id, reason}` |
| `skill_file_write` | `skill_update` | `{skill_name, path, content, expected_content, reason}` |
| `preview_open_url` | `preview_open` | `{url}` |
| `preview_open_file` | `preview_open` | `{path}` |
| `preview_browser_snapshot` | `preview_read` | `{format: "text", selector?}` |
| `preview_browser_screenshot` | `preview_read` | `{format: "screenshot"}` |
| `preview_clients` | `preview_status` | `{session_id?}` |
| `preview_request_get` | `preview_status` | `{id}` |
| `memory_history` | `memory_read` | `{name, history: true}` |
| `memory_revert` | `memory_update` | `{name, revert: {change_id, expected_change_id, reason}}` |
| `task_batch_create` | `task_create` | `{tasks: [...]}` |
| `task_link` | `task_update` | `{id, link: {action: "list" \| "add" \| "remove", to_task_id?, link_type?}}` |
| `job_create` | `job_save` | The same fields, without `job` |
| `job_update` | `job_save` | `{job, ...changed fields}` |
| `job_list` | `job_status` | `{project?, limit?}` without `run_id` |
| `human_request_acknowledge` | `human_request_update` | `{action: "acknowledge", id, version}` |
| `human_request_snooze` | `human_request_update` | `{action: "snooze", id, version, until \| after_seconds}` |
| `human_request_unsnooze` | `human_request_update` | `{action: "unsnooze", id}` |
| `channel_targets` | `channel_list` | `{connection}` |
| `channel_message_get` | `channel_list` | `{message_id}` |
| `channel_message_update` | `channel_send` | `{message_id, ...new content}` |
| `proxy_create` | `proxy` | `{action: "create", port, mode}` |
| `proxy_list` | `proxy` | `{action: "list"}` |
| `proxy_stop` | `proxy` | `{action: "stop", id}` |
| `digest_complete` | `kb_digest` | `{action: "complete", token, outcome, note}` |
