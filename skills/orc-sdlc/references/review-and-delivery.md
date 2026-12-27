# Independent review and delivery

## Review and rework checkpoint

Every delivered change needs final self-review of scope, diff, security and
criterion/evidence coverage. For a bounded low-risk change that can be sufficient;
use independent review when the project/flow requires it or uncertainty/impact
warrants it, within delegation authorization. Do not claim self-review is independent.
Inspect original requirements for omissions as well as defects in implemented code.
Check whether the final structure fits its callers and state ownership, whether an
existing mechanism could replace new machinery, and whether reported measurements
support the claim. Remove only unnecessary scope within authorization; retain
required safeguards, compatibility and acceptance behavior. Evaluate connected code
and realistic failures, not only changed lines or diff size.

Findings return to implementation, affected revalidation and review of the resulting
artifact. Bound repeated attempts; escalate unresolved choices/missing evidence with
concrete next actions. Reuse unchanged valid evidence instead of repeating every
suite on every small fix. An approval of an earlier commit is not evidence for later changes.

## Independent review (reviewer assignments only)

Check the plan yourself on each visit. Use `task_link` with the assigned task ID
and `action: "list"`, then `pad_get` for the relevant plan. Cite the pad ID,
approved revision and amendments, or explain why no plan applies. Distinguish
the approval from its record (for example, “v3 approved, v4 records approval”).
Never infer approval from a title, author label or agent claim.

If approved wording is missing or disputed, check only the decision sources
for this task. Stop the affected comparison if they cannot establish it.
Use the missing-evidence outcome below. Do not search other tasks or project
pads for a substitute. A similar plan for the same file cannot justify either
approval or a change request.

Identify the repository, base and exact candidate commit or artifact revision.
Check the original request, this task's plan items and shared checks. Use the
request alone when no plan was required. A sibling task's pending work is
outside this verdict unless it blocks an agreed shared check.

Form a first assessment from the artifact and checks before seeking the builder's
rationale or earlier verdicts. If already exposed to them, disclose that briefly.
Then reconcile worker evidence, feedback and the flow ledger. An agent quoting
a user cannot amend the plan. Recheck the revision before reporting. If it moved,
retain the old findings as history and reassess affected checks on the new head.

Lead with the reviewed commit, changed behavior and what a human should check.
Link evidence for each applicable item, including before/after visuals for UI.
Separate checks you ran from reported CI, agreed changes from unexpected scope,
and incomplete work from missing proof. Keep the human decision separate.
The assigned role and node contract govern this review.

Trace changed behavior through connected callers, interfaces and stored data.
Prioritize correctness, security, meaningful validation, project conventions and
scope. Inspect actual checks and run the relevant ones needed to establish the claim;
do not approve from the worker summary or test count alone. Reuse valid evidence and
keep re-review focused on fixes and affected behavior.

Each blocking finding needs a location, triggering scenario, demonstrable failure
and corrective action. Distinguish a reproduced defect from an untested risk; do
not block on personal style. Reviewers report findings rather than implementing
the worker's fixes. A worker cannot claim an independent verdict on its own work.

- Approve only with sufficient acceptance evidence and no blocking defect.
- Request changes for concrete defects or unmet criteria.
- Use `insufficient_evidence` when declared and required evidence is unavailable;
  otherwise follow the node's declared failure outcome and describe the missing check.

## Delivery and scoped knowledge review (all work units)

Before any outcome, including blocked or missing-evidence results, review the
work unit's actual discoveries and memory changes. This is an inline check, not
a separate mandatory agent or quota of writes. Keep it proportional: when no
durable fact changed or lesson emerged, state that result without unrelated
audit/KB scans. Project-required records still apply.

1. For facts changed during work, use `audit_list` scoped to the project and supplied session ID, or the memory
   names recorded during work. Read current memory/history before correcting it.
   Keep short facts in memory; project progress stays in tasks/session events.
   If session attribution is absent, inspect `memory_list(sort: recent)` plus the
   names/events recorded during work; do not assume HTTP MCP captured a native ID.
