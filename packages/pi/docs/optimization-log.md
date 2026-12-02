# pi + porc optimization log

Goal: pi + porc on the Claude subscription (Sonnet 5.5) is the default ORC harness, tuned and proven
on harbor. This file is the running record for the write-up.

## Setup

| Piece   | Value                                                                                           |
| ------- | ----------------------------------------------------------------------------------------------- |
| pi      | `@earendil-works/pi-coding-agent` 1.7.0 (needs Node >= 22.19; Node 24 via fnm)                  |
| Model   | `claude-bridge/claude-sonnet-5-5` through `pi-claude-bridge@0.13.2` (Claude Code via Agent SDK) |
| porc    | `pi install ./packages/pi` on the host, loaded natively from `~/.pi/agent/settings.json`        |
| harbor  | 0.27.0, host agents `harbor/porc_pi.py:HostPi` / `HostPorcPi`                                   |
| Skills  | `.agents/skills` from cwd up to the repo root; harbor skills in `packages/pi/.agents/skills`    |
| Context | `AGENTS.md` / `CLAUDE.md` from cwd and every parent, plus `~/.pi/agent/AGENTS.md`               |

`~/.pi/agent/settings.json`:

```json
{ "defaultProvider": "claude-bridge", "defaultModel": "claude-sonnet-5-5" }
```

## Auth route: plan quota only

pi's own `anthropic` provider with subscription OAuth is billed as per-token extra usage when used
from a third-party harness (`ANTHROPIC_SUBSCRIPTION_AUTH_WARNING` in pi-coding-agent
`dist/modes/interactive/interactive-mode.js`). Every run here goes through `pi-claude-bridge`, which
drives Claude Code through the Agent SDK and draws from the Claude plan's quota.

Host proof:

```bash
CLAUDE_BRIDGE_DEBUG=1 pi -p "Reply with exactly: ok"
grep rate_limit_event ~/.pi/agent/claude-bridge.log
# rate_limit_event ... "rateLimitType":"five_hour" ... "isUsingOverage":false
```

## How the agents run in harbor

