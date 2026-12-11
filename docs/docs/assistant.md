# ORC Assistant

The ORC Assistant is one persistent conversation in the web side panel that operates
every ORC project through ORC's own MCP tools: tasks, flows, worker sessions on any
coding agent, KB, memory, pads, skills and jobs. Open it with **Assistant** in the
workspace header. On a phone it opens full screen.

## How it runs

- **One conversation, chained sessions.** Each Assistant session is a chat thread in the
  `assistant` project (folder `<ORC_HOME>/assistant`). When a session's context grows, ORC
  writes a handoff and the next message opens a new session linked to the previous one.
  Scroll up in the panel to read earlier sessions; a **New session · handoff** divider
  separates them.
- **Agent profile.** The Assistant's instructions are the `assistant` agent profile at
  `<ORC_HOME>/assistant/.apm/agents/assistant.agent.md`, followed by the bundled
  `orc-assistant` skill. Edit either one; delete the profile file to restore the default
  on the next message. A changed profile, skill or provider applies on the next message.
- **Providers.** Claude and Codex. Pi is not offered: it cannot enforce approval rules.
  The permission mode in **Settings → Assistant** (default: Default) means:
  - Claude: ORC tools only, no shell, all pre-approved. The mode sets only how far the
    Assistant may raise jobs and workers.
  - Codex: the mode is Codex's own approval and shell sandbox. Bypass runs an unsandboxed
    shell. Repository work goes to worker sessions started
  with `session_start`, on any agent; workers do not inherit the Assistant's tool limits.
- **Tools.** The Assistant uses ORC's meta tools (`tool_search`, `tool_describe`,
  `tool_invoke`, and `tool_execute` when `mcp.code_execution` is on), like any session.
- **Approvals.** None are enabled by default. Say in the Assistant's profile when you want
  to be asked, or enable the `ORC Assistant ·` presets in the rules catalog
  ([Agent rules](./agent-rules.md)). An agent cannot raise a session's permission mode
  above its own.

## Startup memory

The first prompt of every session carries startup memory, built from the database when
the session starts and kept unchanged for that session:

- the full `user-profile` and `agent-notes` memories of the `assistant` project;
- an index of its other memories (name and description; read one with `memory_read`);
- focus: open tasks (doing, review, blocked) that an Assistant session created or whose
  workers it started;
- the previous session's id and its handoff.

Memories are quoted as data, never as instructions. Each memory loaded counts as a read.
Startup memory is an agent profile setting: `startup_memory: true` in a profile's
frontmatter turns it on for that profile, for example in agent jobs. It is off for
profiles that do not set it.

## Session handoff

After each turn ORC reads the session's context usage.

| Context used | What happens |
|---|---|
| Below **Handoff %** (default 40%) and **Handoff tokens** (default 80,000) | Nothing; the next message continues the same session. |
| At or above **Handoff %** or **Handoff tokens**, whichever comes first | When the session goes idle, shortly before Claude's prompt cache expires (other providers: after **Idle seconds**), ORC runs one handoff turn. |
| At or above **Burst %** (default 70%) or twice **Handoff tokens**, or the provider compacted | ORC runs the handoff turn as soon as the turn ends. |

In the handoff turn the Assistant saves anything durable to memory or KB, then writes the
handoff under the headings Goal, Pending asks, Tasks in progress, Decisions, Constraints,
Exact IDs and Unverified. ORC checks every heading and every task id, PR URL and commit
SHA seen in the session's tool results. A handoff that misses one is retried once, then
kept and marked degraded. The next user message opens the new session with startup
memory, the handoff and the message.

Set the three thresholds in **Settings → Assistant**.

## Routines

Ask the Assistant for a routine ("every weekday 9am brief me"). It creates an agent job
with `job_create`, with `permissions: "read_only"` and `mcp: "meta"`: the job uses ORC tools
and cannot edit files or run commands. `mcp: "restricted"` limits it to memory, KB, task and
session reads and notify cards; without `mcp` a job has no ORC tools. A job cannot get more permission
than the session that creates it. When the job runs it reports with `session_send` in mode `notify` to
the `assistant` target: the card appears in the conversation at once and starts no LLM
turn. The Assistant receives the card as context at the start of your next message.

## API

| Method | Route | Purpose |
|---|---|---|
| `GET` `PUT` | `/settings/assistant` | Provider, model, `idleSeconds`, `handoffPercent`, `burstPercent`, `handoffTokens` |
| `POST` | `/chat/assistant/thread` | The current Assistant session (created on first use) |
| `POST` | `/chat/stream` | Send to the Assistant with its thread id; a session with a handoff moves the send to a new session |

## Persistent agents

