# Pi and porc

[Pi](https://pi.dev) is a terminal coding agent. `@orcai/pi`, called **porc**, makes ORC the
engine of a Pi setup. Memories, skills, project context, cron jobs and rules all live in ORC
and are used from Pi. porc does not touch Pi's models or providers.

## Install

```bash
pi install npm:@orcai/pi
```

Start Pi in a repository and run `/orc`. ORC must be running, and `orc` must be on `PATH`.

## What you get

| Piece      | Behavior                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `orc` tool | Context, memories, skills, projects, jobs, rules, durable tasks, and any ORC tool through `search` → `describe` → `invoke` |
| Recall     | A small hidden hint of relevant ORC memories and skills per prompt; nothing is preloaded                      |
| Rules      | ORC rules for the workspace run on Pi `tool_call`, `tool_result` and `input` through `orc rules hook pi`      |
| Projects   | Detects the ORC project for `cwd`, including nested folders, or asks you to pick one: existing, new or global |
| Theme      | `porc` and `porc-light`, matching `DESIGN.md`; apply with `/orc-theme`                                        |

Rules fail closed: if the rules plan cannot be loaded because ORC is offline or the fetch
failed, blocking events (`tool_call`, `input`) still run the hook against the local ORC
database, exactly like the Claude and Codex adapters. The plan refreshes at least every
30 seconds during a session, so rules activated later apply without restarting Pi.

Memories and skills you create from Pi are written to ORC, so other agents and the UI see
them. Pi still loads local skills from `.agents/skills`, `.pi/skills` and
`~/.pi/agent/skills`, and local skills win on name clashes. ORC skills are fetched on
demand and never copied to disk, so there is nothing to sync. When ORC advertises
[Skills over MCP](./mcp.md#skills-over-mcp-resources), porc reads skill text through
`skills/list` and `skill://` resources and verifies the manifest; otherwise it falls back
to the `skill_list` and `skill_read` tools. Pi sessions are already read
by ORC's session archive.

Long ORC tools can outlive Pi's turn. `task_start` starts a [durable task](./mcp.md#tasks-long-running-tool-calls)
and returns its id, `task_status` polls it, `task_result` returns the payload once it is
terminal, and `task_cancel` cancels a running task. Use them for `job_run`, `session_wait`
and other long calls instead of blocking the conversation.

Pi negotiates MCP on HTTP and stdio. With revision `2026-07-28`, the final poll
includes the result. When you check a task that needs input in interactive Pi,
Pi shows the form and sends your answer to the running task.

Live MCP elicitations, when an ORC tool needs input mid-call, appear as Pi prompts (a
selector for choices, a text input for free values, or a confirmation when there is no
form schema). For synchronous HTTP and 2026 stdio calls, ORC routes questions to Notifications and your chat
channels instead.

While Pi is open, porc registers the session in `~/.orc/live-sessions` with Pi's process id,
so ORC shows it as running or idle, refuses session messages while it is open, and refuses
chat turns while it runs a turn. It shows as ended when Pi exits or its process dies.

A Pi launched without a prompt is not registered, so it leaves no session behind in ORC,
and a resumed session is registered as soon as it opens.

## Ask for it in chat

```text
remember that staging deploys need a feature flag
schedule a dependency audit every Monday at 9
block the agent from running ssh
```

These map to:

| Request    | Action                                                      | Confirmation |
| ---------- | ----------------------------------------------------------- | ------------ |
| remember … | `memory_create`                                             | none         |
| schedule … | `job_create`: a cron job that runs Pi in the current folder | asks first   |
| block …    | `rule_add`: activates a new rule revision for the workspace | asks first   |

A rule applies to every agent ORC governs. ORC rules must be enabled in Settings.

## Configure

User config lives at `~/.pi/agent/porc.json`. Project config lives at `.pi/porc.json`, and
porc reads it only after Pi trusts the project. The full option and environment variable
reference is in the
[package README](https://github.com/niradler/orc/tree/master/packages/pi#readme).

| Key                          | Default                                         | Purpose                                             |
| ---------------------------- | ----------------------------------------------- | --------------------------------------------------- |
| `apiBase`                    | `~/.orc/config.json` or `http://127.0.0.1:7700` | ORC API origin                                      |
| `secretEnv`                  | —                                               | Environment variable that holds the API secret      |
| `project`                    | detected                                        | Fixed ORC project                                   |
| `autoProject` / `askProject` | `true` / `true`                                 | Detect the project, and prompt when none matches    |
| `autoContext`                | `true`                                          | Inject the context index once per session           |
| `rules`                      | `true`                                          | Enforce ORC rules in Pi                             |
| `transport`                  | `stdio`                                         | `stdio` runs `orc mcp`; `http` uses `<apiBase>/mcp` |
| `recall.*`                   | 4 memories, 3 skills, 900 chars                 | Per-prompt hint budget                              |

## Commands

`/orc`, `/orc-context`, `/orc-project [name|new|global|auto|reset]`, `/orc-skills`,
`/orc-remember name | when | content`, `/orc-doctor`, `/orc-theme`, `/orc-reload`.

Session flags: `--porc-api-base`, `--porc-project`, `--porc-no-context`,
`--porc-no-recall`, `--porc-no-rules`.

## Evaluate and fine-tune

The package docs cover measuring porc with harbor and the open-model LoRA trained for it:

- Capability suite: `packages/pi/harbor` — 13 tasks that check the right ORC call at the right time (`run_orc_eval.py`).
- Round-by-round scores: [optimization-log.md](https://github.com/niradler/orc/blob/master/packages/pi/docs/optimization-log.md).
- Fine-tune weights and recipe: [niradler/Qwen3.8-27B-pi-porc](https://huggingface.co/niradler/Qwen3.8-27B-pi-porc) (pass rate 67.1% → 80.7% vs the pi adapter on porc-bench).

Details and install steps for the eval live in
[packages/pi/docs/README.md](https://github.com/niradler/orc/blob/master/packages/pi/docs/README.md).

For the MCP and skills setup shared with other agents, see
[Connect agents](./connect-agents.md).
