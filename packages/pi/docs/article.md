# Making pi + ORC the default agent: notes for the write-up

Source material for the article. Numbers live in `optimization-log.md`; this file is the story,
the findings and what to try next.

## The pitch

pi is a small, extensible coding agent. porc (`packages/pi`) makes ORC its engine: memories,
skills, pads, tasks and rules shared with every other agent on the machine, reached through one
`orc` tool. The goal was to make that pair the default setup, running on a Claude subscription
with Sonnet 5.5, and prove it on harbor.

## Final setup (native, what a user gets)

```bash
npm i -g @earendil-works/pi-coding-agent@1.7.0
pi install ./packages/pi
pi install npm:pi-claude-bridge@0.13.2
claude auth login
```

`~/.pi/agent/settings.json`:

```json
{ "defaultProvider": "claude-bridge", "defaultModel": "claude-sonnet-5-5" }
```

`~/.pi/agent/trust.json` trusts the repo, so headless runs load its `.agents/skills`.

## Findings

1. **A subscription login is not a subscription quota.** pi's own Anthropic login works, but pi
   1.7's code warns that third-party harness traffic "draws from extra usage and is billed per
   token". Anthropic's help article (updated Oct 30 2026) says the Claude Agent SDK signed in with
   a plan draws from plan limits. `pi-claude-bridge` runs Claude Code through the Agent SDK, so pi
   lands on the plan. Proof per call: the bridge's `rate_limit_event` shows
   `rateLimitType: five_hour, isUsingOverage: false`.
2. **Extra usage needs a pi-side stop.** The bridge only warns. porc ships
   `extensions/extra-usage-guard.ts`: when a plan window is rejected or at 98%, it aborts the run and
   refuses new prompts until the window resets. The account keeps extra usage for other clients.
3. **Headless pi silently drops project skills.** In `-p` mode, pi skips `.agents/skills` unless a
   project-trust decision is saved. Every benchmark run would have lacked the repo's skills.
4. **A 5 s budget is wrong for tool calls.** porc used one timeout for health checks and tool calls.
   ORC's `tool_search` takes 4.6–6.4 s, so search failed and the model fell back to guessing. Tool
   calls now get 30 s.
5. **Headless hardening.** A fresh-context review found porc auto-approved rule and job writes with
   no UI, ran the fail-closed rule hook even with `PORC_DISABLED=true`, and never reconnected a dead
   MCP client. All three are fixed with regression tests that fail without the fix.
6. **Benchmark the setup people use.** The first harbor agent ran pi inside the task container with
   a bundled porc and overridden env. That measures a configuration nobody runs. The final agent runs
   the user's real pi on the host; only its tools are routed into the container with `docker exec`
   (`harbor/docker-tools.ts`, adapted from pi's SSH example).
7. **Prompt.** The porc section now names pads, scopes memory to the folder's project, and tells the
   model to skip ORC for self-contained coding tasks, so benchmark tasks don't pay for lookups they
   don't need.

## Validated behavior (native pi, real ORC)

| Feature                     | Evidence                                                              |
| --------------------------- | --------------------------------------------------------------------- |
| Memory saved to the project | `memory_create` → `"project": "orc"`, read back with `memory_read`    |
| Pad with link               | `pad_create` → `http://127.0.0.1:7700/knowledge/scratchpads/<id>`     |
| Tool discovery              | `search` → `describe` → `invoke pad_list` → `pad_get` with links      |
| Skills                      | repo + harbor + global skills listed; `create-task` read and followed |

## Results

See `optimization-log.md` → Results: Terminal-Bench 2.1 code/debug subset, pi vs pi + porc, same
model and quota route.

## Next steps

1. **Full run.** The 32-task set for both agents, sized to the 5 h window, plus 3 attempts per task
   for variance.
2. **ORC-dependent tasks.** Coding benchmarks reward ignoring ORC. Build tasks with the
   `create-task` and `rewardkit` skills where the fix needs a saved memory, an ORC skill or a pad.
   That is where porc should win.
3. **Harness adapter.** Train a LoRA so an open model drives pi + porc well, following
   `harness-hub/Qwen3.8-27B-pi-adapted` (see `harness-adapters.md`): PorcPi trajectories in ATIF from
   harbor, GRPO with a verifier reward plus an efficiency bonus.
4. **Leftover porc issues.** The recall cap ignores names and headers; the context index is uncapped
   and re-injected after compaction.
