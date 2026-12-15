# ORC Assistant

The ORC Assistant is one persistent conversation in the web side panel that operates
every ORC project through ORC's own MCP tools: tasks, flows, worker sessions on any
coding agent, KB, memory, pads, skills and jobs. Open it with **Assistant** in the
workspace header. Use the side panel selector to switch between the Assistant and
other persistent agents. Use **Session history** to resume a conversation with the selected agent. Each agent
has its own list, ordered by recent activity. On a phone the Assistant opens full screen.
Choose **Back to chat** in full screen to return to regular sessions.

**New session** starts an empty conversation with the same agent and persistent memory.
It carries over no transcript, provider session or handoff. Wait for a reply to finish
before switching. If another tab switches conversations, resume yours before sending.

## How it runs

- **Automatic handoffs stay in one conversation.** Each Assistant session is a chat thread in the
  `assistant` project (folder `<ORC_HOME>/assistant`). When a session's context grows, ORC
  writes a handoff and the next message opens a new session linked to the previous one.
  Scroll up in the panel to read earlier sessions; a **New session · handoff** divider
  separates them.
- **Agent profile.** The Assistant's instructions are the `assistant` agent profile at
  `<ORC_HOME>/assistant/.apm/agents/assistant.agent.md`, followed by the bundled
  `orc-assistant` skill. Edit either one; delete the profile file to restore the default
  on the next message. A changed profile, skill or provider applies on the next message.
- **Provider.** In **Settings → Assistant**, choose an enabled provider. Its profile
  determines the runtime (Claude, Codex, Gemini, OpenCode or Pi). Choose a model from
  the live catalog or enter a custom ID, then set reasoning effort and permission mode.
  Automatic prefers the first enabled Claude provider, then Codex. The operating profile
  and `orc-assistant` skill are unchanged. The permission mode (default: Default) means:
  - Claude pre-approves ORC tools. Native tools follow the selected permission mode.
    Enabling Bash makes it available without granting blanket approval for commands.
    Permission mode also limits job and worker permissions.
  - Codex: the mode is Codex's own approval and shell sandbox. Bypass runs an unsandboxed
    shell.
  - Gemini, OpenCode, Pi: the mode applies where the adapter supports it; ORC reports any
    rule-enforcement gap. Workers do not inherit the Assistant's native tool limits.
- **Tools.** The Assistant uses ORC's meta tools (`tool_search`, `tool_describe`,
  `tool_invoke`, and `tool_execute` when `mcp.code_execution` is on), like any session.
- **Approvals.** None are enabled by default. Say in the Assistant's profile when you want
  to be asked, or enable the `ORC Assistant ·` presets in the rules catalog
  ([Agent rules](./agent-rules.md)). An agent cannot raise a session's permission mode
  above its own.

## Native tools

In **Settings → Assistant → Native tools**, choose the tools the Assistant can use
directly in chat and select **Save changes**. Changes apply on the next turn.
Claude and Pi support this list. Other backends control their own tools, and the
form indicates when ORC cannot enforce individual choices.

**Bash**, **Read**, **Glob** and **Grep** start enabled. **Edit** and **Write** start
off. Bash can still read and change files through shell commands. Turn it off if
you want to limit file access, or select **Block all native tools** to keep only
ORC tools. The list applies to the built-in Assistant chat, leaving channels,
named agents and team access unchanged.

The Assistant handles small requests such as checking a file or running a short
command directly when possible. It delegates longer investigations and multi-step
changes to workers with `session_start`.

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
| `GET` `PUT` | `/settings/assistant` | `providerId`, `model`, `effort`, `agentOptions`, `nativeTools`, `permissionMode`, `idleSeconds`, `handoffPercent`, `burstPercent`, `handoffTokens` |
| `GET` | `/agent-instances/{id}/conversations` | List conversation heads for `assistant` or a named agent |
| `POST` | `/agent-instances/{id}/conversations` | Send `{"action":"new"}` or `{"action":"resume","threadId":"…"}` to select the active conversation |
| `POST` | `/chat/assistant/thread` | The current Assistant session (created on first use) |
| `POST` | `/chat/stream` | Send to the Assistant with its thread id; a session with a handoff moves the send to a new session |

