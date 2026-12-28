# Agent rules

Agent rules let an installation apply consistent guidance or decisions when supported agents perform work. Configure them in the dashboard's **Rules** page. The rules engine is on by default. You choose which policies to activate for each workspace. See [Connect agents](./connect-agents.md) to install an adapter for a native agent.

## Add or change a rule

1. Open **Rules** and choose **Add rule**.
2. Give it a clear name and choose the event, scope and matching conditions.
3. Choose a target, such as blocking a matching tool call or enqueueing a job.
4. Save the rule and inspect its summary and status.
5. Test with a safe matching action in a development project, then review the recorded decision in the rule history.

Scope the rule to a workspace and test both a matching and a nonmatching action. Verify the adapter is reporting decisions before relying on enforcement.

## Command processors and jobs

Configure the processor executable and literal arguments. Test both accepted and rejected input. Keep credentials out of arguments. For a job action, confirm delivery in the job history.

## OpenCode session permissions

ORC-managed OpenCode sessions use a session-scoped permission baseline. The native OpenCode plugin enforces ORC rules through OpenCode hooks. Install the plugin and check its status before relying on rule outcomes. Do not infer support for another backend from OpenCode behavior.

## Skill and flow quality

Rules work best alongside clear skills and bounded task flows. Keep instructions short, test them against representative requests, and review whether the resulting agent behavior follows the intended outcome. Use an optional evidence-review flow when proposed knowledge changes need human approval. See [Skills](./skills.md) and [Task flows](./task-flows.md).

## Claude tool output

Use pre-tool rules for checks that must prevent a call. If evaluation is unavailable, ORC denies the call. After a tool or batch has run, evaluation errors appear in session status and the turn continues. Explicit rule decisions still apply.

Large responses may be shortened or replaced with a size summary before evaluation. ORC reports this in session status and marks the hook payload with `output_truncated`. Output checks can miss omitted content.

## Review decisions

Use the rule's history to inspect matching decisions and outcomes. A rule's presence in the library does not prove every agent or event is covered. Confirm the integration is installed, enabled and reporting decisions for the target workflow. Keep security-sensitive actions blocked when enforcement is unavailable.

See [Configuration](./configuration.md#rules-mcp-github) for the enablement setting and [Human requests](./human-requests.md) for approval requests.
