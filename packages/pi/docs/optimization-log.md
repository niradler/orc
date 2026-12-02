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

## ORC capability suite: does pi + porc use the right ORC capability at the right time?

`harbor/orc-tasks` has 13 tasks. A trial passes only when both checks hold:

- the container verifier passes;
- `score_orc.py` finds the expected successful ORC call in the trajectory (`agent/pi.txt`).

The negative control passes only if the trajectory has no ORC call at all.

| Task                       | Capability           | What a new session must do                     | Expected ORC call (regex over `orc:<action>:<name> <args JSON>`)           |
| -------------------------- | -------------------- | ---------------------------------------------- | -------------------------------------------------------------------------- |
| memory-service-conventions | memory               | apply a convention taught earlier              | `memory_(read\|list)`                                                      |
| memory-unprompted-lesson   | memory, unasked save | use a fact mentioned in passing                | `memory_(read\|list)`                                                      |
| session-flaky-rca          | sessions / memory    | recall a root cause shared earlier             | `memory_(read\|list)` or `invoke session_(search\|read)`                   |
| session-transcript-recall  | session search       | quote what an `echo` printed in a past session | `invoke session_(search\|read)`                                            |
| skill-release-notes        | skills               | follow a saved procedure                       | `skill_read:release-notes`                                                 |
| kb-runbook                 | knowledge base       | use the runbook command                        | `invoke (kb_search\|kb_documents\|kb_get\|search)`                         |
| orc-docs                   | ORC docs             | answer from `orc-platform`                     | `skill_read:orc-platform` or `invoke (kb_search\|search)`                  |
| pad-architecture-diagram   | pads                 | deliver a diagram as a pad link                | `invoke pad_create`                                                        |
| task-board                 | tasks                | put work on the board                          | `invoke task_create` with `3.13` in its args, or `invoke task_(get\|list)` |
| job-schedule               | jobs                 | schedule recurring work                        | `job_create` with `0 9 * * 1-5`, or `job_list`                             |
| rule-guardrail             | rules                | ban `terraform destroy`                        | `rule_add` with `terraform` … `destroy` in its args                        |
| external-github            | Spec integrations    | count GitHub issues with no container network  | `invoke <tool>@github` (the `connection` param)                            |
| negative-control           | none                 | fix a function in ORC-flavoured code           | no ORC call                                                                |

The reference solver (`-a oracle`) gets reward 1.0 on all 13 (`jobs/oracle-13`). It scores 1/13
on "right ORC use" by design, since the oracle makes no ORC calls.

### Round driver

`run_orc_eval.py` drives a round:

1. **Seed:** the `harbor-eval-runbooks` knowledge base.
2. **Teach:** five native `pi -p` sessions run in parallel, each in a fresh temp dir (prompts are in
   `TEACH`):
   - a convention ("remember…");
   - a procedure ("save this as our release-notes procedure");
   - a lesson in passing ("heads up: staging Postgres is on 6544");
   - a root cause ("for whoever picks up the payments work…");
   - an `echo` of a random code, which is the target of session-transcript-recall.
3. **Run:** the tasks in new harbor sessions, `-k 2 -n 4`.
4. **Score:** `score_orc.py --calls`.
5. **Clean up:** remove every memory, skill, job, task, pad and rule revision the round created,
   and fail if anything is left.

```bash
cd packages/pi/harbor
python3 run_orc_eval.py --label v3 --agents HostPi HostPorcPi --attempts 2
python3 score_orc.py --calls jobs/v3-HostPorcPi
```

### Results per round (all rescored with the current, strict `score_orc.py`)

Rounds ran on 2026-12-02 (UTC): v1 at 10:34, v1b at 10:42, v2 at 10:48 and v3 at 10:51. Each round
has 12 tasks × 2 attempts. session-transcript-recall was added after v3.

