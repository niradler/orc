import { FlowDefinitionSchema } from "@orcai/core/flow";
import { advanceFlow, startFlow } from "@orcai/core/flow-engine";
import {
  type JobAction,
  LEGACY_DIGEST_INSTRUCTIONS,
  MEMORY_DIGEST_INSTRUCTIONS,
  MEMORY_DIGEST_PROFILE,
  MemoryDigestSchema,
  RoutineSchema,
} from "@orcai/core/job-actions";
import { getSqlite } from "@orcai/db/client";
import { MemoryStore } from "@orcai/db/memories";
import type { Job } from "@orcai/db/schema";
import { prepareNativeReview } from "./native-review.js";

const digestFlow = FlowDefinitionSchema.parse({
  name: RoutineSchema.enum["memory-digest"],
  entry: "check",
  nodes: {
    check: { kind: "gate" },
    idle: { kind: "terminal" },
    review: { kind: "agent", agent: MEMORY_DIGEST_PROFILE, outcomes: ["reviewed"] },
    done: { kind: "terminal" },
  },
  edges: [
    { from: "check", to: "review", when: { var: "due", eq: true } },
    { from: "check", to: "idle", when: { var: "due", eq: false } },
    { from: "review", to: "done", when: { outcome: "reviewed" } },
  ],
});

function reviewDue(
  jobId: string,
  project: string,
  days: number,
  now: number,
  native = false,
): boolean {
  const db = getSqlite();
  // Changes during a successful review still need a subsequent pass.
  const last = db
    .query<{ started_at: number | null }, [string]>(
      "SELECT max(started_at) AS started_at FROM job_runs WHERE job_id=? AND status='success'",
    )
    .get(jobId)?.started_at;
  return new MemoryStore(db).list(project).some((memory) => {
    if (
      last == null ||
      (memory.updated_at >= last && !(native && memory.author === `native-digest:${jobId}`))
    )
      return true;
    if (memory.name === "user-profile" || memory.name === "agent-notes") return false;
    const staleAt = memory.activity_at + days * 86400;
    return staleAt >= last && staleAt < now;
  });
}

export function prepareMemoryDigest(
  job: Job,
  action: Extract<JobAction, { type: "agent" }>,
  scheduled: boolean,
) {
  const project = job.project_id;
  if (!project) throw new Error("Memory digest requires a project");
  const { stale_days, native_mode = "off" } = MemoryDigestSchema.parse(action.memory_digest);
  const owner = getSqlite()
    .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
    .get(project);
  if (!owner) throw new Error("Memory digest project no longer exists");
  const native = native_mode === "off" ? undefined : prepareNativeReview(job, project, native_mode);
  const now = Math.floor(Date.now() / 1000);
  const step = startFlow(digestFlow, {
    now,
    vars: {
      due: !scheduled || native?.due || reviewDue(job.id, project, stale_days, now, !!native),
    },
  });
  const next = step.actions[0];
  if (next?.kind === "complete" && next.nodeId === "idle")
    return { skip: "No new, changed or newly stale memories to review." };
  if (next?.kind !== "spawn" || next.nodeId !== "review")
    throw new Error("Memory digest check failed");
  const profile = action.profile ?? digestFlow.nodes[next.nodeId]?.agent;
  const readOnly = profile === MEMORY_DIGEST_PROFILE && action.permissions === "read_only";
  return {
    action: {
      ...action,
      profile,
      prompt: [
        action.prompt === LEGACY_DIGEST_INSTRUCTIONS ? MEMORY_DIGEST_INSTRUCTIONS : action.prompt,
        `project: ${owner.name}`,
        `stale_days: ${stale_days}`,
        readOnly &&
          !native &&
          "Read-only review. Use only memory_list and memory_read with the exact project name. Propose changes without applying them.",
        readOnly &&
          !native &&
          action.mcp === "meta" &&
          "Call tool_invoke directly for each read. Do not use tool_execute.",
        native?.instructions,
      ]
        .filter(Boolean)
        .join("\n"),
    },
    finish(runId: string, output: string) {
      if (
        (native || readOnly) &&
        !/(?:^|\n)memory-digest: merged \d+, corrected \d+, promoted \d+ to KB, \d+ skill proposals$/i.test(
          output.trimEnd(),
        )
      )
        throw new Error(
          "Memory review incomplete. The worker did not return the memory digest report.",
        );
      const result = advanceFlow(
        digestFlow,
        step.state,
        { nodeId: next.nodeId, attempt: next.attempt, outcome: "reviewed" },
        { now: Math.floor(Date.now() / 1000) },
      );
      if (result.state.status !== "completed")
        throw new Error("Memory digest review did not complete");
      return native?.finish(runId);
    },
  };
}
