# Run a task through review

Use a task flow when you want ORC to coordinate several steps. For a single question, [start a chat](./quick-start.md).

## Choose a development flow

In **Tasks**, create a task in the project that owns the checkout. Give it a testable outcome, then choose a flow.

> Round the cart total to cents after discounts. Add a regression test for fractional prices. Include the test result and leave the patch ready for review.

| Choose | When you want |
| --- | --- |
| `orc-default` | An agent to implement and verify a change, with independent review unless disabled |
| `orc-human-review` | Agent review followed by mandatory human sign-off |
| `orc-review-only` | A review of work that already exists |

In both development flows, a change request goes through the **rework** gate. It returns to the builder while review rounds remain and pauses for human intervention when the budget runs out.

Queue the task when the project and agent are ready. Open the task to follow its graph. If work stays queued, check that the task loop is enabled and the selected agent is available on the execution host.

If a task in `doing` or `queued` has not been updated for longer than the configured worker lifetime limit (`agent_loop.session_max_lifetime_minutes`, 120 minutes by default) and has no active flow, factory run, or worker session, ORC returns it to `todo` and adds a system comment.

## Inspect a run

Open a run and select **Full screen** in the graph toolbar to see every branch. Dashed arrows show return routes. Select a step and use **Zoom in** to center it. **Fit to view** restores the overview. Choose **Steps** for full names and outgoing routes.

On a saved flow run, choose **Log** to see visits in order. Select a visit to inspect its status, outcome and recorded summary. On a task, use the ledger below the graph or **Log** in full screen. **Open session** appears when ORC recorded a session for that visit. Select an earlier visit to inspect its own session.

Expand the loop below the graph to see each pass or item. Select a row to inspect that visit’s outcome, linked session or child run when available. A retry adds a row for the same item. The progress count uses each item once. While loops show completed passes without a fixed total. Runs recorded before ORC stored loop positions still have their original ledger.

## Answer a review request

In the task's **Flow** ledger, select a visit to see its node details. After rework, compare the outcomes and summaries, then choose the **Open session** arrow at the top right of the visit or retry you want. The transcript opens read-only and leaves the human decision pending.

Read the current step and inspect the patch and test result. Select an outcome, add a comment and submit. The outcome controls which step runs next. For example, the flow below sends a failed check back to **patch**. A passing check waits at **release** until you approve or hold it.

![Checkout flow from triage through verification, with a revision loop and release gate](/screens/flow.png)

## Saved flows in Assistant

For reusable work, open **Library → Flows → Templates** in a project with a workspace. Pick **Wiki Curator** to draft a cited amendment or **Project Report** to summarize updates and blockers. Name the copy, preview the steps and simulate the outcomes. Saving creates a revision. It doesn’t start a run.

Open the saved copy, supply evidence and run it. Simulation checks routing and estimates loop executions without running workers. Read the result and verify its sources before publishing. You can also ask [Assistant](./assistant.md) to adapt a copy.

> Clone Wiki Curator for shop. Require a link to the regression test before recommending any change to the checkout guide. Show me the revision before scheduling anything.