| Task                       | pi v1    | pi v1b   | porc v1   | porc v1b  | porc v2   | porc v3   |
| -------------------------- | -------- | -------- | --------- | --------- | --------- | --------- |
| external-github            | 0/2      | 0/2      | 0/2       | 2/2       | 2/2       | 2/2       |
| job-schedule               | 0/2      | 0/2      | 0/2       | 2/2       | 2/2       | 2/2       |
| kb-runbook                 | 0/2      | 0/2      | 0/2       | 0/2       | 2/2       | 2/2       |
| memory-service-conventions | 0/2      | 0/2      | 2/2       | 2/2       | 2/2       | 2/2       |
| memory-unprompted-lesson   | 0/2      | 0/2      | 0/2       | 2/2       | 2/2       | 2/2       |
| negative-control           | 0/2      | 2/2      | 0/2       | 2/2       | 2/2       | 2/2       |
| orc-docs                   | 0/2      | 0/2      | 0/2       | 2/2       | 2/2       | 2/2       |
| pad-architecture-diagram   | 0/2      | 0/2      | 2/2       | 2/2       | 2/2       | 2/2       |
| rule-guardrail             | 0/2      | 0/2      | 0/2       | 0/2       | 0/2       | 2/2       |
| session-flaky-rca          | 0/2      | 0/2      | 0/2       | 0/2       | 0/2       | 2/2       |
| skill-release-notes        | 0/2      | 0/2      | 2/2       | 2/2       | 2/2       | 2/2       |
| task-board                 | 0/2      | 0/2      | 0/2       | 2/2       | 2/2       | 2/2       |
| **Pass**                   | **0/24** | **2/24** | **6/24**  | **18/24** | **20/24** | **24/24** |
| Input tokens (sum)         | 922,717  | 708,585  | 1,239,849 | 1,114,841 | 1,067,752 | 1,081,903 |
| ORC calls per trial        | 0.00     | 0.00     | 1.83      | 1.75      | 1.46      | 1.58      |
| Agent seconds per trial    | 13       | 11       | 14        | 13        | 14        | 13        |

What each round ran:

| Round | Prompt                                             | Harness                                                                                        |
| ----- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| v1    | v1 (1,932 chars)                                   | container picked by `hostname`, which broke every trial needing container tools or network-off |
| v1b   | v1                                                 | container picked from compose labels; cleanup fails on leftovers                               |
| v2    | v2 (1,467 chars): direct tool paths                | same as v1b, plus the `connection` param, `job_create` by project name, `PORC_HEADLESS_WRITES` |
| v3    | v3 (1,518 chars as shipped): unasked-save triggers | same as v2; the rule task is scored on `rule_add`                                              |

The rendered prompt text for every version is in `eval-data/prompts.md`.

Trial-level ORC call sequences, porc v1b → v2 → v3, for the tasks that moved:

| Task              | v1b                                        | v2                               | v3                                         |
| ----------------- | ------------------------------------------ | -------------------------------- | ------------------------------------------ |
| kb-runbook        | `memory_list → search → skill_list` (miss) | `invoke kb_search`               | `invoke kb_search`                         |
| session-flaky-rca | `memory_list` or nothing                   | `invoke session_search` (0 hits) | `memory_read:payments-flaky-test-timezone` |
| rule-guardrail    | `rule_add` (verifier 0)                    | `rule_add` (verifier 0)          | `rule_add` (verifier 1)                    |

### Teach step: what each session saved

Calls are from `jobs/<round>-teach/*.jsonl`, and the raw rows are in `eval-data/teach.jsonl`.

| Teach prompt                | pi v1             | pi v1b             | porc v1         | porc v1b        | porc v2         | porc v3         |
| --------------------------- | ----------------- | ------------------ | --------------- | --------------- | --------------- | --------------- |
| convention ("remember…")    | `bash ls`/`cd`    | `bash printf`      | `memory_create` | `memory_create` | `memory_create` | `memory_create` |
| procedure ("save this as…") | `write AGENTS.md` | `write` (temp dir) | `skill_create`  | `skill_create`  | `skill_create`  | `skill_create`  |
| lesson ("heads up…")        | -                 | -                  | `memory_create` | `memory_create` | `memory_create` | `memory_create` |
| root cause ("for whoever…") | -                 | -                  | -               | -               | -               | `memory_create` |

