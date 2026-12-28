# Concepts

ORC connects projects, tasks, sessions and reusable knowledge so people can follow agent work and continue it later.

## Projects and tasks

A project groups work for a repository or other folder. It can contain tasks, memories, knowledge, scratchpads, jobs and skills. Select a project in the dashboard or specify it when creating work.

A task records the outcome you want. Use its status to see who is working on it, what is blocked and what needs review.

See [Task flows](./task-flows.md) to run multi-step work.

## Agents and sessions

An agent does the work. A session keeps the conversation, working folder and transcript together. ORC can also discover sessions started in other tools. Some allow you to resume from Chat.

If a session is interrupted, its final response may be incomplete. Inspect files and command state before resuming or retrying. See [Live agent sessions](./live-sessions.md).

## Memory and knowledge

A memory is a short, durable project fact, such as a convention or environment detail. A knowledge base contains longer reference documents that agents can search and cite. Keep credentials out of both. Use [memories](./desktop-and-web.md) for concise facts and knowledge bases for reference material.

## Scratchpads

A scratchpad is a shared, revisioned working document, diagram or standalone HTML page. People and agents can update it while preserving earlier revisions. Use one for evolving plans or designs rather than a final reference document.

## Jobs and webhooks

A job defines an action and when it runs: manually, on a schedule, after file changes, from a webhook or once. A webhook is a signed event source that can trigger configured jobs. Review a manual run before depending on automatic execution.

In **Jobs**, the **System** label identifies routines managed by ORC, including automatic task pickup, agent routines and active knowledge base digests. Choose **Disable** to pause one and **Enable** to resume it. To remove a knowledge base digest, use its knowledge base settings.

### Scheduled digests

In a knowledge base’s **Digest settings**, set **Minimum items** (1–30) and **Max age (min)** (1–10,080). At each scheduled check, ORC counts pending session summaries and memory changes together. It runs when either the count reaches the minimum or the oldest item reaches the age limit. An eligible open comment qualifies on its own. Empty checks never start an agent.

For example, choose 3 items and 1,440 minutes to collect small batches. A single summary can then trigger a run at the first scheduled check after it turns a day old. The age limit does not add extra checks. **Run now** bypasses batching. The default minimum of 1 keeps existing schedules working as before.

Use `min_items` and `max_age_minutes` with `kb_digest` action `set` or `PUT /api/kb/bases/{id}/digest`. Omitted settings keep their saved values.

## Channels and human requests

Channels connect ORC with supported services such as Slack or Telegram. Inbound rules route messages to agents; notification settings control selected outbound events. A human request pauses an agent for an answer or approval. See [Notifications](./notifications.md) and [Agent questions and approvals](./human-requests.md).

## Skills, profiles and rules

A skill provides instructions and supporting resources an agent can load. An agent profile describes a specialist configuration. Rules apply configured guidance or decisions to supported agent events. Manage them from the dashboard Library and consult [Skills](./skills.md) and [Agent rules](./agent-rules.md).
