# Live agent sessions

The chat page's session list and viewer use the same working, waiting and ended states, task links, search and conversation viewer for all agents. Waiting sessions stay in the active view; inactivity alone does not end a registered session.

Opening a chat verifies a stale **Working** claim before showing it: when the session has no native activity for 30 seconds, ORC re-checks the agent's own store and settles the row if the turn has ended, so an idle session does not pop the working panel. Returning to the tab re-checks it the same way. A claim with recent activity stays trusted and settles through the usual process and file watches.

A parent whose turn has ended but whose children still work does not read as idle.
The status strip above the composer stays up and names the work in flight
(**Waiting on 2 subagents**, or **Running 1 command** for detached commands), with a
row per child that keeps its own clock and opens or stops that child. Spawned chat
sessions and the provider's own native subagents both count, and the rows come from
live session state, not the finished turn's transcript. The session list rolls the
same truth up: the parent reads **Working** while a child holds a turn and
**Needs you** when a child waits for a human, while its own status stays idle so a
new message still starts a turn immediately. **Stop** shows **Stopping…** until the
agent actually ends the turn, rather than flipping to idle on the request.

Opening a linked task keeps you on that task even while a session search is updating.

Sessions without a title use a readable folder name, including Windows extended
paths, network shares, file URLs and POSIX paths. For example,
`\\?\C:\Projects\orc` displays as `orc` rather than the full path in session and
notification titles. Named sessions keep their titles; execution uses the original
folder path. Codex uses the first prompt when its native title is only the folder.
Claude Code sessions use the conversation title Claude writes (or your `/rename`),
then the first prompt; the `<folder>-<hex>` name Claude Code gives its process is
never used, so each `/clear` in one terminal is its own row with its own title, and
a conversation with no prompt yet reads **New session**. Recency comes from the last
message, not from the transcript file's modification time.

Subagents show inside the parent's chat, under the turn that started them, as a
tree collapsed to one summary line (`3 subagents · 1 failed`): Claude Code
subagents (their `.meta.json` description is the title, `parentAgentId` nests a
subagent under the one that spawned it), Codex spawned threads, Cursor subagent
composers and OpenCode child sessions, at any depth. Each row shows the subagent's
title and state, and a branch with a failed or waiting subagent reads **Needs you**;
pressing a row opens the subagent's own chat, whose header back arrow names the
parent and returns to it. A call is matched to its subagent by
the id each agent records (Claude `toolUseId`, Codex `SubAgentActivity`, OpenCode
`task` metadata); Cursor records none, so its subagents match calls in start order.
Subagents are not listed in the session list, but a parent row still takes the most
urgent subagent state (a failed subagent at any depth marks it **Needs you**) and
matches a search for a subagent's title. Subagents do not
raise notifications of their own. Cursor IDE chats take their folder from the
workspace that holds them, and a transcript whose worktree was deleted falls back to
the deepest folder that still exists.

Independent sessions nest in the session list under the session that started them:
a session started through ORC's session spawn tool (any agent) and a Claude Desktop
session started with `start_session`, read from `spawnedFrom` in the Desktop session
files. They form a tree, so a spawned session that starts more shows them under
itself, and the parent row counts them as **N sessions**. A spawned session keeps
its own notifications and usage.

The list shows only sessions that can be opened. An ended Claude, Codex, Gemini or
Pi session leaves it when its transcript file is gone, including a session that
ended before any prompt was sent, and returns when the file comes back. A Pi session
file that exists but holds no message — the file Pi creates when it launches — is
not listed either, so a Pi started without a prompt leaves no empty row once it ends.
While an older `@orcai/pi` still has such a Pi open, that row stays in the list as idle or
running: the live registration, not the transcript, carries its status, and it leaves
when Pi exits. A task's session list keeps its linked sessions either way. A Codex
rollout compressed in place (`.jsonl.zst`) stays listed and opens as before. Codex's
own review and approval runs are not listed. Titles skip slash-command and IDE
wrappers and terminal color codes, and a Cursor chat whose title was never generated
is named from its first message or folder.

Choosing a session never changes the project filter in the header: **All projects**
stays on **All projects**. A session whose project no longer exists groups by its
folder, and folders that share a name show as much of the path as tells them apart.

## Rename, hide and fork