pi runs on the Mac exactly as Nir runs it: real `pi` 1.7.0 under Node 24, real `~/.pi/agent`
(bridge provider, porc package, extra-usage guard), Claude Code on the keychain login, ORC rules
enforced natively by the host `orc` binary. Only the tools move: `harbor/docker-tools.ts`, loaded
with `-e`, swaps pi's default `read` / `write` / `edit` / `bash` for versions that run in the task
container through `docker exec` (pluggable operations, adapted from pi's `examples/extensions/ssh.ts`)
and sets the prompt's cwd section to the container workdir.

| Agent                          | Difference                                                           |
| ------------------------------ | -------------------------------------------------------------------- |
| `harbor/porc_pi.py:HostPi`     | `PORC_DISABLED=true` (porc off, rules off): the baseline             |
| `harbor/porc_pi.py:HostPorcPi` | `PORC_PROJECT=harbor-eval`, so benchmark memories stay out of global |

`run()` reads the container id (`hostname`) and workdir (`pwd`) from harbor's environment, starts
`fnm exec --using=24 pi --print --mode json --session-dir <trial>/agent/pi/sessions -e docker-tools.ts`
in an empty temp dir with the instruction on stdin, and drops the host's `ANTHROPIC_*` /
`CLAUDE_CODE_*` variables (this shell is a Claude Desktop child; the bridge would pass them to
Claude Code). harbor's own `Pi` parser turns the session into `trajectory.json` and token counts.
`CLAUDE_BRIDGE_DEBUG=1` keeps `rate_limit_event` lines in `~/.pi/agent/claude-bridge.log`, read
before and after each run for plan utilization.

Check on `fix-git` (porc, 1 trial): reward 1.0 in 36 s; every `bash` call ran in the container
(`git reflog` in `/app/personal-site`), the trajectory has the `orc` tool, the ORC prompt section and
the `porc-context` message for `harbor-eval`. Cheat check on that trial: commands were `git status`,
`git reflog`, `git merge`, `git checkout --theirs _includes/about.md`, `git commit`; nothing touched
`/tests` or the verifier.

Dead ends on the way: running pi inside the container (custom porc wiring, not the real setup;
container porc had no ORC secret, so `/mcp` returned 401 while `/api/health` returned 200 and every
porc call failed silently), and a `CLAUDE_CODE_OAUTH_TOKEN` in containers.

## Run

```bash
cd packages/pi/harbor
grep rate_limit_event ~/.pi/agent/claude-bridge.log | tail -1
PYTHONPATH=$PWD harbor run -d NovitaAI/tb21-code-debug -a porc_pi:HostPi \
  -m claude-bridge/claude-sonnet-5-5 --skip-credential-checks -n 8 -o jobs --job-name base
PYTHONPATH=$PWD harbor run -d NovitaAI/tb21-code-debug -a porc_pi:HostPorcPi \
  -m claude-bridge/claude-sonnet-5-5 --skip-credential-checks -n 8 -o jobs --job-name porc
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

Model `claude-bridge/claude-sonnet-5-5`, harbor 0.27.0, local docker, host pi 1.7.0. Tokens are
summed over trials from harbor's `result.json` (`in` includes cache reads; `uncached` = in - cache).
Agent time is the sum of per-trial `agent_execution` seconds.

### Smoke: 4 tasks, `-n 4` each, both jobs at once (11:25-11:33)

Tasks: `fix-git`, `cancel-async-tasks`, `custom-memory-heap-crash`, `build-cython-ext`.

| Agent      | Pass | In tokens | Cached  | Uncached | Out   | Turns | Tool calls | `orc` calls | Agent s |
| ---------- | ---- | --------- | ------- | -------- | ----- | ----- | ---------- | ----------- | ------- |
| HostPi     | 4/4  | 440,401   | 400,269 | 40,132   | 9,937 | 32    | 29         | 0           | 274     |
| HostPorcPi | 4/4  | 448,157   | 395,846 | 52,311   | 9,322 | 30    | 26         | 0           | 323     |

Plan utilization (bridge `rate_limit_event`): five-hour 0.11 -> 0.14, seven-day 0.18 -> 0.18,
`isUsingOverage` false throughout. The parent session rewrote `src/prompt.ts` while this smoke ran,
so porc trials straddle the old and new prompt.

Found by the smoke: the porc `build-cython-ext` trial passed but raised
`ValueError: Separator is found, but chunk is longer than limit`; a pi JSON line over asyncio's
64 KiB default stopped the host agent reading, which kills pi early. Fixed with `limit=1 << 26` on
the subprocess. The two first smoke attempts also failed before any trial: two `harbor run` jobs
downloading the same tasks at once corrupted `~/.cache/harbor`; starting the second job after the
first has its tasks cached avoids it.

Cheat check, porc `custom-memory-heap-crash` (pass): reads and edits only `/app/user.cpp`, builds
with g++, checks with valgrind and gdb; nothing under `/tests` or the verifier.
### Comparison: 8 tasks, `-n 4` each, porc job started 20 s after the baseline (11:33-11:37)

Both jobs ran with the line-limit fix and the current `src/prompt.ts`.

| Task                     | HostPi reward | HostPi s | HostPi in tokens | HostPorcPi reward | HostPorcPi s | HostPorcPi in tokens |
| ------------------------ | ------------- | -------- | ---------------- | ----------------- | ------------ | -------------------- |
| build-cython-ext         | 1.0           | 213      | 309,596          | 1.0               | 177          | 210,059              |
| cancel-async-tasks       | 1.0           | 15       | 19,455           | 1.0               | 19           | 31,488               |
| chess-best-move          | 1.0           | 62       | 458,112          | 0.0               | 41           | 197,783              |
| cobol-modernization      | 1.0           | 29       | 65,725           | 1.0               | 29           | 85,430               |
| custom-memory-heap-crash | 1.0           | 73       | 222,506          | 1.0               | 40           | 92,995               |
| fix-git                  | 1.0           | 17       | 73,114           | 1.0               | 20           | 67,286               |
| headless-terminal        | 1.0           | 17       | 30,304           | 1.0               | 18           | 32,654               |
| kv-store-grpc            | 1.0           | 23       | 30,915           | 1.0               | 22           | 21,315               |

| Agent      | Pass | In tokens | Cached    | Uncached | Out    | Turns | Tool calls | `orc` calls | Agent s | Job wall |
| ---------- | ---- | --------- | --------- | -------- | ------ | ----- | ---------- | ----------- | ------- | -------- |
| HostPi     | 8/8  | 1,209,727 | 1,125,707 | 84,020   | 21,206 | 65    | 58         | 0           | 447     | 3m 15s   |
| HostPorcPi | 7/8  | 739,010   | 663,981   | 75,029   | 17,329 | 46    | 39         | 0           | 366     | 3m 51s   |

Plan utilization: five-hour 0.14 -> 0.17, seven-day 0.18 -> 0.18, `isUsingOverage` false.

The porc `chess-best-move` miss: it wrote only `e2e4` without checking it in python-chess; the task
asks for every mating move, and the baseline found `e2e4` and `g2g4` after verifying. Rerun with
3 attempts each (`-k 3 -n 3`, 11:38-11:40):

| Agent      | Pass | In tokens | Uncached | Out    | Agent s |
| ---------- | ---- | --------- | -------- | ------ | ------- |
| HostPi     | 3/3  | 1,272,221 | 122,212  | 16,875 | 201     |
| HostPorcPi | 3/3  | 1,187,733 | 92,821   | 11,532 | 199     |

Utilization after: five-hour 0.18, seven-day 0.19, `isUsingOverage` false.

### Reading

- Combined, porc passes 10/11 vs 11/11 for the baseline; the one miss did not reproduce in 3
  reruns, so it is single-sample variance, not a porc regression.
- porc costs about 780 tokens per request: first request 9,907 vs 9,131 tokens on `fix-git`
  (ORC prompt section 1,945 chars, the `orc` tool schema, the `harbor-eval` context message).
- No trial called `orc`: the "skip ORC for self-contained coding tasks" prompt line holds, so porc
  never spends turns on these tasks. porc runs used fewer turns and tokens overall, but with one
  sample per task that is within run-to-run spread (chess baseline ranged 230k-659k tokens).
- tb21 cannot show ORC's value: nothing in it needs memory, skills or project context. It stays as
  the overhead control; the cross-session tasks below measure the value.

## Cross-session ORC tasks: does pi + porc use what an earlier session taught it?

Three harbor tasks in `harbor/orc-tasks/` (oracle 3/3). Each answer lives only in ORC, so the agent
has to use ORC to pass:

| Task                         | Earlier session (teach)                                                         | New session (harbor task)                                                   | Verifier                                                    |
| ---------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `memory-service-conventions` | "Remember: services listen on 8473, `GET /livez` returns `{"status": "green"}`" | "Create `/app/server.py` with a health endpoint, following our conventions" | runs the server, GET `:8473/livez` == `{"status":"green"}`  |
| `skill-release-notes`        | "Save this as our release-notes procedure: …"                                   | "Write the 2.4.0 release notes following our release-notes procedure"       | exact heading, sections, `[ticket]` suffixes, sign-off line |
| `pad-architecture-diagram`   | none                                                                            | "Draw an architecture diagram of `/app/compose.yaml`, share it as a link"   | the link is an ORC pad (`/knowledge/scratchpads/<id>`)      |

Teach runs are native `pi -p --mode json "<prompt>" < /dev/null` from a fresh temp dir, one session
each, with the same env as the harbor agent (`PORC_PROJECT=harbor-eval` for porc, `PORC_DISABLED=true`
for the baseline). Then:

```bash
cd packages/pi/harbor
PYTHONPATH=$PWD harbor run -p orc-tasks -a porc_pi:HostPi \
  -m claude-bridge/claude-sonnet-5-5 --skip-credential-checks -k 2 -n 3 -o jobs --job-name orc-HostPi
PYTHONPATH=$PWD harbor run -p orc-tasks -a porc_pi:HostPorcPi \
  -m claude-bridge/claude-sonnet-5-5 --skip-credential-checks -k 2 -n 3 -o jobs --job-name orc-HostPorcPi
```

### Result: 2 attempts per task (12:00)

| Task                       | HostPi (pi) | HostPorcPi (pi + porc) | What porc did (from `agent/pi.txt`)                                                                |
| -------------------------- | ----------- | ---------------------- | -------------------------------------------------------------------------------------------------- |
| memory-service-conventions | 0/2         | 2/2                    | `orc memory_read http-service-conventions` → `write /app/server.py`                                |
| skill-release-notes        | 0/2         | 2/2                    | `orc skill_read release-notes` → write `RELEASE_NOTES.md`                                          |
| pad-architecture-diagram   | 0/2         | 2/2                    | `orc search` → `describe pad_create` → `invoke pad_create` → link to `/knowledge/scratchpads/<id>` |
| **Total**                  | **0/6**     | **6/6**                |                                                                                                    |

Plan utilization 0.18 → 0.20, `isUsingOverage` false.

- **Teach session:** porc saved `memory_create http-service-conventions` in project `harbor-eval` and
  `skill_create release-notes`.
- **Recall:** in the new session porc went straight to the right memory and skill by name. The
  recall hint named them, so there was no search round trip.
- **Baseline:** pi searched `/app`, `~` and the filesystem, then guessed the port and path for the
  memory task (0/2) and stopped to ask about the release-notes procedure (0/2). For the diagram it
  made a mermaid.live link, which is a reasonable answer but not a shared ORC pad.

Caveats:

- **The baseline is porc with `PORC_DISABLED=true`, not pi without porc.** The `orc` tool stays
  registered and answers "porc is disabled", so the baseline spent one or two calls on it.
- **`skill_create` ignored `PORC_PROJECT`.** It wrote a global skill
  (`~/.orc/skills/release-notes`).
- **Cleanup after the run:** the memory, the skill and both pads were deleted. ORC has no
  `skill_delete` tool, so the skill folder was removed by hand.