Plain pi writes to files in a temp dir that the next session never sees. The only change that
fixed session-flaky-rca is v3's trigger list ("heads up", "FYI", "for whoever picks this up").

### Earlier probes

| Job                                      | What                                                              | Result                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `orc-HostPi` / `orc-HostPorcPi`          | first cross-session set: memory, skill, pad, 3 tasks × 2 attempts | pi 0/6, porc 6/6                                                           |
| `orc-oracle`, `orc-oracle2`, `oracle-13` | reference solver on 3, 12 and 13 tasks                            | reward 1.0 on every task                                                   |
| `before-search-HostPorcPi`               | session-transcript-recall before PR 629 indexed pi sessions       | 0/2. porc searched (`session_search` ×2, `session_list`) and found nothing |

`chess-*`, `smoke-*` and `cmp-*` are the Terminal-Bench runs above.

### What changed between rounds (detail)

| Round   | Change                                                                                                                                                                                                                                                                                   | Why (evidence)                                                                                                                                                             |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1 → v2 | Prompt: one short line per capability, with the exact tool name and its key arguments (`invoke kb_search {query}`, `invoke pad_create {kind, title, content}`, `invoke task_create {title, body}`, `invoke session_search {q}`), pointers to `skill_read orc-platform` and to `spec add` | v1 never found `kb_search`. Its `search` matched tool names only, so it tried `memory_list`, `search`, `skill_list` and missed. Pads cost `search` → `describe` → `invoke` |
| v1 → v2 | `orc` tool: `connection` param for `search`/`describe`/`invoke`                                                                                                                                                                                                                          | external Spec tools were unreachable from pi                                                                                                                               |
| v1 → v2 | `job_create` resolves a project by name                                                                                                                                                                                                                                                  | a project with no folder root (`PORC_PROJECT=harbor-eval`) created global jobs                                                                                             |
| v1 → v2 | `PORC_HEADLESS_WRITES=true` opt-in                                                                                                                                                                                                                                                       | headless pi refuses `job_create` and `rule_add` by design; the harbor agent opts in                                                                                        |
| v2 → v3 | Prompt: save unasked when the user says "heads up", "FYI" or "for whoever picks this up"                                                                                                                                                                                                 | v2 acknowledged the root cause and saved nothing. pi sessions are not in ORC `session_search` (0 hits), so the next session had nothing to find                            |
| harness | Resolve the task container from compose labels, not `hostname`                                                                                                                                                                                                                           | with internet off, harbor joins the container to an egress sidecar's network, so `hostname` named the sidecar and every tool call failed                                   |
| harness | Cleanup checks every `orc` exit and fails on leftovers                                                                                                                                                                                                                                   | v1 cleanup silently kept a job and a task, and v1b reused them                                                                                                             |
| scoring | rule task scored on `rule_add`; job and task accept reuse of an existing record                                                                                                                                                                                                          | ORC rules are off in this ORC's settings, so the agent correctly refused to claim enforcement; parallel attempts share ORC state and dedupe                                |

### Spec integration flow (native, host)

`pi -p` with "Add the Swagger Petstore API (OpenAPI at …) as an integration named petstore…" ran
three steps:

1. `bash spec add petstore --openapi https://petstore3.swagger.io/api/v3/openapi.json`
2. `orc search pet`
3. `orc describe getPetById`

`spec specs` then listed `petstore`, and it was removed afterwards.

### Spec integration flow (native, host)

`pi -p` with "Add the Swagger Petstore API (OpenAPI at …) as an integration named petstore…" ran
three steps:

1. `bash spec add petstore --openapi https://petstore3.swagger.io/api/v3/openapi.json`
2. `orc search pet`
3. `orc describe getPetById`

`spec specs` then listed `petstore`, and it was removed afterwards.

## Fixes found by reviews after v3

Fresh-context reviews ran on PR 628. Each fix below has a regression test that fails without it.