A session's viewer, **Rename**, stores your name on the ORC row. The agent's
title still updates underneath, and **Use agent title** in the rename dialog drops
the override, so a re-sync never resurrects a name you removed. **Hide** keeps the
session and its transcript and only removes it from the default list; the
**Hidden** toggle above the list brings hidden rows back,
and **Show in list** in the viewer restores one. Both survive a restart and a session
re-sync. Hiding does not mute notifications, tasks or terminals that already point
at the session.

Sessions started by flows, jobs, factory runs and knowledge digests are hidden
by default, including past runs. Turn on **Hidden** to see them alongside your
own sessions. A robot icon marks automatically started sessions, even after
you choose **Show in list**.

**Fork in terminal** (in the resume actions on Activity, terminal sessions and task
session rows) starts a new native session from the session's history when
the agent CLI supports it: Claude runs `claude --resume <id> --fork-session` and Pi
runs `pi --fork <id>`. The fork is a new terminal and a new session row, and the
original conversation is not touched. Codex, Cursor, Gemini, OpenCode and agents
without a CLI fork do not offer the action; fork those conversations from an
assistant response in chat instead, which uses the agent's native session fork or a
bounded context replay.

**Send to host…** (the send icon in the same resume actions) moves a Claude Code,
Codex, OpenCode or Pi session to another ORC installation saved under [Settings → Hosts](./desktop-and-web.md#settings):
pick the server and one of its projects, optionally leave a note, and send. The source
snapshots the repository (secret-looking files stay local), pushes it to the shared Git
remote and uploads the conversation; the destination shows the session as **Ready to
resume** and the source row keeps a **Sent to …** badge with a link back to the send
result. The first resumed turn carries a handoff briefing so the agent knows it changed
machines. Both installations must reach the same Git remote, and the session must run on
the source server's own machine. Details: [Session handoff](./session-handoff.md#send-from-the-dashboard).

Activity and full-width session history share compact title/provider/state rows.
An ORC terminal agent without observed session activity shows **Unknown**, rather
than assuming it is idle. A session's working folder decides its project: the most
specific project folder wins, and a worktree resolves to its shared checkout even
when it lives outside the project's folder. Opening a session from the session
list adopts its project in the workspace header, so the session list and
notification inbox follow the project you are actually working in. The mapping is
re-evaluated when project folders change, and live sessions and their
notifications move with them; a session whose project folder was moved away stops
claiming the old project. Each project has one folder scope. Worktrees resolve to
their shared checkout, and a project without a scope takes the repository roots of
its known sessions as derived folders, so no second folder list is stored.
OpenCode's session store is watched alongside the other agent stores, so its new
sessions appear without waiting for another agent's activity.

![Compact Activity session rows with demo data](/screens/activity-session-rows.png)

Open a Codex or Claude session's viewer to see its last reported cached-input percentage.
Expand the cache indicator for input, cached reads, cache writes when reported, and
recorded session totals. Cached input is a share of **input** tokens, not output
or total billed cost. Claude input includes uncached input plus cache reads and
writes; Codex reports input with its cache reads already included. Claude totals
deduplicate repeated messages; Codex totals use the provider's cumulative snapshot.

When Claude records a cache-write lifetime and activity timestamp, the indicator
can change to **Cache may need rebuilding** after that lifetime has elapsed
since the recorded activity. This is a conservative hint, not an exact expiry or
a guarantee about the next request: request generation time, prompt changes and
other requests can affect reuse. Missing cache metrics or timing are omitted;
there is no expiry-unavailable message. Codex does not currently provide timing
evidence here. Other backends omit the indicator until native cache metrics are
supported. Metrics refresh when ORC records new usage for the session; opening
an ended session reads its recorded data once.

![Session cache details with demo data](/screens/session-cache.png)

Codex uses its native writer locks and latest turn status. A held lock identifies an open session; a completed turn is waiting, and a turn in progress is working. A released lock ends the session. Older Codex versions without a writer-lock directory retain the legacy activity fallback.

Cursor IDE history, Cursor CLI (`agent` / `cursor-agent`) history and Gemini conversations are discovered separately. CLI and IDE Cursor histories are separate stores: neither can continue in chat, and only Cursor CLI records offer a CLI resume command. Their viewer stays read-only and says so. Gemini keeps **Continue in chat**, and **Copy resume command** appears in the viewer for Claude, Codex, Gemini, OpenCode, Pi and Cursor CLI.

OpenCode sessions are read from its SQLite store (`$XDG_DATA_HOME/opencode/opencode.db`, default `~/.local/share/opencode/opencode.db`) on the local machine or the selected SSH host. Top-level sessions appear with their folder, title and token count; the conversation viewer shows messages, reasoning and tool calls with their output. OpenCode has no lifecycle hooks, so its sessions are listed as ended. **Continue in chat** imports its transcript and continues the same session in chat; **Copy resume command** offers `opencode --session <id>` for a terminal.

Pi 1.5.2+ sessions are discovered from the native `~/.pi/agent/sessions` JSONL store on the selected execution host. Absolute `PI_CODING_AGENT_DIR` paths in Pi provider environment settings (and the local server environment) are also scanned under their `sessions` directory. The viewer follows the active branch and context edits and shows text, reasoning, tool calls/results and image placeholders. Native names and recorded token totals are retained. A Pi session open with the `@orcai/pi` package shows as running or idle with its process id, ORC refuses session messages for it until Pi exits, and chat turns while it runs a turn. Without the package, Pi sessions appear as ended; close the native Pi conversation before resuming it in ORC to avoid concurrent writers.

Resume in chat imports the visible history and continues the original Pi UUID in its original folder and execution host. It uses the enabled default Pi provider, the enabled built-in Pi provider, or the sole enabled Pi provider, in that order. If several named Pi providers are enabled, choose the intended one as the default first. Native history is not replayed as a new prompt. The viewer's copied resume command uses `pi --session <uuid>`. Custom `--session-dir` stores outside these directories, older session formats, cross-host handoff and embedding/archive ingestion are not supported for Pi.

A Claude permission prompt, Claude question, or Gemini tool-permission prompt sets that session to **Waiting for you** within a few seconds of the hook firing. ORC sends one browser push on the attention topic for that transition. Answering the prompt, or the turn ending, clears the flag. A session that stays waiting does not send another push. Codex questions continue to come from its transcript. An OpenCode session with an open question shows **Waiting for you** from its database, including sessions started outside ORC. Codex and OpenCode approval prompts are not written to disk, so a discovered session waiting on one is not flagged. Cursor's installed hooks do not include a permission event, so Cursor waits are unchanged.

Lifecycle hooks are a choice, per agent. Install the native adapter into the settings
file you pick — the same explicit install also enables [agent rules](./agent-rules.md):

```bash
orc rules install-hook claude --target ~/.claude/settings.json
orc rules install-hook cursor --target ~/.cursor/hooks.json
orc rules install-hook gemini --target ~/.gemini/settings.json
```

The installer preserves existing hook entries and other settings and writes a dated
backup. Nothing is installed globally or automatically; each agent is a separate
decision, and `--events` can narrow the listeners. New/resumed sessions register their
owner PID in `~/.orc/live-sessions/`. Start, prompt, response, tool and stop hooks update
the shared state; session-end hooks and dead owner processes end it. Existing sessions
may need to resume or reload hooks once before they register. Hook-captured conversations
begin when hooks are installed; old native history is retained when its transcript exists.

Hooks need the `orc` executable on the installation machine. They run a bounded owner
lookup, write private local registry/transcript files, and never grant tool permissions
or inject prompts. Native agent transcripts remain read-only. Full prompt/tool content
belongs to the local conversation history and is not sent to external services by these
hooks.

Other local agents can use `LiveRegistration`, `readRegistrations` and `writeRegistration` from `@orcai/core/live-session` to participate in the same PID-backed lifecycle. Native discovery/resume commands still require a supported adapter; the dashboard automatically includes registered backend names in its filter.

## Sending a message to a session

Open a session and use **Send message** to queue a note for it. ORC delivers
queued notes at the session's next safe point: before a tool call, at a prompt
submit or stop hook, or when the agent reports session start. For an ended
session, ORC resumes it with a bounded turn. Messages wait in a compact queue
you can reorder or cancel until delivery starts. A delivered message records
whether it arrived through a native hook (`hook`), an ORC chat turn (`chat`), a
resume (`resume`) or native steering into a running chat turn (`steer`).

Live sessions of agents without a context-capable hook (for example Cursor or
OpenCode) cannot receive a message while they are running; queue it after the
session ends. Claude, Codex and Gemini sessions accept messages through their
installed hooks and the ORC-managed Claude SDK hook.

Delivery is not approval. ORC tells the recipient the message came from another
session or a human relay, that it cannot approve a tool, permission, plan or
configuration change, and that configuration must be changed by a human. An
agent-to-agent message chain ends after three hops, and one agent session may
queue at most 20 messages per target in a rolling hour. Pass a stable
`request_id` when retrying the same send. Messages still delivering when ORC
restarts become `interrupted` and are never retried; queued messages remain
queued. In web chat, delivered relay and child-outcome messages render as quiet
collapsed cards showing sender/child title, outcome, one-line summary,
timestamp, and a link to the source session (click to expand the full body),
while the agent still receives the full text and delivery-is-not-approval
envelope.

The same queue is available to agents through the `session_send` MCP tool
(ORC-managed sessions bind the connection automatically with `?session=<session id>`
and `X-ORC-Session`, and stdio MCP reads `ORC_SESSION_ID`; an authenticated
unbound HTTP connection sends as its coordinator session, and other explicitly
unbound MCP clients send via the human-relay fallback, while explicit `steer`
and `interrupt` require a bound ancestor session) and to chat channels
with `/send <session id> <message>`.
An omitted `mode` follows the target chat's **Send while running** setting
(`send_while_running`, default `steer`): when the recipient is running and its
backend accepts steering, the message joins the live turn; otherwise it falls
back to the queue (next safe point, or a new turn when idle). An explicit
`mode` always wins. A default send from a session that is not an ancestor of
the target falls back to `queue` instead of failing; explicit `steer` and
`interrupt` still require the ancestor relationship. The delivery receipt
reports `queued`, `steered`, `resumed`, `failed`, or `unsupported` so callers
do not need to poll. If the backend cannot confirm whether it consumed a
steering message, delivery fails to avoid sending it twice. Pass
`mode: "queue"` to skip steering.

`mode: "notify"` posts a card into a chat conversation without waking it: it
shows inline in the chat at once (`title`, one-line `summary`, the message as
an expandable body, and optional `links` to a pad, task, KB document or URL),
never starts, steers or interrupts a turn, and is handed to the agent as
context at the start of the next turn the user sends. Notify needs no ancestor
relationship and works from unbound connections; the hourly and hop limits
still apply. Target `assistant` resolves to the current ORC Assistant
conversation, so a routine can report with
`session_send {"session_id":"assistant","mode":"notify","prompt":"…","title":"…"}`.

Pass `reply_to` with the id of a message this session received to answer its
sender without restating `session_id`. ORC takes the destination from that
request's recorded sender, refuses a request that was not delivered to this
session, and re-checks authorization at delivery. A delivered reply answers
the request, so when the child's turn ends ORC suppresses the automatic
parent notice that would duplicate it; progress updates leave the request
open. Out-of-order answers therefore reach the requester even when other
messages arrived in between.

```text
/send                  list live sessions
/send <id>            choose a target
/send <id> Fix the failing test
```

## Discussions between persistent agents

In **Agents → Discussions**, select two to four persistent agents. Choose the first
speaker and send a question. ORC queues one turn in the agent's own conversation.
The discussion shows who answered. You can reopen it after a restart. Membership is
fixed once you send the first question. Each discussion supports up to 12 questions.

For a second opinion, select the next speaker. **Share with this agent** starts at
**No previous answer**. Select an answer to quote it with your next question. The
recipient must allow the original speaker as a peer and cannot have higher permissions
than that speaker. Otherwise, ask a separate question without a quote. Answers longer
than 5,500 characters cannot be quoted. Review the text before sharing it.

Agents receive only the prompts addressed to them and the replies you explicitly
quote. An answer is withheld if the turn also handled unrelated messages, failed,
was interrupted, or lost its original transcript. Private histories are never copied
into the discussion. A discussion grants no new permissions and sends no automatic
follow-ups.

The authenticated dashboard uses `GET /api/agent-discussions` for recent discussions
and `GET /api/agent-discussions/{id}` for the transcript. `PUT /api/agent-discussions/{id}`
takes a discussion UUID and a body with `members`, `speaker`, `prompt`, the zero-based
turn `index`, and an optional earlier answer index `quote`. Retrying the same turn
with the same contents returns the current transcript without scheduling it again.

## Delegating to other sessions

An agent can start and drive other sessions, the way Claude Code drives its
subagents:

| MCP tool                          | Does                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_options`                 | Reads effective session defaults, configured hosts, provider accounts, composer profiles, and optional agent models/efforts/capabilities                                                                                                                                                                                                                  |
| `session_start`                   | Starts a headless ORC chat with a prompt (`profile`, `agent`, `provider_id`, `model`, `effort`, `permission_mode`, `send_while_running`, `notify`, `report_to_parent`, `project`, `cwd`, `host`, `worktree`) and returns its `session_id` immediately. A failed start still reports the effective `defaults` alongside the error                                             |
| `session_send`                    | Messages a chat or native session (accepts chat, live, or native id; auto-adopts stopped native sessions into chat): omitted `mode` follows the target chat's `send_while_running` (default steer) with `queue` fallback; explicit `queue` / `steer` / `interrupt`, or `notify` (inline card, no turn); `reply_to` answers a received message's sender; `assistant` targets the ORC Assistant                                                                                                       |
| `session_status` / `session_list` | Unified paginated listing (`GET /api/sessions/live/list`) merging chats and discovered native sessions (`scope: all\|children\|chats\|native`, filters, `total`/`has_more`/`next_offset`) and live status (`queued`, `running`, `waiting`, `idle`, `interrupted`, `failed`, `stopped`, live activity, `background_tasks`, `runtime_model`, `start_error`) |
| `session_update` | Updates title, visibility, project, chat settings, or `notify` (effective at the child's next turn end). |
| `session_associate` | Attaches a task, GitHub issue or pull request to the current or specified session. Use `action: "detach"` to remove that association. |
| `session_delete`                  | Hides a failed, stopped or finished session it started so it leaves the default list; `restore: true` brings it back. This is the `session_update` hidden flag with a direct name; the transcript remains readable, and only the starter or an ancestor may hide it                                                                                     |
| `session_wait`                    | Blocks until it stops running, waits for a human, or replies (`until: message`); `session_ids` with `mode: all` or `any` waits on several children                                                                                                                                                                                                        |
| `session_stop`                    | Stops its current turn (or reconciles a discovery-only live record) and, by default (`cascade`), every session it started; queued children are cancelled; messages still queued for a stopped session are cancelled, and messages sent after the stop deliver normally; sessions stay resumable                                                           |

`session_list` omits hidden sessions unless `include_hidden` is set. A failed or stopped probe is removed from the default list with `session_delete` (the `session_update` hidden flag), and `session_status` still finds it by id.

While a headless turn is running, `GET /api/sessions/live/{id}/status` (and MCP `session_status`) advances `last_activity_at`, `updated_at`, `last_activity` (such as `tool:bash`, `thinking`, `text`, `plan`, or `waiting:approval`), and `activity_count` on every streamed event before the turn completes, so callers can distinguish active workers from hung turns. If launch, preflight, or the turn fails, `start_error` exposes the failure reason explicitly (and `last_message` falls back to it when no assistant prose was emitted). `session_start` also normalizes canonical backend aliases (`codex-cli` to `codex`, `claude-cli`/`claude-code` to `claude`, `cursor-agent` to `cursor`), and provider/adapter mismatches report both the mismatched provider and the valid provider IDs for the requested agent.

Live session routes (`GET /api/sessions/live/list`, `GET /api/sessions/live/{id}`, `PATCH /api/sessions/live/{id}`, `/status`, `/transcript`, `/stop`, `/cache`, `/analytics`, `/artifacts`, `/children`) and `orc session show <id>` resolve any session identifier form interchangeably: chat thread UUIDs returned by `session_start`, live record IDs from `GET /api/sessions/live`, or native runtime IDs such as `ses_...`. Calling `POST /api/sessions/live/{id}/stop` on a discovery-only live record without a chat thread signals its local process when still alive and settles the row to `stopped`.

Scratchpads and tasks created through the session MCP connection or with the `X-Orc-Session-Id` API header appear in Inspector Overview. The CLI sends that header when `ORC_SESSION_ID` is set. Scratchpad API requests can supply `session_id` explicitly, including `null` for an unlinked pad.

Before starting, call `session_options` to inspect provider choices. Its `providers` list includes
all configured providers with `id`, `name`, `agent`, `enabled`, and `model`. Choose an enabled
provider; `enabled: false` means it must first be enabled in Settings → Agents → Providers.
An enabled provider can still require CLI installation or login.

`session_start` takes `project`, `cwd`, `host`, `worktree`, `profile`, `agent`, `provider_id`, `model`, `effort`, `permission_mode`, `send_while_running`, `notify`, and `report_to_parent`:

| Input            | Behavior                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| _(none)_         | The caller's folder and host, sharing uncommitted edits                                                                                                      |
| `project`        | That project's main checkout becomes the folder (and its configured `host`, when set, becomes the execution host)                                            |
| `cwd`            | That folder on the resolved host; overrides the project/parent folder and auto-detects the matching project from that folder                                 |
| `host`           | A configured execution host (SSH alias); `null` runs on the ORC server; omitted uses the project's configured `host` if set, else inherits the caller's host (or the Settings default on cross-project start) |
| `worktree: true` | A new git worktree under `.orc/worktrees/` on a new branch cut from the resolved folder's committed HEAD (uncommitted edits stay behind)                     |
| `base`           | With `worktree`, the branch it branches from; omitted uses the checkout's current HEAD                                                                       |
| `profile`        | Composer profile id or name from Settings (`agent`, `provider_id`, `model`, `effort`, `permission_mode`), overridden by any explicit field                   |
| `notify`         | How the child reports to its parent: `auto` (default), `all`, `final` or `none`; omitted inherits the global Settings → Agents → Chat → **Child sessions report** (`spawnNotify`) default |
| `report_to_parent` | Default `true` gives the child instructions for a separately requested summary. Set `false` for human-only replies. Automatic forwarding follows `notify` independently. |

The resolved folder must exist on the resolved host.

When all four chat workers are busy, `session_start` still returns at once: the child is `queued` and starts when a worker frees, even across an ORC restart.

### Child reports, wake and the communication contract

Each spawn records a `notify` policy on the child's lineage — on the chat
lineage for ORC chat children, on the gateway row for managed native children.
Set it per spawn (`session_start`), for chat children under Settings → Agents →
Chat → **Child sessions report** (`spawnNotify`), or change it later with
`session_update` or `PATCH /api/sessions/live/{id}`; a change applies from the
child's next turn end. Only the session that started the child, one of its
ancestors, or a human may change the policy. For a managed native child, the
session watcher reads the gateway row's policy when it observes the child's
status transitions. A legacy `true`/`false` is read as `all`/`none`.

| `notify` | Child reports to its parent |
| --- | --- |
| `auto` (default) | Lifecycle events (waiting for a human, failed, stopped, interrupted) always as compact cards; the reply excerpt only when the parent or another ancestor started the turn. A finished turn the human started is never forwarded, and a human or mixed turn reports lifecycle status only, without private text. |
| `all` | Every lifecycle event with the reply excerpt (the pre-#767 behavior). |
| `final` | One compact status card on termination (failure, stop or interruption in chat, stop for a managed native session). Finishing a turn or waiting for input leaves the card available. No reply excerpt. |
| `none` | No automatic reports. The child can still send messages explicitly. |

`auto` is the smart default: a child that is only talking to the human in its
own chat does not forward those turns to a parent, so that conversation stays
private and the parent is not woken for work it did not request. Turn origin is
recorded when the turn starts (`human`, `session`, `spawn` or `system`) with the
sender session id, so a message arriving mid-turn cannot reclassify it; a mixed
turn counts as human.

#### Choosing a reporting pattern

| What you want | How to ask the Assistant |
| --- | --- |
| One review | “Start a reviewer with `notify: auto`. Give me its verdict and the most important finding.” ORC forwards the first answer automatically. No extra send is needed. |
| A longer assignment | “Use `notify: final` and `report_to_parent: true`. Report one verdict when the assignment is complete.” The worker must send the result. The automatic termination card only reports status. |
| Private interview | “Start an interviewer with `notify: none` and `report_to_parent: false`. Ask me one question at a time in that chat.” |
| An approved summary | “Start an interviewer with `notify: none` and `report_to_parent: true`. Show me a draft. Only after I approve it, send that summary to the parent as a reply to the original request.” This keeps the greeting from using the result slot. |
| Peer review | “Have the architect ask the reviewer directly. Give it the reviewer's session ID. Have the reviewer reply to that message. Return one recommendation.” Use `reply_to` for each question that needs its own answer. |
| Progress without a wake-up | “Send a progress card using `mode: notify`.” This is a single message. It leaves the result slot open. |

For an explicit answer, use `session_send` with the received message ID, for
example `{"reply_to":"<message id>","prompt":"Choose 24 minutes."}`.
Use `mode: "queue"` to wait for a safe point. Reuse the same `request_id` when
retrying a send after a timeout. Check the message state before retrying.
A queued reply reserves its result slot. Delivery confirms receipt. A failed or
cancelled reply can release that slot for the automatic result.

Treat `report_to_parent` as prompt guidance. It cannot restrict tool access
or prevent a later explicit send. Avoid `all` when a person may enter private
information. Automatic reports can include excerpts and session titles.

Every report starts with a header line,
`[orc child-session id=<id> outcome=<outcome>]`, so the parent can tell it from
human text; web chat renders it as a quiet collapsed card with the child title,
outcome, one-line summary and a link. While the parent is mid-turn, the report
waits in its pending-message queue (visible in chat with **Deliver now**,
reorder and cancel controls; never injected as an answer while waiting on a
human prompt) and delivers when the turn finishes, or starts the parent's next
chat turn when it is idle. The same delivery path carries human messages and
channel relays. If a resumed Codex chat still has an active writer in the
original CLI, queued delivery waits for it to release the session. Check the
original session before resending. ORC checks again on the next delivery pass.

#### Direction

The spawn prompt names the parent and explains whether ORC forwards the
initial answer. Human questions belong in the child's chat. For a separately
requested report, the child receives the original spawn message ID to use
with `reply_to`. ORC stores that request before work begins. An explicit
answer and the automatic result share one slot for the same request.

A delivered envelope names the sender, its relation to the recipient (`your
parent`, `your child` or `peer`), and the exact reply call. When a
session-origin message starts the turn, the envelope also says **This turn was
started by session `<id>`, not by the human**; attribution is computed on the
server and never taken from the message text. Both sides get the contract
line: a reply does not obligate another reply, and further work needs an
explicit request. A chain ends after three hops. A fresh human assignment
starts a new chain in the same chat. A reply using `reply_to` continues the
original request's chain, even if newer requests have arrived. Omitting
`reply_to` during an agent-driven turn still counts toward the limit.

#### Wake

A queued message to an idle session starts a turn, subject to the four chat
workers:

- **Idle ORC chat** — the delivery loop wakes it within a second, and retries
  every few seconds while anything is pending. The envelope says the turn was
  woken by the message, so the agent ends its turn instead of polling.
- **Queued or nested chat child** — starts when a worker frees; its notice
  waits meanwhile.
- **Idle ORC-managed native terminal** - ORC checks Claude's live registry
  on each retry. Messages stay queued while Claude is busy or waiting for
  input. If the registry entry is missing, ORC checks process ownership
  before attempting to resume the session.
- **External terminal** (a session ORC did not launch) — ORC never injects
  into a running turn. The message waits for the agent's next hook safe point;
  the human sees the waiting state, and a running agent must finish or emit a
  hook event before it reads the message.

Guardrails:

- Only a session's parent, or an ancestor of the parent, can explicitly `steer`,
  `interrupt` or stop it. Another session's default send falls back to `queue`;
  its explicit `steer` or `interrupt` is refused.
- A child inherits its parent chat's permission mode, agent options and tool
  allowlist; a child of any other session starts in the default permission mode.
  A child's permission prompt or question goes to a human, never to the parent.
- A child's notifications to its parent count toward the 20-messages-per-hour cap
  for that pair.
- A chain of started sessions stops at three levels, and a session can start
  at most ten sessions an hour.

External coordinators: an authenticated MCP HTTP client without `?session=`
gets a lightweight coordinator session (one per `?client=<name>`, reused across
requests) and can drive the same tools — `session_start` returns
`coordinator_session_id` plus the Settings `defaults` (children keep inheriting
the live defaults even after they change), children default `notify` to `none`,
and `session_wait`/`session_status`/`session_read` follow them. The client name
is attribution, not a security boundary: any holder of the shared API secret
may claim any name, and coordinators are never garbage-collected — each name
leaves a permanent root session, and unnamed clients share the default `mcp`
coordinator and its hourly spawn limit. A coordinator can wake the Assistant
and persistent agents with `queue`, like a person; agent sessions ORC started
still need to be the target's own workers or listed in its allowed peers. See
[MCP → Transports](./mcp.md#transports).

Chat and the session detail show the lineage: **Started by** links the parent,
and **Started N sessions** lists the children, including the worker sessions
of tasks the agent created with `task_create`.

![Lineage on a parent chat](/screens/session-lineage-desktop.png)

[Phone layout of a child chat](/screens/session-lineage-phone.png)

### Reconnecting to chat

After sleep or a network change, chat shows **Reconnecting…** while it restores
the conversation and follows any active reply. You can wait for the saved reply
without resending your message. The session list refreshes when updates resume.

### Following background work in chat

A conversation can keep working after its last message. Detached commands and
child sessions show up over the composer, so a quiet transcript does not read as
a stuck one:

- A tool call that starts detached work — a command or a subagent run in the
  background — is marked from its own input, so it works the same for every
  agent that can detach work.
- A running, queued or waiting child session appears as a row with **Open**
  (switch to its chat) and **Stop** (stop it and the sessions it started).
  Rows come from live session state — both sessions the chat spawned and the
  provider's own native subagents — follow the child's real status and clear
  when it settles.
- Each row keeps its own clock. One job reads as a single line; several fold
  into one summary row that expands to the full list. While the parent's turn
  has ended but children still work, the strip header reads **Waiting on N
  subagents** with a running timer instead of going quiet.
- The session list rolls the same truth up: a parent reads **Working** while a
  child holds a turn and **Needs you** when a child waits for a human, while
  its own status stays idle so a new message starts a turn immediately.
- ORC saves the first piece of streamed reply text and checkpoints additional
  text every three seconds while it arrives. After an abrupt restart, the last
  saved text appears as interrupted. Recent text may be missing. Check the
  transcript and any tool changes before continuing. ORC does not resend the
  prompt on restart.
- Claude reports running background commands across turns. For agents without
  a live inventory, detached tool rows come from the agent's latest turn and clear when the agent
  replies again: a backend that never reports a background command's exit
  cannot be checked, so ORC does not keep claiming it is running.
- In a chat ORC runs, the agent reports its subagents live and the turn's tree
  shows each one's status, tokens and duration as it works: Claude from its
  `task_started` / `task_progress` / `task_notification` events (nested by
  `parent_task_id`), Codex from `subAgentActivity` items and each child thread's
  token usage, OpenCode from its `task` tool calls (and from child-session updates
  when the agent streams them, nested by `parentID`). A subagent waiting on a
  permission prompt reads **Needs you**, and so does the chat while a subagent in
  its latest turn failed or waits. Running subagents also show over the composer.
- Claude chat saves the reply as soon as Claude finishes answering, even while
  a background command runs. You can send another message in the same session.
  When Claude responds to a task notification between turns, the follow-up
  appears as a separate assistant reply. Steers queued for another response
  continue on the live session.
  If a daemon restart or unexpected provider exit kills in-flight background work,
  the session reports `interrupted` (with `interruption_reason`) and notifies the
  agent on the next turn so it never assumes lost jobs succeeded. Use [Monitors](./mcp.md#session-monitors) for managed commands. Restart interrupts them.
- Observed runtime model names (including custom `ANTHROPIC_BASE_URL` /
  `ANTHROPIC_MODEL` endpoints) are tracked separately from configured aliases in
  `runtimeModel` / `runtime_model` and shown across chat headers, session settings,
  and session lists. Pi and the ACPX agents report no subagents, so nothing is
  shown, and **Capabilities** in the conversation details lists **Subagents** only
  for agents that report them.

Session-list details appear on hover or keyboard focus, or a touch hold on phone. They show title, agent, state, model, creation date when recorded, latest activity, working folder and host. Missing metadata is labeled **Not recorded**. Pending questions and tool approvals stay inside the conversation column; long commands wrap without widening chat.
