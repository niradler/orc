# Connect Pi to ORC

Install `@orcai/pi` to connect Pi to ORC for project context, memories, skills, tasks, jobs and rules. Pi's models and provider credentials remain configured in Pi.

## Install and start

Install the extension, open a repository, then run `/orc` in Pi. ORC must be running and the `orc` executable must be on `PATH`.

```sh
pi install npm:@orcai/pi
```

## Use ORC from Pi

The extension detects the ORC project for the current folder or prompts you to choose one. Ask naturally to save a memory, schedule a job or add a rule. It asks before creating a job or activating a rule. ORC rules must be enabled in Settings.

| Request | Action | Confirmation |
| --- | --- | --- |
| remember … | `memory_create` | None |
| schedule … | `job_create` | Asks first |
| block … | `rule_add` | Asks first |

ORC stores memories and skills centrally, so other connected agents can use them. Pi also loads local skills from `.agents/skills`, `.pi/skills` and `~/.pi/agent/skills`; local skills win when names conflict. See [Skills](./skills.md).

Long-running ORC operations can continue as durable tasks. Use `task_start`, then check with `task_status` and `task_result`; use `task_cancel` to cancel active work. This avoids blocking a Pi turn while a job or session wait completes.

## Configure

User settings are in `~/.pi/agent/porc.json`; project settings are in `.pi/porc.json`. Project settings apply after Pi trusts the folder. See the [package README](https://github.com/niradler/orc/tree/master/packages/pi#readme) for environment overrides.

| Key | Default | Purpose |
| --- | --- | --- |
| `apiBase` | `~/.orc/config.json` or `http://127.0.0.1:7700` | ORC API origin |
| `secretEnv` | — | Environment variable holding the API secret |
| `project` | Detected | Fixed ORC project |
| `autoProject` / `askProject` | `true` / `true` | Detect project and prompt if none matches |
| `autoContext` | `true` | Load context index once per session |
| `rules` | `true` | Enforce ORC rules in Pi |
| `transport` | `stdio` | `stdio` runs `orc mcp`; `http` uses `<apiBase>/mcp` |
| `recall.*` | 4 memories, 3 skills, 900 chars | Per-prompt hint budget |

Available commands include `/orc`, `/orc-context`, `/orc-project`, `/orc-skills`, `/orc-remember`, `/orc-doctor`, `/orc-theme` and `/orc-reload`. Session flags include `--porc-api-base`, `--porc-project`, `--porc-no-context`, `--porc-no-recall` and `--porc-no-rules`.

## Optional context checkpoints

Start Pi with `PORC_CONTEXT_MODE=managed` to enable the `context_checkpoint` tool. When the conversation reaches 40,000 tokens, Pi prompts the agent to save a handoff note. Set `PORC_CONTEXT_LIMIT` to change that threshold.

After a successful checkpoint, the model sees the original task, the note, the latest request and subsequent messages. Earlier details omitted from the note remain in the session file. Failed or incomplete checkpoints leave the previous context intact. Leave the mode unset to keep the default behavior.

See [Connect agents](./connect-agents.md) for shared MCP setup.
