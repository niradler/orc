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
  The permission mode in **Settings → Assistant** (default: Bypass) means:
  - Claude: ORC tools only, no shell, all pre-approved. The mode sets only how far the
    Assistant may raise jobs and workers.
  - Codex: the mode is Codex's own approval and shell sandbox. Bypass runs an unsandboxed
    shell. Repository work goes to worker sessions started
  with `session_start`, on any agent; workers do not inherit the Assistant's tool limits.
- **Tools.** The Assistant uses ORC's meta tools (`tool_search`, `tool_describe`,
  `tool_invoke`, and `tool_execute` when `mcp.code_execution` is on), like any session.
- **Approvals.** None are enabled by default: the Assistant runs in Bypass, and what protects
  you is your rules and profile instructions, plus what the OS itself refuses without your
  password. Lower the mode in Settings when your use calls for it. Say in the Assistant's profile when you want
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
| Below **Handoff %** (default 40%) | Nothing; the next message continues the same session. |
| At or above **Handoff %** | When the session goes idle, shortly before Claude's prompt cache expires (other providers: after **Idle seconds**), ORC runs one handoff turn. |
| At or above **Burst %** (default 70%), or the provider compacted | ORC runs the handoff turn as soon as the turn ends. |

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
| `GET` `PUT` | `/settings/assistant` | Provider, model, `idleSeconds`, `handoffPercent`, `burstPercent` |
| `POST` | `/chat/assistant/thread` | The current Assistant session (created on first use) |
| `POST` | `/chat/stream` | Send to the Assistant with its thread id; a session with a handoff moves the send to a new session |