## Persistent agents

The header Assistant is persistent. **New Chat** opens a regular session.
Ask for "a developer" to start a temporary worker from an inventory profile.
Ask for "our existing Developer" to reach that named agent's current conversation.
The persistent agent keeps decisions and follows up. It can answer a status
question directly and delegate implementation to a fresh worker with just the
assignment's context. Spawning a worker never makes it persistent. A [saved flow](./task-flows.md)
can resume the same worker for rework within the run.


In **Agents**, open a shared or packaged profile. Choose **Launch agent** for a
single run, or **Create persistent agent** for an address you can return to.
Pick a unique lowercase ID and a compatible provider. Approval presets and
peer grants are optional. Two instances of one profile keep separate projects,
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
Named agents use `<ORC_HOME>/persistents/<id>/instance.json`. When upgrading, the first
boot copies the previous Assistant settings. Existing conversations and project
bindings stay in place. Subsequent boots load the definitions, restore timers and
retry incomplete setup. The built-in Assistant keeps its original morning brief and memory digest.
Ask in chat to schedule work and manage the resulting schedule in Jobs. For a
multi-step process, schedule a saved flow. Manage approval policies in Rules. Opening an instance
or restoring a timer does not itself send a model prompt.

For example, ask Assistant to schedule a fresh developer every Friday at 09:00
to check a release task and leave a report with your existing Developer. The
Job runs the library profile. Its prompt directs the worker to send a notification
to `agent:developer` without waking the recipient. Check delivery separately
from the Job's completion status.

Export creates a portable JSON definition with a profile reference, timing
settings and presets. It excludes grants, permissions, local model and provider
settings, credentials, local paths and history. Install the referenced profile
on the destination before importing. The built-in template uses the stock
Assistant instructions. Private edits to the original are not copied.
Import into a new ID to keep independent state. If the inventory reports an
invalid definition, check the referenced profile and restore a valid definition
in that instance's folder. Never copy another instance's database binding.

### Save and run a Flow from chat

Ask Assistant to preview the steps in a project. After reviewing the draft, ask it to save.
With default permissions the built-in Assistant waits for a one-time approval in Notifications.
Running the saved revision requires a separate approval. Check the project, definition and inputs
before approving. An unanswered request expires after two minutes. If the Flow changes, review
the new revision before starting it. Canceling the turn invalidates its pending action.
This approval covers a single save or start. Enabling schedules and other Flow controls retain
their existing permission requirements.

### Choose where to remember something

Ask the built-in Assistant to ?Remember globally that we report ETAs in UTC? to share
one fact across projects. A project fact with the same name wins in that project.
Startup memory and context rank the remaining facts together. Existing private notes
stay private and are never promoted automatically.

