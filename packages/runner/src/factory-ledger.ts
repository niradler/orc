import { changes } from "@orcai/core/changes";
import { ConflictError, NotFoundError, ValidationError } from "@orcai/core/errors";
import type { FactoryFlow, FactoryResult, FactoryRun, FactoryStep } from "@orcai/core/factory";
import { declaredOutcomes, type FlowDefinition } from "@orcai/core/flow";
import {
  advanceFlow,
  type FlowState,
  type FlowStep,
  gateVisit,
  startFlow,
  workerPosition,
} from "@orcai/core/flow-engine";
import { ulid } from "@orcai/core/ids";
import type { TaskStatus } from "@orcai/core/types";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { publishNotification } from "@orcai/db/notification-producers";
import { NotificationStore } from "@orcai/db/notifications";
import { writeFlowTaskStatus } from "@orcai/task-service";

import {
  applyLearning,
  lessonReceipt,
  recordDecision,
  requestLessonReview,
  reviewPrompt,
} from "./learning.js";

export { setLessonWriter } from "./learning.js";
export type RunRow = Omit<FactoryRun, "definition" | "steps" | "task_ids" | "elapsed_secs"> & {
  definition: string;
  state: string;
  frozen: string;
  root_id: string;
  correlation: string;
  paused_at: number | null;
  cwd: string;
  host: string | null;
};
export type StepRow = Omit<FactoryStep, "evidence"> & {
  evidence: string;
  run_id: string;
  kind: string;
  due: number | null;
  owner: number | null;
  lease: string | null;
  child_id: string | null;
  receipt: string | null;
};
export type Effects = Array<() => void>;
export function atomic<T>(fn: (effects: Effects) => T) {
  const effects: Effects = [];
  const result = getSqlite()
    .transaction(() => fn(effects))
    .immediate();
  for (const effect of effects) effect();
  return result;
}
export function runRow(id: string) {
  const row = getSqlite().query<RunRow, [string]>("SELECT * FROM factory_runs WHERE id=?").get(id);
  if (!row) throw new NotFoundError("Flow run", id);
  return row;
}
export function stepRow(id: string) {
  const row = getSqlite()
    .query<StepRow, [string]>("SELECT * FROM factory_steps WHERE id=?")
    .get(id);
  if (!row) throw new NotFoundError("Step", id);
  return row;
}
export function definition(row: RunRow): FlowDefinition {
  return JSON.parse(row.definition);
}
export function runState(row: RunRow, now: number): FlowState {
  const state: FlowState = JSON.parse(row.state);
  if (row.paused_at !== null)
    state.paused_secs = (state.paused_secs ?? 0) + Math.max(0, now - row.paused_at);
  return state;
}
export function nowSecs() {
  return Math.floor(Date.now() / 1000);
}
export function viewRun(id: string): FactoryRun {
  const { state, frozen, root_id, correlation, cwd, host, paused_at, ...run } = runRow(id);
  const end = run.ended_at ?? nowSecs();
  const elapsed_secs = Math.max(
    0,
    end -
      run.started_at -
      (JSON.parse(state).paused_secs ?? 0) -
      (paused_at === null ? 0 : end - paused_at),
  );
  const steps = getSqlite()
    .query<
      Omit<FactoryStep, "evidence"> & { evidence: string; loop_position: string | null },
      [string]
    >(
      `SELECT s.id,s.node_id,s.attempt,s.loop_position,s.status,s.session_id,s.summary,s.outcome,s.reason,s.evidence,s.tokens,s.started_at,s.ended_at,s.task_id,
       s.due,s.child_id,t.activity_at,t.phase,t.diagnostic,e.job_run_id
       FROM factory_steps s LEFT JOIN factory_agent_turns t ON t.session_id=s.session_id AND t.step_id=s.id
       LEFT JOIN factory_effects e ON e.step_id=s.id WHERE s.run_id=? ORDER BY s.rowid`,
    )
    .all(id)
    .map(({ loop_position, ...row }) => ({
      ...row,
      evidence: JSON.parse(row.evidence),
      ...(loop_position ? { loop: JSON.parse(loop_position) } : {}),
    }));
  const task_ids = getSqlite()
    .query<{ task_id: string }, [string]>("SELECT task_id FROM factory_links WHERE run_id=?")
    .all(id)
    .map((row) => row.task_id);
  return { ...run, definition: JSON.parse(run.definition), steps, task_ids, elapsed_secs };
}
export function listFactoryRuns(filters: {
  task_id?: string | undefined;
  project_id?: string | undefined;
  flow_id?: string | undefined;
}) {
  return getSqlite()
    .query<
      { id: string },
      [string | null, string | null, string | null, string | null]
    >(`SELECT id FROM factory_runs WHERE project_id=coalesce(?,project_id) AND flow_id=coalesce(?,flow_id)
 AND (? IS NULL OR id IN (SELECT run_id FROM factory_links WHERE task_id=?)) ORDER BY rowid DESC LIMIT 50`)
    .all(
      filters.project_id ?? null,
      filters.flow_id ?? null,
      filters.task_id ?? null,
      filters.task_id ?? null,
    )
    .map((r) => viewRun(r.id));
}

