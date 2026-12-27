---
name: orc-sdlc
description: "Assess and execute engineering work on ORC-backed projects: choose proportional planning, implementation, debugging, validation and review. Preserve an assigned flow's role and outcomes. Excludes product setup and administration."
---


Act on verified discoveries during work within the authorized project. Check memory_list and memory_read, then memory_update a changed short fact with a reason or memory_create a new one. Check open kb_comment entries. Add separate cited comments for a wrong document (kb_id and document_id) and a confirmed missing answer (kb_id only). Give the original source ID, revision and relevant passage. Never infer an answer or count a recap as new evidence. Propose a concrete skill amendment with an example. Keep private notes private.

## Software factories and verification

When designing a repeatable delivery process, read the orc-platform saved flows
reference. Start with an observable acceptance check and record a baseline in
the isolated checkout. Keep the test independent of the implementer. Route a
failed check back to the same builder with the output and a visit limit. Have
a separate reviewer examine the exact candidate, test results and diff.

Record a revision or content digest. Verify it again after human approval,
immediately before handoff. A changed candidate needs another review. Use a
stable publication key and inspect existing receipts after interruption.
Distinguish a draft PR, a merge and a deployment. Only perform the actions
authorized for this project. Verify the delivered revision again with the same
contract or a correlated post-deploy measurement. Report evidence and missing
data explicitly. Keep issue closure separate from flow completion.

# Choose the process that completes the task

Read repository instructions and the current handoff. Check the installed `spec`
CLI bridge and its registered specs before declaring ORC unavailable. Use a registered
ORC spec, or `--mcp-http <selected ORC URL>/mcp` / an existing secure stdio launcher;
per-agent MCP configuration is not required. An already connected MCP tool is also
supported. Select the readable project name and call `context` first, then fetch
the effective `orc-sdlc` with `skill_read` through that interface. Discover tools
with `tool_search`/`tool_describe`; use `tool_invoke` for a single call and
`tool_execute` to parallelize independent reads or filter large results before they
reach context, passing `connection` for external Spec tools. Read relevant
knowledge, not every document. Inspect the actual code/artifact before asking
questions that it can answer. Report a connection gap only after checking the
available bridge and direct connection; preserve scope and never use stale guidance.
User scope, authorization and project requirements govern the process.

Start with the core problem: who needs what outcome, how the current path works,
and what evidence would prove it improved. Trace the affected flow and reuse what
already fits before choosing new code. For nontrivial or uncertain work, choose a
task kind and effort level using [Planning](references/planning.md). Clear bounded
edits can use the direct route below; size alone does not choose the process.
Use the least machinery that completes the outcome safely. Reassess the route when
new evidence changes scope, risk or dependencies.

Write each plan, investigation, review or handoff once. Elsewhere give the
result, blocker or next decision and link the source. Transfer text through
tools instead of generating it again.

For a review intended for GitHub readers, put one short draft (aim for 100
words) between `<!-- orc-review:start -->` and `<!-- orc-review:end -->` in
the authorized working pad or, without one, directly in the report summary.
Keep internal IDs and knowledge notes outside the block. Follow
[Sharing a review](references/review-and-delivery.md).
Drafting never authorizes posting.

For a plan needing human review, follow [Planning](references/planning.md) and
share one scratchpad across the tasks it covers. On each task visit, list its
attachments with `task_link` (action `list`) and read its plan with `pad_get`.
Use only plans linked or explicitly assigned to this task. If the approved
text is missing, report the gap. Never substitute another task's plan, even
for the same file. An attachment alone grants no approval or authority.
In a review, cite the plan ID and version you checked or explain its absence.
Keep routine reports to four lines unless a specific format is required.
For task flows put proof in the `flow_report` summary. The separate `evidence`
field is for saved flows only.

## Complete the development cycle

Context/recall -> extract requirements -> classify -> plan if needed -> implement
-> test and validate completeness -> review/rework -> authorized Git delivery.
These are checkpoints, not mandatory separate tasks or agents. Advance when the
current checkpoint has enough evidence; do not substitute a plan, green tests or
a review summary for the requested completed outcome.
For investigation-only work, the completed artifact is the cited answer. Git
delivery applies to changed artifacts within existing authorization; publishing
requires its own authorization.

- Requirements: outcome, observable examples/criteria, constraints, exclusions,
  dependencies and consequential open decisions are understood. Use grill-me-style
  questioning only for unresolved choices: one question, recommendation, then wait.
- Classify by uncertainty, connected boundaries, impact and reversibility. Direct
  execution is for clear, low-risk work. Small auth/data/API changes can be high risk.
- Plan when choices, dependencies, migration or failure consequences need a shared
  approach; map steps and validation to criteria before dependent implementation.
- Implement the complete change using the project's patterns and security boundaries.
- Verify each original criterion against actual behavior and evidence, then review
  the final artifact. Rework returns to implementation and affected revalidation.
- Deliver the reviewed result through Git within authorization; identify the actual
  commit/PR and any unimplemented or unverified work. Never label that work complete.

## Assess and route

| Situation | Approach and reference |
| --- | --- |
| Clear, bounded, low-risk change | Execute directly, validate affected behavior; [Development](references/development.md) |
| Outcome unclear or consequential design choices | Explore first, then ask one focused question with a recommendation; [Planning](references/planning.md) |
| Reported failure | Reproduce and state root cause before fixing; debugging section in [Development](references/development.md) |
| Broad/cross-boundary work | Record a concise plan and useful milestones; [Planning](references/planning.md), then development |
| High-impact auth, storage, compatibility or rollout change | Assess failure/migration/recovery and validation first; planning, then development even if the patch is small |
| Review existing work | Evaluate the actual artifact independently; review section in [Review and delivery](references/review-and-delivery.md) |
| Assigned managed node | Keep its task/session/checkout, role, declared outcomes and flow; load only its relevant reference |
| Rework or resume | Refresh feedback and effective guidance; preserve prior valid evidence and recheck changed behavior |

After compaction, refresh `context`, the active task, feedback, effective skills
and relevant knowledge before continuing. Do not invent an ORC session when none
exists; use the existing repository handoff instead.

An engineering request alone does not require a managed flow, decomposition or
another agent. When coordination/review is warranted, inspect effective flows:
`orc-default` for development with its configured agent-review preference,
`orc-human-review` for independent review plus human signoff, `orc-review-only`
for an existing artifact. Follow project requirements and assigned flows; never
start duplicate agents or replace a missing flow silently. Delegation requires
user/project authorization. A worker cannot perform its own independent review.

Use `orc-platform` only when ORC operation details are needed. Select references
on demand; do not preload all playbooks. During work, preserve scope and unrelated
changes, record meaningful decisions/progress, and verify the actual acceptance
criteria. Before delivery or a flow outcome, follow the delivery section of
[Review and delivery](references/review-and-delivery.md).

Learning accompanies the cycle: recall relevant project memories and cited KB
lessons before decisions; record meaningful task/session evidence during work;
reconcile short durable facts and verified KB lessons at review/delivery. Reuse
what the previous agent recorded, not only your native chat history. For memory,
Learnings KB/digest operation and cross-agent scope use the relevant platform
reference. A normal worker does not call `digest_complete` or schedule another agent
as a side effect of learning; that completion token belongs to an assigned digest run.

For managed nodes the graph owns task status. Report exactly one declared outcome
with evidence, then stop; do not run the next node yourself. Outside a flow, deliver
the result and use only the agreed manual task lifecycle. Completion/review does
not authorize publishing, merging, deployment or live installation changes.