2. Correct contradictions and overlaps only within the user's write scope. Prefer
   updating the existing fact with a reason. Procedures/verified lessons belong
   in the relevant KB or maintained docs, not another long memory. No durable
   learning means no new memory or KB write.
3. Search the relevant KB before adding a lesson. Preserve human-owned documents;
   for a read-only KB leave a comment. Edits use current `expected_revision`, a
   reason and evidence sources such as files/commits/session references. On conflict
   reread and reconcile. Load `orc-platform` knowledge guidance if mechanics are needed.
4. Update the existing handoff and task with the outcome, next action and a
   reference to the evidence. Keep required proof and blockers in the flow report.

The next coding agent must be able to find the resulting fact/lesson in the same
central ORC project. Keep provenance and uncertainty; check stale/contradictory
guidance against source. In a read-only Learnings KB leave a cited comment for its
digest. Do not trigger a paid/manual digest or rewrite shared skills unless that
action is within scope. Use platform knowledge guidance to maintain/diagnose the
digest; only the digest's assigned agent reports its run token with `digest_complete`.

Shared effective skills are ORC-scoped reads, not copies of local agent files.
Old authored compatibility instructions retain their name/scope/change identity;
if they contradict the assigned role or current instructions, surface the conflict
instead of silently discarding them. Resolve process changes in their intended scope.

Keep the result short. Unless the assignment specifies a format, use up to
four lines for routine reports. Link details instead of repeating the plan,
commands or passing cases. Include every blocking finding even if longer.
- Result, artifact revision and plan reference when applicable.
- Verified count and evidence, separating direct checks from reported results.
- Deviations, risks, missing proof and remaining decisions.
- Knowledge reused or recorded, or no durable learning. Disclose unavailable tools.

### Sharing a review

For a GitHub handoff, write one short Markdown draft. Aim for 100 words.
Put the commit, blocker or decision first. Link proof instead of listing
passing cases. Keep internal IDs, private links and knowledge notes outside
the draft. Delimit it with `<!-- orc-review:start -->` and `<!-- orc-review:end -->`.

- With an authorized working pad, append or replace only that block outside
  the approved text. Use `tool_execute` to preserve the rest without echoing
  it and `if_revision` to prevent stale writes. Stop on conflicting edits or
  ambiguous markers. Report the new pad revision and a one-line finding per
  blocker with proof. Do not repeat the draft or the passing cases.
- Without a writable pad, put the block in the report itself. Keep any
  required internal fields outside it. Do not create a pad just to share.

A draft grants no permission to post. The reviewer's role ends at reporting.

Only the delivery owner with explicit permission for this draft and PR publishes.
Verify the open PR, repository, audience, current head and source revision.
On a new head, reassess first. If the draft changed, confirm the new text.
Extract exactly one complete block. Stop on missing or duplicate markers.
Check for private content and missing proof. Stop if unsafe or ambiguous.
Never forward a mixed pad wholesale. Check the recorded comment ID, PR,
author and prior body before editing. Stop on conflicting edits. After an
uncertain write, reconcile before retrying. Skip identical updates.
Transfer the text directly, for example via stdin to
`gh pr comment "$pr_url" --body-file -` for a first post.
Verify the posted body and head, then return the comment URL and commit.

### Reporting the outcome

Prefer an enforceable check or architectural correction for recurring defects.
Propose process/skill changes separately unless they are the assigned task; one
observation does not justify silently rewriting shared instructions.

For managed work, follow the assignment's exact `flow_report` example. Pass
the assigned `node_run_id` and one declared outcome. For a task flow, pass
`task` and `node` and put proof in `summary`. Only saved flows with `run_id`
accept the separate `evidence` field. Stop after acceptance.
The engine routes review/rework and human gates. Do not set
flow-owned task status or run another node yourself. Outside a flow, report to the
user and update the task under its agreed manual lifecycle. Review completion
does not authorize merge, release, deployment or external messages.