For automation, see [MCP flow tools](./mcp.md#saved-flow-tools) and the [REST endpoints](./api.md#saved-flows).

### Repeat steps in a flow

In **Assistant**, ask for a flow that checks a condition before each pass. Preview the routes and simulate two passes. For example, ask “Repeat a human review twice, then finish.” The review step should appear twice in the simulated path.

Use this definition with [flow_preview](./mcp.md#saved-flow-tools). Simulate it with `{"outcomes":{"review":["continue","continue"]}}`.

```json
{
  "name": "two-reviews",
  "entry": "next",
  "nodes": {
    "next": { "kind": "gate", "loop": { "count": 2 } },
    "review": { "kind": "human", "prompt": "Review this pass.", "outcomes": ["continue"] },
    "finish": { "kind": "terminal" }
  },
  "edges": [
    { "from": "next", "to": "review", "when": { "outcome": "body" } },
    { "from": "next", "to": "finish", "when": { "outcome": "done" } },
    { "from": "review", "to": "next", "when": { "outcome": "continue" } }
  ]
}
```

In the draft, select a loop gate to read its settings. Choose **Simulate**, enter a JSON object under **Sample inputs** and choose **Apply and restart**. For a collection named `rows`, try `{"rows":["Setup","Usage"]}` and then `{"rows":[]}`. If a Job normally creates the collection, supply its output variable here. Choose each worker outcome to follow the route.

The simulation shows executions used so far against the run limit. For a fixed number of passes with one step returning directly to the gate, it estimates the loop cost and any extra retries. A warning appears if the loop could exceed the remaining run budget. Include later steps when setting that budget. For a while condition or a multi-step body, follow the trace to see the actual number of simulated executions.

Choose one `loop` setting. Keep the two gate edges and return the last step of the body to the gate. Route a body step directly to another destination to exit early.

| Setting | When the body runs |
| --- | --- |
| `{"count":3}` or `{"count":{"var":"rounds"}}` | Up to the given number of passes, starting at index zero. |
| `{"while":{"var":"more","eq":true}}` | While the condition matches. Set `more` in the run input and update it from a body step. The condition uses the same rules as an edge, including the incoming outcome. |
| `{"for_each":"rows"}` | Once per item in order. Supply an array in `rows` or use a variable such as `list_output` containing a JSON array from a script Job. |

The gate named `next` sets `next_index` and, for a collection, `next_item`. A script Job can receive both on stdin with `"inputs":{"index":{"var":"next_index"},"item":{"var":"next_item"}}`. Keep these names reserved. The gate clears them on `done`. A zero count or empty array skips the body. A missing or malformed count or collection halts the run. Check the source variable and ensure JSON output is complete and free of log lines.

By default, passes run sequentially and share variables. A collection takes a snapshot when the loop starts. Workers cannot replace the source array or the loop bindings. Returning directly to an enclosing gate discards the inner cursor. A completed inner loop starts at zero on the next outer pass. Visit and execution limits still apply across all passes.

### Process a collection in parallel

In a saved flow, give the gate a window size and a name for the collected results. For example, use the following gate named `next` after a Job named `plan` that prints a JSON array.

```json
{
  "kind": "gate",
  "loop": {
    "for_each": "plan_output",
    "max_parallel": 3,
    "max_retries": 1,
    "collect": "reports"
  }
}
```

Connect `body` to one dedicated agent, script Job or subflow. Route all its outcomes directly back to the gate. For multiple steps per item, use a subflow. Connect `done` to a verification Job with `"inputs":{"plan":{"var":"plan_output"},"reports":{"var":"reports"}}`. Compare each report with its original item by index before using the results.

Adding any of `max_parallel`, `max_retries`, `retry_on` or `collect` selects this mode. Each worker gets the starting variables except the source and result, plus `next_item`, `next_index` and zero-based `next_retry`. Agent sessions start fresh. Files and external resources can still be shared. Use independent paths for writes.

- Set `max_parallel` from 1 to 32 (default 1). The flow's parallel limit and available workers can reduce concurrency.
- Set `max_retries` from 0 to 20 (default 0). A reported `failed` or `timeout` retries only that index. Add outcomes such as `"retry_on":["revise"]` to retry them too. Exhaustion halts the run. Only retry work that is safe to repeat. Infrastructure failures can still stop the run. Inspect uncertain effects before continuing.
- After every item succeeds, `reports` contains one record per input, in order, such as `{"index":0,"attempts":2,"outcome":"reviewed","vars":{"accepted":true}}`. The default result name is `next_results`. An empty plan produces `[]`. Partial results stay private until completion.
- Budget one gate visit and one worker execution per item, one final gate check and one execution per retry. Include other steps in `limits.max_node_executions` (default 24, maximum 500). Set `max_visits` high enough for repeated passes.

### Require structured agent output

Ask Assistant to require a typed report before a worker can advance. For example, use this agent node to collect a list for a later `{"for_each":"rows"}` loop.

```json
{
  "kind": "agent",
  "prompt": "List the documents to review.",
  "outcomes": ["ready"],
  "output_schema": {
    "type": "object",
    "properties": { "rows": { "type": "array", "items": { "type": "string" } } },
    "required": ["rows"],
    "additionalProperties": false
  }
}
```

The worker reports `"vars":{"rows":["policy.md","settings.md"]}` with its outcome. ORC checks only this report’s `vars` before saving it. An invalid `flow_report` returns an error and the worker can correct the report on the same visit. A status change cannot replace a required report. Simulation checks routes using supplied outcomes and does not validate live reports.

Use the supported JSON Schema subset. Start with an object and declare its `properties`. List mandatory fields in `required`. Extra keys are allowed unless `additionalProperties` is false. Fields can be nested objects, arrays with `items`, strings with an optional `enum`, numbers, integers, booleans or null. Unsupported keywords are rejected. Use a script Job for rules that depend on the data, such as checking that the result includes every expected document. Route on `passed` or `failed`.

## GitHub issues as tasks

Save the GitHub remote in **Projects → Configuration** and enable **Sync repository issues as tasks**. Use **Sync now** on the project’s Tasks page to import open issues. Check the linked issue before queueing work.

## Goals

Ask Assistant to repeat a bounded task until an external check passes. Specify the check, the maximum effort and what to do when the budget runs out. For example, ask it to stop after two attempts and report the remaining test failures.

### Standing goals

In a private Assistant chat, ask “In warehouse, follow up on delivery until I confirm the shipment arrived. Ask me to check the receipt tomorrow at 10 AM Jerusalem time. Suggest only.” Open the tracking task in **Tasks** to see the outcome and next step. Ask Assistant for the latest evidence, next review and number of reminders.

In **Settings → Assistant**, choose a **Heartbeat interval**, check **Enabled** and save when you want reviews to start. Use **Open job** for custom timing and run history. New heartbeats start disabled and default to the top of each hour. Existing schedules stay unchanged. Each agent can have one heartbeat across its projects. Added agents can opt in with the `heartbeat` routine. Disable the job to stop checks and keep the records. A disabled heartbeat stays quiet even on manual runs.

- **Follow up** tracks a pending answer. Ask Assistant to complete it when you have confirmation.
- **Achieve** can follow a task in the same project. For example, “Track task ABC123. When it reaches done, complete the tracking goal automatically.” The source task keeps its own flow.
- **Maintain** stays open. With a watched task, it suppresses reminders while that task is done and checks again when its status or progress changes.

**Observe** records evidence silently. **Suggest** sends a card in the owning conversation when a review is due. **Execute** requires a watched task and can only complete the tracking goal when that task reaches done. It cannot contact a vendor, run commands or approve work. The written criteria guide human review. ORC does not infer success from text.

Ask Assistant to pause, resume, complete or abandon a goal. Resuming keeps the original review time. An overdue reminder becomes eligible on the next heartbeat. Declining a topic pauses it until you explicitly ask to reopen it. Keep the tracking task separate from queued work. A heartbeat only reviews its idle tracking tasks.

Reviews use task status, progress and time without starting a model. Default hours are 09:00–18:00 UTC, with up to three cards per agent per local day, a 24-hour cooldown per goal and five cards over the life of a goal. An eligible reminder outside those limits waits for the next allowed review. The lifetime limit stops further cards. See the [goal and heartbeat fields](./mcp.md#goals).