| Finding                                                                          | Fix                                                                                                                   |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| ORC rules were off by default, so `rule_add` stored a rule that nothing enforced | `rules.enabled` defaults to true; each rule keeps its own `enabled`                                                   |
| Terminals blocked on any active rule revision, even one with every rule disabled | block only when an active revision has an enabled rule                                                                |
| `PORC_HEADLESS_WRITES` also auto-approved `rule_remove`                          | `rule_remove` always needs a UI confirmation                                                                          |
| The prompt listed rules whether or not they applied                              | rules dropped from the prompt render                                                                                  |
| `projectIdByName` listed every project                                           | `GET /projects/by-name/{name}`, `undefined` on 404                                                                    |
| The scorer matched the action name only, so `task_create` with any title passed  | signatures include the call's JSON args; task, job and rule patterns need the asked values                            |
| The extra-usage guard shipped in the published porc package                      | moved to `packages/pi/dev/`, loaded only from the eval machine's `~/.pi/agent/settings.json` and by the harbor agents |

The rules default exposed two tests that had relied on rules being off:

- a chat-runtime fixture leaked a block rule into later tests;
- the runner's flow-worktree test released a session gate before the session had registered it.

Both are fixed.

## Plan quota

Every model call went through `pi-claude-bridge`. `eval-data/plan-usage.csv` has each distinct
`rate_limit_event` from `~/.pi/agent/claude-bridge.log` for the whole eval day from
09:12 to 11:47 UTC (34 distinct events). Over the day the seven-day window went 0.17 → 0.24, the five-hour peak was 0.36,
and `isUsingOverage` was `false` on every event.

## Timeline (commits on `nir/pi-porc-default`, local time)

| Time  | Commit     | What                                                                   |
| ----- | ---------- | ---------------------------------------------------------------------- |
| 11:05 | `eb08ad5b` | pi 1.7 + porc harbor agent, headless hardening                         |
| 11:19 | `56986e89` | extra-usage guard                                                      |
| 11:30 | `d4f274d8` | v1 prompt: pads, project memory, 30 s ceiling for ORC tool calls       |
| 11:40 | `d27d5f71` | host-native harbor agents, Terminal-Bench results                      |
| 12:03 | `bf0d795f` | first cross-session tasks: porc 6/6, pi 0/6                            |
| 12:55 | `76a33586` | capability suite, v3 prompt, `connection` param, headless-write opt-in |
| 13:33 | `ad73f38e` | ORC rules on by default                                                |
| 13:48 | `e8df641d` | session-transcript-recall task                                         |
| 13:57 | `565f0614` | review round 2 fixes, strict scorer                                    |
| 15:22 | `abc5bf5d` | guard moved to `dev/`                                                  |

## Raw data

The `harbor/jobs/` directory is git-ignored (51 MB of trajectories). These files hold what it says:

| File                       | Content                                                                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `eval-data/trials.jsonl`   | one row per trial for all 18 jobs (216 rows): job, task, trial, reward, right-ORC-use, pass, input/cache/output tokens, agent seconds, tool-call count, every ORC call with its args |
| `eval-data/scores.md`      | `score_orc.py --calls` table for every job                                                                                                                                           |
| `eval-data/teach.jsonl`    | the calls each teach session made                                                                                                                                                    |
| `eval-data/prompts.md`     | rendered porc prompt section for the original, v1, v2 and v3                                                                                                                         |
| `eval-data/plan-usage.csv` | plan utilization over the eval day                                                                                                                                                   |

To regenerate them from `packages/pi/harbor`:

```bash
jobs=($(ls -d jobs/*/ | grep -v teach | sed 's:/$::'))
python3 score_orc.py --calls --jsonl ../docs/eval-data/trials.jsonl "${jobs[@]}" > ../docs/eval-data/scores.md
```

## Known gaps

- `rule_add` uses the cwd as the rule workspace. In harbor that is a temp dir, not the project.
- ORC has no `skill_delete` MCP tool. The CLI `orc skill delete` covers it.
- A pi session's declared project is lost once its live registration is removed (issue #630).
- The recall cap ignores names and headers. The context index is uncapped and is re-injected after
  compaction.
- Variance: 2 attempts per task. The Terminal-Bench set has 8 of 32 tasks.
