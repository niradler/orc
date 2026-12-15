# Agent rules

Agent rules let an installation apply consistent guidance or decisions when supported agents perform work. Configure them in the dashboard's **Rules** page. The rules engine is on by default. You choose which policies to activate for each workspace. See [Connect agents](./connect-agents.md) to install an adapter for a native agent.

## Add or change a rule

1. Open **Rules** and choose **Add rule**.
2. Give it a clear name and choose the event, scope and matching conditions.
3. Choose a target, such as blocking a matching tool call or enqueueing a job.
4. Save the rule and inspect its summary and status.
5. Test with a safe matching action in a development project, then review the recorded decision in the rule history.

Rules can be scoped to workspace folders and filtered by event or target. Conditions should be specific enough to avoid affecting unrelated work. A deny decision blocks the matched action; an abstention allows normal handling. Rule coverage varies by agent adapter. If an adapter is unavailable, do not assume the rule was enforced.

## Command processors and jobs

A command processor can transform or validate a matching command before execution. Configure its executable and literal arguments in the rule, then test expected input and rejection behavior. Do not place credentials in command arguments. Deterministic job actions can enqueue a configured job after a matching event; review the job's run history to verify delivery.

## OpenCode session permissions

ORC-managed OpenCode sessions use a session-scoped permission baseline. The native OpenCode plugin enforces ORC rules through OpenCode hooks. Install the plugin and check its status before relying on rule outcomes. Do not infer support for another backend from OpenCode behavior.

## Skill and flow quality

Rules work best alongside clear skills and bounded task flows. Keep instructions short, test them against representative requests, and review whether the resulting agent behavior follows the intended outcome. Use an optional evidence-review flow when proposed knowledge changes need human approval. See [Skills](./skills.md) and [Task flows](./task-flows.md).

## Review decisions

Use the rule's history to inspect matching decisions and outcomes. A rule's presence in the library does not prove every agent or event is covered. Confirm the integration is installed, enabled and reporting decisions for the target workflow. Keep security-sensitive actions blocked when enforcement is unavailable.

See [Configuration](./configuration.md#rules-mcp-github) for the enablement setting and [Human requests](./human-requests.md) for approval requests.
