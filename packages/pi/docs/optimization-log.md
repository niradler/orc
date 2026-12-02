# pi + porc optimization log

Goal: pi + porc on the Claude subscription (Sonnet 5.5) is the default ORC harness, tuned and proven
on harbor. This file is the running record for the write-up.

## Setup

| Piece   | Value                                                                                        |
| ------- | -------------------------------------------------------------------------------------------- |
| pi      | `@earendil-works/pi-coding-agent` 1.7.0 (needs Node >= 22.19; Node 24 via fnm)               |
| Model   | `anthropic/claude-sonnet-5-5`, Claude subscription through `pi auth login anthropic`         |
| porc    | `pi install ./packages/pi` locally; `dist/porc.js` bundle (`bun run bundle`) in containers   |
| harbor  | 0.27.0, built-in `pi` agent plus `harbor/porc_pi.py:PorcPi`                                  |
| Skills  | `.agents/skills` from cwd up to the repo root; harbor skills in `packages/pi/.agents/skills` |
| Context | `AGENTS.md` / `CLAUDE.md` from cwd and every parent, plus `~/.pi/agent/AGENTS.md`            |

`~/.pi/agent/settings.json`:

```json
{ "defaultProvider": "anthropic", "defaultModel": "claude-sonnet-5-5" }
```

## How PorcPi runs inside harbor

- Extends harbor's `Pi`: same install, same ATIF trajectory, plus `--extension /tmp/porc/porc.js`.
- porc reaches the host ORC at `http://host.docker.internal:7700` over MCP HTTP
  (`PORC_MCP_TRANSPORT=http`), so no `orc` binary goes into the container.
- `PORC_RULES=false`: `orc rules hook` reads the local ORC database, which a container lacks, and
  blocking events fail closed.
- `PORC_ASK_PROJECT=false`: headless runs never wait on the project picker.
- Subscription auth: harbor forwards `ANTHROPIC_OAUTH_TOKEN` for the anthropic provider.

## Run

```bash
cd packages/pi && bun run bundle
export ANTHROPIC_OAUTH_TOKEN="$(pi auth print-bearer-token --provider anthropic --min-expiry 2h)"
cd harbor
harbor run -d NovitaAI/tb21-code-debug -a pi        -m anthropic/claude-sonnet-5-5 -n 4 --ak version=1.7.0
harbor run -d NovitaAI/tb21-code-debug -a porc_pi:PorcPi -m anthropic/claude-sonnet-5-5 -n 4 --ak version=1.7.0
```

## porc production-readiness fixes

| Bug                                                                                                | Fix                                                    | Test                                                            |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------- |
| `PORC_DISABLED=true` still ran the rule hook, and with no `orc` binary every tool call was blocked | rule gate requires `enabled && rules`                  | `PORC_DISABLED skips rule enforcement even when ORC is offline` |
| `rule_add` / `rule_remove` / `job_create` auto-approved when Pi had no UI (`-p`, JSON)             | refuse with "needs confirmation"                       | `job_create without a UI is refused instead of auto-approved`   |
| MCP client stayed dead after the transport closed; a connect timeout leaked the transport          | reset on `onclose`, close transport on connect timeout | `reconnects after the transport closes`                         |
| A prompt blocked by a rule in `-p` exited silently                                                 | reason written to stderr                               | -                                                               |

Known, not yet fixed: recall can exceed its ~900 character cap (names and headers are not
budgeted), the context index is uncapped and re-injected after compaction, and an elicitation
answered in the UI is cut off by the 5 s MCP call timeout.

## Results

| Run      | Agent  | Tasks | Pass | Tokens | Notes |
| -------- | ------ | ----- | ---- | ------ | ----- |
| baseline | pi     |       |      |        |       |
| porc v0  | PorcPi |       |      |        |       |