export function notice(row: RunRow, key: string, title: string, body: string, done = false) {
  publishNotification(getSqlite(), {
    type: done ? "flow.finished" : "flow.attention",
    source_key: `factory:${key}`,
    source_id: row.id,
    project_id: row.project_id,
    title,
    body,
    level: done ? "done" : "needs-you",
    path: `/flows/runs/${row.id}${row.id === key ? "" : `?step=${key}`}`,
  });
}
export function resolveNotice(stepId: string) {
  new NotificationStore(getSqlite()).resolve(`factory:${stepId}`);
}

function cancelStep(step: StepRow, now: number, why: string) {
  const db = getSqlite();
  if (step.kind === "human" && step.child_id) {
    const store = new HumanRequestStore(db);
    const request = store.get(step.child_id);
    if (request.status === "pending") store.cancel(request.id, request.version);
  }
  if (step.kind === "subflow" && step.child_id)
    stopRun(runRow(step.child_id), now, why, "cancelled");
  resolveNotice(step.id);
  db.query(
    "UPDATE factory_steps SET status='cancelled',reason=?,ended_at=?,lease=NULL WHERE id=?",
  ).run(why, now, step.id);
}

// Count execution time while any branch can progress without a human.
export function updateFamilyClock(id: string | null, now: number) {
  const db = getSqlite();
  while (id) {
    const row = runRow(id);
    if (row.status !== "running") return;
    const blocked = !db
      .query(`SELECT 1 FROM factory_steps s
     LEFT JOIN factory_runs c ON c.id=s.child_id
     WHERE s.run_id=? AND s.status IN ('queued','waiting','running','uncertain')
     AND NOT (s.kind='human' OR (s.kind='subflow' AND c.paused_at IS NOT NULL AND c.status='running')) LIMIT 1`)
      .get(id);
    if (blocked === (row.paused_at !== null)) return;
    db.query("UPDATE factory_runs SET state=?,paused_at=? WHERE id=?").run(
      JSON.stringify(runState(row, now)),
      blocked ? now : null,
      id,
    );
    id = row.parent_id;
  }
}

export function stopRun(row: RunRow, now: number, reason: string, effects: Effects | "cancelled") {
  if (row.status !== "running") return;
  const status = effects === "cancelled" ? "cancelled" : "halted";
  const db = getSqlite();
  for (const s of db
    .query<StepRow, [string]>(
      "SELECT * FROM factory_steps WHERE run_id=? AND status IN ('queued','running','waiting','uncertain')",
    )
    .all(row.id))
    cancelStep(s, now, reason);
  db.query(
    "UPDATE factory_runs SET status=?,reason=?,ended_at=? WHERE id=? AND status='running'",
  ).run(status, reason, now, row.id);
  if (effects !== "cancelled")
    taskTransition(row, definition(row).limits.halt_task_status, effects);
  updateFamilyClock(row.parent_id, now);
  notice(row, row.id, `Flow ${status}`, reason);
}

function taskTransition(row: RunRow, status: TaskStatus | undefined, effects: Effects) {
  if (!row.task_id || !status) return;
  const taskId = row.task_id;
  if (getSqlite().query("SELECT 1 FROM tasks WHERE id=? AND status=?").get(taskId, status)) return;
  const result = writeFlowTaskStatus({ taskId, status, author: "system", source: "flow" }, effects);
  if (!result.ok) throw new ConflictError(result.error ?? "Invalid task transition");
}

