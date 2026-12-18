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

## Answer a review request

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
