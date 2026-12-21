import { changes } from "@orcai/core/changes";
import { ConflictError, ForbiddenError, ValidationError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import {
  type Heartbeat,
  HeartbeatSchema,
  StandingDecisionSchema,
  type StandingGoal,
  StandingGoalSchema,
} from "@orcai/core/standing-goal";
import type { TaskStatus } from "@orcai/core/types";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { AgentProjectAccess, SessionMessageStore } from "@orcai/db/session-messages";
import { withTaskAudit } from "@orcai/db/task-audit";
import { withSqliteTx } from "@orcai/db/tx";
import { writeFlowTaskStatus } from "@orcai/task-service";

type Row = {
  task_id: string;
  owner: string;
  project_id: string;
  spec: string;
  state: string;
  next_review: number;
  evidence: string | null;
  reviews: number;
  pending: number;
  title: string;
  status: string;
  priority: string;
};
const selection = `SELECT g.*, t.title, t.status, t.priority FROM standing_goals g
 JOIN tasks t ON t.id=g.task_id AND t.project_id=g.project_id`;
function manager(session?: string | null) {
  const db = getSqlite();
  const owner = session && new ChatStore(db).assistantOwner(session);
  if (!owner || !session || !AgentProjectAccess.homeProject(db, session))
    throw new ForbiddenError("Manage standing goals in the owning private Assistant conversation.");
  return owner;
}
function epoch() {
  return Math.floor(Date.now() / 1000);
}
function evidence(project: string, id: string) {
  return getSqlite()
    .query<{ status: string; progress: number }, [string, string]>(
      "SELECT status,progress FROM tasks WHERE id=? AND project_id=?",
    )
    .get(id, project);
}
export function createStandingGoal(
  session: string | null | undefined,
  project: string,
  objective: string,
  input: unknown,
) {
  const owner = manager(session);
  const spec = StandingGoalSchema.parse(input);
  if (!objective.trim() || objective.length > 500)
    throw new ValidationError("Supply a standing goal objective of up to 500 characters");
  const db = getSqlite();
  const id = ulid();
  const result = withTaskAudit(db, [id], () => {
    new AgentProjectAccess(db, session).require(project);
    if (spec.watch_task && !evidence(project, spec.watch_task))
      throw new ValidationError("Watched task must belong to this project");
    const duplicate = db
      .query<{ task_id: string; state: string; spec: string }, [string, string, string]>(
        selection +
          " WHERE g.owner=? AND g.project_id=? AND t.title=? AND g.state NOT IN ('completed','abandoned') AND t.status NOT IN ('done','cancelled')",
      )
      .get(owner, project, objective.trim());
    if (duplicate) {
      if (duplicate.spec !== JSON.stringify(spec))
        throw new ConflictError(`Goal already exists. Check goal_status for ${duplicate.task_id}`);
      return duplicate.task_id;
    }
    db.query(
      "INSERT INTO tasks(id,project_id,title,body,author,auto_start,tags) VALUES(?,?,?,?,?,0,?)",
    ).run(
      id,
      project,
      objective.trim(),
      `${spec.criteria}\nNext step: ${spec.next_step}`,
      `goal:${owner}`,
      JSON.stringify(["standing-goal", spec.kind]),
    );
    db.query(
      "INSERT INTO standing_goals(task_id,project_id,owner,spec,next_review) VALUES(?,?,?,?,?)",
    ).run(
      id,
      project,
      owner,
      JSON.stringify(spec),
      spec.review_at ? Math.floor(Date.parse(spec.review_at) / 1000) : epoch(),
    );
    return id;
  });
  changes.publish("tasks");
  return result;
}
export function standingStatus(id: string, session?: string | null) {
  const db = getSqlite();
  const row = db.query<Row, [string]>(`${selection} WHERE g.task_id=?`).get(id);
  if (!row) return;
  new AgentProjectAccess(db, session).require(row.project_id);
  if (row.owner !== manager(session))
    throw new ForbiddenError("This goal belongs to another agent");
  const count = db
    .query<{ n: number }, [string]>("SELECT count(*) n FROM heartbeat_offers WHERE topic=?")
    .get(id)?.n;
  const state =
    row.status === "done"
      ? "completed"
      : row.status === "cancelled"
        ? "abandoned"
        : row.state === "active" && row.status !== "todo"
          ? "paused"
          : row.state;
  return {
    ...row,
    state,
    spec: StandingGoalSchema.parse(JSON.parse(row.spec)),
    next_review: state === "active" ? new Date(row.next_review * 1000).toISOString() : null,
    offers: count,
  };
}
function transition(id: string, state: string, status: TaskStatus, effects: Array<() => void>) {
  const db = getSqlite();
  if (db.query("SELECT 1 FROM flow_runs WHERE task_id=? AND status='running'").get(id))
    throw new ConflictError("A running flow owns this task");
  const current = db
    .query<{ status: string }, [string]>("SELECT status FROM tasks WHERE id=?")
    .get(id);
  if (current?.status !== status) {
    const result = writeFlowTaskStatus(
      { taskId: id, status, source: "flow", author: "standing-goal" },
      effects,
    );
    if (!result.ok) throw new ConflictError(result.error ?? "Tracking task transition failed");
  }
  db.query(
    "UPDATE standing_goals SET state=?, pending=0,next_review=unixepoch() WHERE task_id=?",
  ).run(state, id);
  if (status === "done") db.query("UPDATE tasks SET progress=100 WHERE id=?").run(id);
}
export function decideStandingGoal(id: string, decision: unknown, session?: string | null) {
  const action = StandingDecisionSchema.parse(decision);
  const effects: Array<() => void> = [];
  const result = withSqliteTx(() => {
    const row = standingStatus(id, session);
    if (!row) throw new ValidationError("Standing goal not found");
    if (row.state === "declined" && action !== "reopen" && action !== "abandon")
      throw new ConflictError("Reopen a declined topic explicitly");
    if (
      ["completed", "abandoned"].includes(row.state) ||
      ["done", "cancelled"].includes(row.status)
    )
      throw new ConflictError("Goal already closed");
    if (
      (action === "resume" && row.state !== "paused") ||
      (action === "reopen" && row.state !== "declined")
    )
      throw new ConflictError("Goal is not in that state");
    const states = {
      pause: ["paused", "paused"],
      resume: ["active", "todo"],
      complete: ["completed", "done"],
      decline: ["declined", "paused"],
      reopen: ["active", "todo"],
      abandon: ["abandoned", "cancelled"],
    } as const;
    const [state, status] = states[action];
    transition(id, state, status, effects);
    return standingStatus(id, session);
  });
  for (const effect of effects) effect();
  changes.publish("tasks");
  return result;
}

function localTime(at: number, zone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at * 1000);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return { day: [part("year"), part("month"), part("day")].join("-"), hour: Number(part("hour")) };
}
function reserveOffer(policy: Heartbeat, row: Row, spec: StandingGoal, now: number) {
  const db = getSqlite();
  const { hour, day } = localTime(now, policy.time_zone);
  const { start_hour: start, end_hour: end } = policy;
  if (!(start < end ? hour >= start && hour < end : hour >= start || hour < end)) return;
  const history = db
    .query<{ total: number; daily: number; last: number | null }, [string, string, string, string]>(
      `SELECT count(*) FILTER (WHERE topic=?) total,count(*) FILTER (WHERE day=?) daily,
     max(sent_at) FILTER (WHERE topic=?) last FROM heartbeat_offers WHERE owner=?`,
    )
    .get(row.task_id, day, row.task_id, policy.owner);
  if (
    !history ||
    history.total >= spec.max_offers ||
    history.daily >= policy.daily_limit ||
    (history.last !== null && now - history.last < policy.cooldown_hours * 3600)
  )
    return;
  const id = ulid();
  db.query("INSERT INTO heartbeat_offers(id,owner,topic,sent_at,day) VALUES(?,?,?,?,?)").run(
    id,
    policy.owner,
    row.task_id,
    now,
    day,
  );
  return id;
}

