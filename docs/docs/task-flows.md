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

Queue the task when the project and agent are ready. Open the task to follow its graph. If work stays queued, check that the task loop is enabled and the selected agent is available on the execution host.

If a task in `doing` or `queued` has not been updated for longer than the configured worker lifetime limit (`agent_loop.session_max_lifetime_minutes`, 120 minutes by default) and has no active flow, factory run, or worker session, ORC returns it to `todo` and adds a system comment.

## Inspect a run

Open a run and select **Full screen** in the graph toolbar to see every branch. Dashed arrows show return routes. Select a step and use **Zoom in** to center it. **Fit to view** restores the overview. Choose **Steps** for full names and outgoing routes.

On a saved flow run, choose **Log** to see visits in order. Select a visit to inspect its status, outcome and recorded summary. On a task, use the ledger below the graph or **Log** in full screen. **Open session** appears when ORC recorded a session for that visit. Select an earlier visit to inspect its own session.

## Answer a review request

In the task's **Flow** ledger, select a visit to see its node details. After rework, compare the outcomes and summaries, then choose the **Open session** arrow at the top right of the visit or retry you want. The transcript opens read-only and leaves the human decision pending.

Read the current step and inspect the patch and test result. Select an outcome, add a comment and submit. The outcome controls which step runs next. For example, the flow below sends a failed check back to **patch**. A passing check waits at **release** until you approve or hold it.

![Checkout flow from triage through verification, with a revision loop and release gate](/screens/flow.png)

## Saved flows in Assistant

For reusable work, open **Library → Flows → Templates** in a project with a workspace. Pick **Wiki Curator** to draft a cited amendment or **Project Report** to summarize updates and blockers. Name the copy, preview the steps and simulate the outcomes. Saving creates a revision. It doesn’t start a run.

Open the saved copy, supply evidence and run it. Simulation checks routing only. Read the result and verify its sources before publishing. You can also ask [Assistant](./assistant.md) to adapt a copy.

> Clone Wiki Curator for shop. Require a link to the regression test before recommending any change to the checkout guide. Show me the revision before scheduling anything.

For automation, see [MCP flow tools](./mcp.md#saved-flow-tools) and the [REST endpoints](./api.md#saved-flows).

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