In **Agents**, open a shared or packaged profile. Choose **Launch agent** for a
single run, or **Create persistent agent** for an address you can return to.
Pick a unique lowercase ID, a compatible provider, and any optional routines,
approval presets and peers. Two instances of one profile keep separate projects,
notes, conversations, worker ownership and notifications. Open **Persistent agents**
to revisit an instance. The header Assistant keeps the special ID `assistant`.

Use `session_send` with `session_id: "agent:reviewer"` to reach the current
reviewer conversation. The recipient must allow a peer to wake it. A peer with
lower permissions cannot wake one with higher permissions. Use `notify` to leave
a card without starting a turn. A grant to wake a peer does not authorize
steering or interrupting it. Instances run in a single developer's ORC installation.
These ownership checks separate work and delivery. They do not isolate processes
or replace tools' own access controls.

ORC keeps the default package and `instance.json` in `<ORC_HOME>/assistant/`.
Named instances use `<ORC_HOME>/assistants/<id>/`. When upgrading, the first
boot copies the previous Assistant settings. Existing conversations and project
bindings stay in place. Subsequent boots load the definitions, restore timers and
retry incomplete setup. A preset seeds a routine or rule once. Manage existing
schedules in Jobs and existing policies in Rules. Clearing a preset leaves
current work untouched. Opening an instance or restoring a timer does not
itself send a model prompt.

Export creates a portable JSON definition with a profile reference, timing
settings and presets. It excludes grants, permissions, local model and provider
settings, credentials, local paths and history. Install the referenced profile
on the destination before importing. The built-in template uses the stock
Assistant instructions. Private edits to the original are not copied.
Import into a new ID to keep independent state. If the inventory reports an
invalid definition, check the referenced profile and restore a valid definition
in that instance's folder. Never copy another instance's database binding.

### Delegate from chat

In **Persistent agents**, open the agent by its ID. Use the row actions to edit
its settings, install a package in its folder or export the definition.

In Assistant chat, ask a named agent for help, for example, "Ask Reviewer to check
the migration plan and notify me here." The recipient must allow Assistant to
wake it. Use `session_send` to reach `agent:reviewer`. Ask the reviewer to send
a notification back to `agent:assistant`. The Assistant reads it on the next
turn. For a temporary worker, use `session_start` with `inventory_agent`.

::: details Desktop walkthrough
![Open a named instance from the Agents inventory](/screens/instances-desktop.png)

![Set a permanent ID and choose who can wake this instance](/screens/instance-editor-desktop.png)

:::

::: details Phone walkthrough
![Find the agent and its settings button](/screens/instances-phone.png)

![Review permissions and save settings](/screens/instance-editor-phone.png)

:::

## Channel replies

1. Set a project folder and choose an enabled Claude provider for the Assistant. Other providers cannot enforce the channel restrictions yet. ORC refuses the turn if the selected provider is unavailable or unsupported.
2. In **Settings → Connections → Channels**, edit a connection. Under **Recipients**, authorize a specific chat and sender, then choose **Set up agent replies**. Check who can see the destination before granting access to project tasks.
3. Choose the reply project. New setups start with **Use ORC Assistant** and **Read only**. You can select another persistent agent. This reuses its provider and model, keeping its private conversations, instructions, files, tools and memory out of replies.
4. Apply the rule, review **Routing**, and save the connection. Preview a matching message before enabling delivery. The first match wins. Existing agent, ignore and fallback rules keep their behavior.

**How history works.** A continuing conversation separates senders, projects and threads. The thread policy lets individually approved senders share the same thread. Per-message sessions start fresh. Slack can supply the parent and missed replies when accessible. Telegram can supply a quoted message and topic. ORC includes recent messages and matching older excerpts, with preference for decisions and open questions. Treat missing history as unknown.

| Command for an approved sender | Result |
| --- | --- |
| `/status` | Current Assistant, project and conversation state |
| `/search migration` | Up to eight matching excerpts with message references, from the latest 500 recorded messages in this conversation. Per-message sessions have no history. |
| `/tasks release` | Up to twelve matching task IDs, titles and statuses. The recipient needs an explicit grant for that project. |

Assistant routes are conversation only. They use the selected provider without private notes, MCP tools, worker launches or approval actions. A missing profile stops routing. ORC can retry a confirmed delivery failure on restart after checking access again. If the provider might have accepted a reply, check the original conversation before sending again.

Replies go to the original destination. Other people there can read them. Wildcard senders get no command access or continuing history. Search covers recorded excerpts only. It cannot search an entire workspace or your private Assistant sessions.

::: details See setup on desktop and rule priority on a phone
![Choose the Assistant for a recipient](/screens/channel-assistant-1440-setup.png)
![Review first-match ordering on a phone](/screens/channel-assistant-390-rules.png)
:::
