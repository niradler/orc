# Concepts

ORC connects projects, tasks, sessions and reusable knowledge so people can follow agent work and continue it later.

## Projects and tasks

A project groups work for a repository or other folder. It can contain tasks, memories, knowledge, scratchpads, jobs and skills. Select a project in the dashboard or specify it when creating work.

A task is a tracked unit of work with a title, instructions, priority and status. Tasks can depend on one another and may run a flow. Common statuses are `todo`, `queued`, `doing`, `review` and `done`; blocked or paused work remains visible for follow-up. Required review keeps submitted work waiting for your decision.

See [Task flows](./task-flows.md) to run multi-step work.

## Agents and sessions

An agent backend identifies the coding agent that handles work. Availability depends on installation configuration. A session is one conversation with an agent. Managed sessions were started through ORC; live sessions were started in a supported native agent and discovered by ORC. Sessions can link to a project, task, folder and transcript. Some can resume in chat; others are read-only.

If a session is interrupted, its final response may be incomplete. Inspect files and command state before resuming or retrying. See [Live agent sessions](./live-sessions.md).

## Memory and knowledge

A memory is a short, durable project fact, such as a convention or environment detail. A knowledge base contains longer reference documents that agents can search and cite. Keep credentials out of both. Use [memories](./desktop-and-web.md) for concise facts and knowledge bases for reference material.

## Scratchpads

A scratchpad is a shared, revisioned working document, diagram or standalone HTML page. People and agents can update it while preserving earlier revisions. Use one for evolving plans or designs rather than a final reference document.

## Jobs and webhooks

A job defines an action and when it runs: manually, on a schedule, after file changes, from a webhook or once. A webhook is a signed event source that can trigger configured jobs. Review a manual run before depending on automatic execution.

## Channels and human requests

Channels connect ORC with supported services such as Slack or Telegram. Inbound rules route messages to agents; notification settings control selected outbound events. A human request pauses an agent for an answer or approval. See [Notifications](./notifications.md) and [Agent questions and approvals](./human-requests.md).

## Skills, profiles and rules

A skill provides instructions and supporting resources an agent can load. An agent profile describes a specialist configuration. Rules apply configured guidance or decisions to supported agent events. Manage them from the dashboard Library and consult [Skills](./skills.md) and [Agent rules](./agent-rules.md).