Other agents can [propose a shared fact](./mcp.md#memory) through normal messaging.
A human operator can also [grant and revoke](./cli.md) direct writes for a named agent.
Access to a private project or a worker session does not confer global write access.

A named agent keeps one conversation across assignments. Its short notes survive a restart.
When a persistent agent omits the project on a memory call, ORC uses its private home even if
another project is active. A regular session keeps its existing project defaults.

- “Remember to put the owner first in my summaries” goes to the agent's private memory.
- “Remember that Release needs a signed build” goes to Release when the work project is clear.
- “Save our deployment guide for Release” uses that project's KB. Ask explicitly to share across all projects.

The agent chooses the destination from your words. Check its reply for the project it used.
KB searches can include global material. Use project scope for a single project.
A KB document ID selects the stored record directly. Peer access checks still apply.
Workers start with fresh conversations and can inherit their parent's access. Share only the
context needed for the assignment. A manager's conversation can contain several projects.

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

A channel route can talk to a persistent agent instead of starting a project worker. Each chat or thread becomes a side session of that agent. It uses the agent's provider, instructions, tools, rules and memory. Its transcript stays separate from the agent's web conversation.

1. In **Settings → Connections → Channels**, edit a connection. Under **Recipients**, authorize a chat and sender, then choose **Set up agent replies**. New setups start with **Use ORC Assistant**. You can pick another persistent agent.
2. Apply the rule, review **Routing**, and save the connection. The first matching rule wins. For thread replies, ORC also checks the original route using the opening text and the current sender and time. Put sender-specific rules above that route. A final **Otherwise → Ignore** still lets eligible replies continue without repeating the prefix. A message that matches no route gets a refusal.
3. Only approved senders can talk to the agent. Approval and question buttons appear in the same chat.

Side sessions are listed under their agent in **Packages → Agents → Persistent agents**. `/agent`, `/model` and `/project` are fixed for these routes. Replies are recorded first and retried on restart after access is checked again.

## Team access

Use **Settings → Team** on each ORC to copy its installation ID. Enable API authentication first. Use HTTPS origins for peers. Plain HTTP is supported only on 127.0.0.1 for local testing. Choose an enabled Claude SDK provider for remote turns. Other backends cannot enforce this isolation mode.

### Connect two installations directly

1. On Maya’s ORC, open **Settings → Security → Scoped access tokens**. Select **Direct A2A**, enter Nir’s installation ID, name the token and choose its expiry. Copy the credential once.
2. On Maya’s **Team** page, create a **Team Assistant** if desired. Under **Incoming access**, choose Nir’s direct token, the Atlas project and **Project status**. In **Agents**, search for and select one or more agents. They share the selected permission and project. You can revoke each independently. Save the selection. Each token needs its own grant.
3. On Nir’s **Team** page, open **Connections**. Enter Maya’s name, URL and installation ID. Choose **Direct token**, paste the credential and save.
4. In Nir’s private Assistant chat ask “Ask Maya’s Team Assistant for the status of Atlas and tell me what is blocked.” Check the peer name, request and task IDs. Repeat the setup in reverse if Maya also needs access to Nir’s ORC.

### Use a team issuer

One manager selects **Enable signing on this ORC**. The manager shares the issuer ID, HTTPS URL and public key through a trusted channel. In **Security**, create a separate **Team enrollment** credential for each member installation. Keep the signing key on the manager’s ORC.

Each member enters the manager details and their own enrollment credential under **Join or manage a team**. Configure connections and incoming grants as above, choosing **Team JWT** and the peer’s installation ID. Members never need to exchange bearer credentials with each other. A manager issues a signed JWT for a single destination on demand. The issuer must be available for new requests. An issued JWT lasts at most five minutes. Revoking enrollment stops renewal. Revoke the incoming grant at the receiving ORC to block further operations there immediately. Bearer credentials identify the authorized installation by claim, so keep each credential private.

### Choose what to expose

- **Project status** sends task counts by state and up to ten blocked task titles to the selected local model. No source files or tool calls are required.
- **Status and messages** also accepts a question up to 4,000 characters. Persistent targets can refer to their last three replies in the same granted conversation. A regular profile starts fresh.
- **Trusted personal Assistant** accepts questions across all projects. Select Personal Assistant alone to enable this option. Explicitly use `agent: assistant`, `project: "*"` and `action: message`. The peer can read private project and task details using `project_list`, `task_list` and `task_get`. V1 excludes writes, execution, external connections and onward delegation. Named projects always use their own grant.

The Team Assistant uses the existing persistent agent settings with a separate home, project, memory and KB. Remote requests use Team isolation and never resume your local conversation or automatically load private memory. Only a running turn in the primary private Assistant conversation can send a Team request. Channel and side sessions cannot delegate. Only explicitly selected agents are available. The audit log tracks the verified peer, remote request and task references. A cloned installation with a new installation ID requires fresh setup. Disconnecting a connection stops local sends. Revoke incoming access separately.

### Delivery and recovery

```mermaid
sequenceDiagram
    participant A as Local Assistant
    participant I as Team issuer
    participant B as Peer ORC
    opt Team authentication
      A->>I: Request destination JWT
      I-->>A: Short-lived token
    end
    A->>B: SendMessage with stable request ID
    B->>B: Check grant and persist task
    B-->>A: Task ID
    A->>B: GetTask
    B-->>A: Authorized state and result
```

The caller polls for up to 40 seconds. For an offline peer or a pending result, ask the same conversation to retry with the original request ID and same arguments. Completed work remains available for 24 hours subject to the original grant. An interrupted run without a recorded outcome fails after the recovery window. ORC never automatically replays uncertain side effects.