// The receipt, notify card and review cursor commit together. No worker or external
// delivery tool ever sees the saved goal as an executable prompt.
export function runHeartbeat(jobId: string, input: Heartbeat, now = epoch()) {
  const db = getSqlite();
  const policy = HeartbeatSchema.parse(input);
  const effects: Array<() => void> = [];
  const result = withSqliteTx(() => {
    const job = db
      .query<{ project_id: string; action: string; name: string }, [string]>(
        "SELECT project_id,action,name FROM jobs WHERE id=? AND enabled=1 AND trigger_type='cron'",
      )
      .get(jobId);
    if (
      !job ||
      JSON.stringify(HeartbeatSchema.parse(JSON.parse(job.action).heartbeat)) !==
        JSON.stringify(policy)
    )
      return { quiet: true, reason: "disabled or changed" };
    const agent = new ChatStore(db).latestAssistant(policy.owner);
    const name = policy.owner === "assistant" ? "heartbeat" : `${policy.owner}-heartbeat`;
    if (
      !agent ||
      agent.projectId !== job.project_id ||
      AgentProjectAccess.homeProject(db, agent.id)?.id !== job.project_id ||
      ![name, `${name}-${job.project_id}`].includes(job.name)
    )
      return { quiet: true, reason: "no matching agent home" };
    const access = new AgentProjectAccess(db, agent.id);
    const rows = db
      .query<Row, [string]>(
        selection +
          ` WHERE g.owner=? AND g.state='active' AND t.status='todo' AND t.auto_start=0
      AND NOT EXISTS (SELECT 1 FROM flow_runs r WHERE r.task_id=t.id AND r.status='running')
      ORDER BY CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,g.next_review,g.task_id`,
      )
      .all(policy.owner);
    let reviewed = 0,
      offered = 0,
      completed = 0;
    for (const row of rows) {
      if (!access.allows(row.project_id)) continue;
      const spec = StandingGoalSchema.parse(JSON.parse(row.spec));
      const source = spec.watch_task ? evidence(row.project_id, spec.watch_task) : null;
      const current = source
        ? `${source.status} (${source.progress}%)`
        : spec.watch_task
          ? "unavailable"
          : "awaiting confirmation";
      const changed = !!row.evidence && row.evidence !== current;
      if (
        !changed &&
        !row.pending &&
        now < row.next_review &&
        !(source?.status === "done" && !row.evidence)
      )
        continue;
      if (!row.pending || changed) {
        reviewed++;
        const complete =
          source?.status === "done" && spec.kind !== "maintain" && spec.autonomy === "execute";
        const pending =
          !complete &&
          spec.autonomy !== "observe" &&
          (spec.kind !== "maintain" || source?.status !== "done");
        db.query(
          "UPDATE standing_goals SET evidence=?,reviews=reviews+1,next_review=?,pending=? WHERE task_id=?",
        ).run(current, now + spec.review_hours * 3600, Number(pending), row.task_id);
        if (complete) {
          transition(row.task_id, "completed", "done", effects);
          completed++;
        }
        if (!pending) continue;
      }
      const receipt = reserveOffer(policy, row, spec, now);
      if (!receipt) continue;
      const body = [
        `Goal ${JSON.stringify(row.title)}`,
        `Evidence ${current}`,
        `Next step ${JSON.stringify(spec.next_step)}`,
      ].join("\n");
      new SessionMessageStore(db).create(
        { session_id: agent.id, mode: "notify", request_id: receipt, body },
        { kind: "system", label: "Goal review" },
        {
          kind: "notify",
          title: "Goal review",
          summary: row.title.slice(0, 400),
          body,
          links: [{ kind: "task", id: row.task_id }],
        },
      );
      db.query("UPDATE standing_goals SET pending=0, next_review=? WHERE task_id=?").run(
        now + spec.review_hours * 3600,
        row.task_id,
      );
      offered++;
    }
    return { quiet: offered === 0, reviewed, offered, completed };
  });
  for (const effect of effects) effect();
  if ("offered" in result && result.offered) changes.publish("session-messages", "sessions");
  if ("completed" in result && result.completed) changes.publish("tasks");
  return JSON.stringify(result);
}