function apply(row: RunRow, step: FlowStep, now: number, effects: Effects) {
  const db = getSqlite();
  const def = definition(row);
  const previous: FlowState = JSON.parse(row.state);
  const { state, actions } = step;
  for (const [nodeId, count] of Object.entries(state.visits)) {
    if (def.nodes[nodeId]?.kind !== "gate") continue;
    for (let n = (previous.visits[nodeId] ?? 0) + 1; n <= count; n++) {
      const gate = ulid();
      const { outcome, position } = gateVisit(step, nodeId, n);
      db.query(
        "INSERT INTO factory_steps(id,run_id,task_id,node_id,kind,attempt,status,outcome,started_at,ended_at,loop_position) VALUES(?,?,?,?,'gate',?,?,?,?,?,?)",
      ).run(
        gate,
        row.id,
        row.task_id,
        nodeId,
        n,
        outcome === "invalid" ? "failed" : "succeeded",
        outcome,
        now,
        now,
        position ? JSON.stringify(position) : null,
      );
      if (nodeId === "apply") {
        applyLearning(row.id);
        const receipt = lessonReceipt(row.id);
        if (receipt) {
          const result = receipt.document_id
            ? `kb:${receipt.document_id}@${receipt.target_revision}`
            : receipt.memory_name
              ? `memory:${receipt.memory_name}@${receipt.target_revision}`
              : null;
          const summary = [receipt.decision, receipt.reason, result].filter(Boolean).join(" · ");
          db.query("UPDATE factory_steps SET summary=?,evidence=? WHERE id=?").run(
            summary,
            JSON.stringify(result ? [result] : []),
            gate,
          );
          if (receipt.decision === "review")
            notice(row, gate, "Project lesson needs review", summary);
        }
      }
    }
  }
  for (const a of actions) {
    if (a.kind === "cancel") {
      const s = db
        .query<StepRow, [string, string, number]>(
          "SELECT * FROM factory_steps WHERE run_id=? AND node_id=? AND attempt=?",
        )
        .get(row.id, a.nodeId, a.attempt);
      if (s) cancelStep(s, now, a.reason);
      continue;
    }
    if (a.kind === "halt") {
      taskTransition(row, a.task_status, effects);
      continue;
    }
    const node = def.nodes[a.nodeId];
    if (!node) throw new ValidationError(`Missing node ${a.nodeId}`);
    const id = ulid();
    const complete = a.kind === "complete";
    const wait = ["timer", "event", "human"].includes(node.kind);
    const due =
      node.kind === "timer"
        ? now + (node.delay_secs ?? 1)
        : wait && node.timeout_secs
          ? now + node.timeout_secs
          : null;
    let child: string | null = null;
    if (node.kind === "human") {
      const request = new HumanRequestStore(db).create({
        kind: "question",
        project_id: row.project_id,
        prompt: reviewPrompt(row.id, a.nodeId) || node.prompt || node.description || a.nodeId,
        choices: declaredOutcomes(def, a.nodeId),
        origin: {
          backend: "flow",
          session_id: row.id,
          request_id: id,
          session_title: `Flow ${def.name}`.slice(0, 200),
        },
      });
      child = request.id;
    }
    const position = a.kind === "spawn" ? workerPosition(state, a.nodeId, a.attempt) : null;
    db.query(`INSERT INTO factory_steps(id,run_id,task_id,node_id,kind,attempt,status,started_at,ended_at,due,reason,child_id,loop_position)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      row.id,
      row.task_id,
      a.nodeId,
      node.kind,
      a.kind === "spawn" ? a.attempt : 1,
      complete ? "succeeded" : wait ? "waiting" : "queued",
      complete || wait ? now : null,
      complete ? now : null,
      due,
      wait ? (node.event ?? node.kind) : null,
      child,
      position ? JSON.stringify(position) : null,
    );
    if (node.kind !== "task") taskTransition(row, node.task_status, effects);
  }
  db.query(
    "UPDATE factory_runs SET state=?,paused_at=?,status=?,reason=?,ended_at=? WHERE id=?",
  ).run(
    JSON.stringify(state),
    null,
    state.status,
    state.halt_reason ?? null,
    state.status === "running" ? null : now,
    row.id,
  );
  if (state.status === "running") updateFamilyClock(row.id, now);
  updateFamilyClock(row.parent_id, now);
  if (state.status !== "running" && !row.parent_id)
    notice(
      row,
      row.id,
      `${def.name} ${state.status}`,
      state.halt_reason ?? "All required steps finished",
      state.status === "completed",
    );
  effects.push(() => changes.publish("tasks", "notifications"));
}

export function createRun(
  flow: FactoryFlow,
  opts: {
    origin: string;
    input: Record<string, unknown>;
    taskId: string | null;
    parent?: RunRow;
    cwd: string;
    host: string | null;
    frozen: string;
  },
  now: number,
  effects: Effects,
) {
  const db = getSqlite();
  const id = ulid();
  const state = startFlow(flow.definition, { now, vars: opts.input });
  const correlation = opts.input.correlation ?? id;
  if (typeof correlation !== "string" || !correlation || correlation.length > 512)
    throw new ValidationError("Invalid correlation");
  if (opts.taskId) {
    if (
      !db.query("SELECT 1 FROM tasks WHERE id=? AND project_id=?").get(opts.taskId, flow.project_id)
    )
      throw new ValidationError("Task does not belong to project");
    if (
      db.query("SELECT 1 FROM flow_runs WHERE task_id=? AND status='running'").get(opts.taskId) ||
      db
        .query(
          "SELECT 1 FROM factory_links l JOIN factory_runs r ON r.id=l.run_id WHERE l.task_id=? AND r.status='running' AND r.root_id<>?",
        )
        .get(opts.taskId, opts.parent?.root_id ?? id)
    )
      throw new ConflictError("Task already running");
  }
  db.query(`INSERT INTO factory_runs(id,flow_id,project_id,revision,definition,state,frozen,status,task_id,root_id,parent_id,origin,correlation,cwd,host,started_at)
 VALUES(?,?,?,?,?,? ,?,'running',?,?,?,?,?,?,?,?)`).run(
    id,
    flow.id,
    flow.project_id,
    flow.revision,
    JSON.stringify(flow.definition),
    JSON.stringify({ visits: {} }),
    opts.frozen,
    opts.taskId,
    opts.parent?.root_id ?? id,
    opts.parent?.id ?? null,
    opts.origin,
    correlation,
    opts.cwd,
    opts.host,
    now,
  );
  if (opts.taskId) db.query("INSERT INTO factory_links VALUES(?,?)").run(id, opts.taskId);
  apply(runRow(id), state, now, effects);
  return id;
}

export function finishStep(s: StepRow, result: FactoryResult, now: number, effects: Effects) {
  const db = getSqlite();
  const row = runRow(s.run_id);
  if (
    row.status !== "running" ||
    !db
      .query(`UPDATE factory_steps SET status=?,outcome=?,summary=?,evidence=?,ended_at=?,reason=NULL,lease=NULL
 WHERE id=? AND status IN ('queued','running','waiting','uncertain') AND lease IS ?`)
      .run(
        result.outcome === "failed" || result.outcome === "timeout" ? "failed" : "succeeded",
        result.outcome,
        result.summary?.slice(0, 8000) ?? null,
        JSON.stringify(result.evidence ?? []),
        now,
        s.id,
        s.lease,
      ).changes
  )
    return;
  if (s.kind === "agent" && s.node_id === "check" && result.outcome === "review")
    requestLessonReview(row.id);
  if (s.kind === "human" && s.node_id === "approval")
    recordDecision(row.id, result.outcome, result.summary);
  const current = runState(row, now);
  // A missing observation on a repeated check must never reuse a prior metric.
  if (s.kind === "command") delete current.vars[`${s.node_id}_metric`];
  const next = advanceFlow(
    definition(row),
    current,
    {
      nodeId: s.node_id,
      attempt: s.attempt,
      outcome: result.outcome,
      vars: { ...result.vars, [`${s.node_id}_outcome`]: result.outcome },
    },
    { now },
  );
  apply(row, next, now, effects);
}
