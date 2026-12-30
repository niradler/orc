import { posix, win32 } from "node:path";
import type { AgentSession } from "@orcai/agent-runtime";
import { openAgentSession } from "@orcai/agent-runtime";
import { readAgent } from "@orcai/core/agent-service";
import { changes } from "@orcai/core/changes";
import { loadConfig } from "@orcai/core/config";
import { isProcessAlive } from "@orcai/core/daemon-runtime";
import {
  type ExecHost,
  type ExecResult,
  execHostFor,
  hostAlias,
  hostExec,
  hostPlatform,
  resolveExecHost,
} from "@orcai/core/exec-host";
import type {
  FlowCondition,
  FlowDefinition,
  FlowNode,
  LoopPosition,
  NumericOperand,
} from "@orcai/core/flow";
import {
  declaredOutcomes,
  reportVarsError,
  reportVarsPrompt,
  resolvePlaceholder,
} from "@orcai/core/flow";
import type { FlowAction, FlowState, FlowStep } from "@orcai/core/flow-engine";
import {
  advanceFlow,
  checkFlowTimeout,
  describeHalt,
  exhaustTokenBudget,
  gateVisit,
  interruptCommand,
  itemForVisit,
  loopWriteError,
  startFlow,
  varsForVisit,
  workerPosition,
} from "@orcai/core/flow-engine";
import { resolveFlowForTask } from "@orcai/core/flow-service";
import { GOAL_TOKENS_VAR } from "@orcai/core/goal";
import { ulid } from "@orcai/core/ids";
import { jobShellArgv } from "@orcai/core/job-settings";
import { createLogger } from "@orcai/core/logger";
import { excludeOrcWorktrees, gitRunner, repoRoot, worktreePath } from "@orcai/core/session-dir";
import type { SkillFull } from "@orcai/core/skill-service";
import { renderSkillInstructions } from "@orcai/core/skill-service";
import type { TaskStatus } from "@orcai/core/types";
import { resultUsageTokens } from "@orcai/core/usage";
import { getDb, getSqlite } from "@orcai/db/client";
import { flow_runs, gateway_sessions } from "@orcai/db/schema";
import type { EffectiveSkill } from "@orcai/db/skill-history";
import { SkillHistory } from "@orcai/db/skill-history";
import { withTaskAudit } from "@orcai/db/task-audit";
import { deleteWorkspaceEnvironment } from "@orcai/db/workspaces";
import {
  addTaskComment,
  type TransitionResult,
  writeFlowTaskStatus,
  writeTaskComment,
} from "@orcai/task-service";
import { runningWorkerCount, slotWaiterQueuedBefore } from "./agent-slots.js";
import { workspaceEnvFor } from "./workspace-env.js";

const logger = createLogger("runner:flow");

// ---------------------------------------------------------------------------
// Live session registry
//
// Without in-memory handles, cleanup could only flip DB rows: the hung agent
// child process and the suspended `for await (session.events())` frame would
// leak forever. The registry lets cleanup actually kill the session, which ends
// the event loop and frees the worker slot.
// ---------------------------------------------------------------------------

const liveSessions = new Map<string, AgentSession>();
const startingSessions = new Map<string, number>();
const liveCommands = new Map<string, AbortController>();

// Node runs cancelled while their session was still being opened. `liveSessions`
// only gets a handle once `openAgentSession` resolves, so a cancel arriving in
// that window has nothing to close; the spawn path consults this set the moment
// it does have a handle and closes immediately. Without it the agent runs to
// completion on cancelled work, unreapable (its session row says `stopped`, and
// the stale sweep only looks at `running`).
const cancelledNodeRuns = new Set<string>();

const SESSION_TOUCH_THROTTLE_MS = 5_000;
const lastSessionTouch = new Map<string, number>();

function touchSessionActivity(sessionId: string): void {
  const now = Date.now();
  const last = lastSessionTouch.get(sessionId) ?? 0;
  if (now - last < SESSION_TOUCH_THROTTLE_MS) return;
  lastSessionTouch.set(sessionId, now);
  getSqlite()
    .query(
      "UPDATE gateway_sessions SET last_activity_at = unixepoch(), updated_at = unixepoch() WHERE id = ?",
    )
    .run(sessionId);
}

export function closeLiveSession(sessionId: string): void {
  const live = liveSessions.get(sessionId);
  if (!live) return;
  liveSessions.delete(sessionId);
  void live.close().catch(() => {});
}

function markNodeRunCancelled(nodeRunId: string): void {
  const command = liveCommands.get(nodeRunId);
  if (command) {
    command.abort();
    return;
  }
  cancelledNodeRuns.add(nodeRunId);
  // Bounded: this only holds ids long enough for an in-flight open to notice.
  if (cancelledNodeRuns.size > 512) {
    const oldest = cancelledNodeRuns.values().next().value;
    if (oldest !== undefined) cancelledNodeRuns.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

type TaskRow = {
  id: string;
  title: string;
  body: string | null;
  status: string;
  project_id: string | null;
  skill_name: string | null;
  agent_backend: string | null;
  agent_model: string | null;
  max_review_rounds: number;
  required_review: number;
  flow_name: string | null;
  flow_override: string | null;
  git_repo: string | null;
  git_worktree: string | null;
};

type FlowRunRow = {
  id: string;
  task_id: string;
  project_id: string | null;
  flow_name: string;
  definition: string;
  status: string;
  active: string | null;
  visits: string | null;
  joins: string | null;
  loops: string | null;
  vars: string | null;
  node_executions: number;
  paused_secs: number;
  started_at: number;
};

type NodeRunRow = {
  id: string;
  flow_run_id: string;
  task_id: string;
  node_id: string;
  node_kind: string;
  attempt: number;
  status: string;
  outcome: string | null;
  summary: string | null;
  skill_name: string | null;
  gateway_session_id: string | null;
  command_owner_pid: number | null;
  resume_session: number;
  created_at: number;
};

function getTask(taskId: string): TaskRow | null {
  return (
    (getSqlite()
      .query(
        `SELECT id, title, body, status, project_id, skill_name, agent_backend, agent_model,
                max_review_rounds, required_review, flow_name, flow_override, git_repo, git_worktree
         FROM tasks WHERE id = ?`,
      )
      .get(taskId) as TaskRow | null) ?? null
  );
}

function getFlowRunRow(flowRunId: string): FlowRunRow | null {
  return (
    (getSqlite()
      .query("SELECT * FROM flow_runs WHERE id = ?")
      .get(flowRunId) as FlowRunRow | null) ?? null
  );
}

export function getActiveFlowRunForTask(taskId: string): FlowRunRow | null {
  return (
    (getSqlite()
      .query(
        "SELECT * FROM flow_runs WHERE task_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1",
      )
      .get(taskId) as FlowRunRow | null) ?? null
  );
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type LoadedRun = { row: FlowRunRow; def: FlowDefinition; state: FlowState };

function loadRun(flowRunId: string): LoadedRun | null {
  const row = getFlowRunRow(flowRunId);
  if (!row) return null;
  const def = parseJson<FlowDefinition | null>(row.definition, null);
  if (!def) {
    logger.error(`Flow run ${flowRunId} has an unreadable definition snapshot`);
    return null;
  }
  const state: FlowState = {
    status:
      row.status === "running" ? "running" : row.status === "completed" ? "completed" : "halted",
    active: parseJson(row.active, [] as { nodeId: string; attempt: number }[]),
    visits: parseJson(row.visits, {} as Record<string, number>),
    joins: parseJson(row.joins, {} as FlowState["joins"]),
    loops: parseJson(row.loops, {}),
    vars: parseJson(row.vars, {} as Record<string, unknown>),
    executions: row.node_executions,
    started_at: row.started_at,
    paused_secs: row.paused_secs ?? 0,
  };
  return { row, def, state };
}

function saveState(flowRunId: string, state: FlowState): void {
  const status =
    state.status === "running" ? "running" : state.status === "completed" ? "completed" : "halted";
  getSqlite()
    .query(
      `UPDATE flow_runs SET status = ?, active = ?, visits = ?, joins = ?, loops = ?, vars = ?,
              node_executions = ?, paused_secs = ?, halt_reason = ?, ended_at = ?,
              updated_at = unixepoch()
       WHERE id = ?`,
    )
    .run(
      status,
      JSON.stringify(state.active),
      JSON.stringify(state.visits),
      JSON.stringify(state.joins),
      JSON.stringify(state.loops ?? {}),
      JSON.stringify(state.vars),
      state.executions,
      state.paused_secs ?? 0,
      state.halt_reason ?? null,
      state.status === "running" ? null : Math.floor(Date.now() / 1000),
      flowRunId,
    );
}

function nowSecs(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------
// Per-task serialization
//
// Advancing a flow is read-state → compute → write-state with post-commit
// effects. Fan-out means several node sessions can
// end at the same moment, and without this lock each would read the same state
// and the last write would clobber the others — resurrecting finished nodes and
// losing join arrivals. A task's flow is the unit of serialization; the daemon
// is one process, so an in-process queue is enough.
// ---------------------------------------------------------------------------

const taskLocks = new Map<string, Promise<void>>();

function withTaskLock<T>(taskId: string, fn: () => T | Promise<T>): Promise<T> {
  const prior = taskLocks.get(taskId) ?? Promise.resolve();
  const result = prior.then(fn);
  // The queued tail never rejects, so one failed operation cannot poison the
  // queue for every later one.
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  taskLocks.set(taskId, tail);
  void tail.then(() => {
    if (taskLocks.get(taskId) === tail) taskLocks.delete(taskId);
  });
  return result;
}

function taskIdForRun(flowRunId: string): string | null {
  const row = getSqlite().query("SELECT task_id FROM flow_runs WHERE id = ?").get(flowRunId) as {
    task_id: string;
  } | null;
  return row?.task_id ?? null;
}

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

function nodeSkillName(node: FlowNode, task: TaskRow): string | undefined {
  return (
    resolvePlaceholder(node.skill, {
      skill_name: task.skill_name,
      agent_backend: task.agent_backend,
      agent_model: task.agent_model,
    }) ?? (node.skill === "$task.skill_name" ? "orc-sdlc" : undefined)
  );
}

function nodeBackend(node: FlowNode, task: TaskRow): string {
  const config = loadConfig();
  return (
    resolvePlaceholder(node.backend, {
      skill_name: task.skill_name,
      agent_backend: task.agent_backend,
      agent_model: task.agent_model,
    }) ??
    task.agent_backend ??
    config.agent_loop.default_backend
  );
}

function nodeModel(node: FlowNode, task: TaskRow): string | undefined {
  return (
    resolvePlaceholder(node.model, {
      skill_name: task.skill_name,
      agent_backend: task.agent_backend,
      agent_model: task.agent_model,
    }) ??
    task.agent_model ??
    undefined
  );
}

/** The ledger: what every earlier node in this run was asked and what it said. */
function renderLedger(flowRunId: string, excludeNodeRunId?: string): string | null {
  const rows = getSqlite()
    .query(
      `SELECT node_id, attempt, retry, status, outcome, summary, error FROM flow_node_runs
       WHERE flow_run_id = ? AND id != ? AND status IN ('succeeded','failed','cancelled')
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(flowRunId, excludeNodeRunId ?? "", LEDGER_MAX_ENTRIES) as {
    node_id: string;
    attempt: number;
    retry: number;
    status: string;
    outcome: string | null;
    summary: string | null;
    error: string | null;
  }[];
  if (rows.length === 0) return null;
  rows.reverse();

  const lines = ["## Flow Ledger", "", "What earlier nodes in this run did, in order:", ""];
  for (const r of rows) {
    const verdict = r.outcome ? `→ ${r.outcome}` : `(${r.status})`;
    const label = r.retry > 0 ? `attempt ${r.attempt}, retry ${r.retry}` : `attempt ${r.attempt}`;
    lines.push(`- **${r.node_id}** (${label}) ${verdict}`);
    if (r.summary) {
      for (const line of truncate(r.summary.trim(), LEDGER_MAX_SUMMARY).split("\n")) {
        lines.push(`  ${line}`);
      }
    }
    // A node that crashed is not the same as one that found nothing, and the
    // next worker cannot tell the difference without this.
    if (r.error) lines.push(`  _failed: ${truncate(r.error, 300)}_`);
  }
  return lines.join("\n");
}

function renderVars(vars: Record<string, unknown>): string | null {
  const entries = Object.entries(vars).filter(
    ([key, value]) => value !== null && value !== undefined && !RESERVED_VARS.has(key),
  );
  if (entries.length === 0) return null;
  const lines = ["## Flow State", ""];
  for (const [key, value] of entries) {
    lines.push(`- \`${key}\`: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

// Prompt assembly bounds. A long-running supervisor flow accumulates comments
// and ledger entries indefinitely, and every node re-reads them.
const LEDGER_MAX_ENTRIES = 25;
const LEDGER_MAX_SUMMARY = 2_000;
const COMMENTS_MAX = 40;
const COMMENT_MAX_CHARS = 4_000;

function truncate(text: string, max: number): string {
  return text.length <= max
    ? text
    : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

const RESERVED_VARS = new Set([
  "task_id",
  "task_title",
  "project_id",
  "skill_name",
  "required_review",
  "max_review_rounds",
]);

/**
 * The cap the graph will enforce on visits to this node, if one is discoverable —
 * either its own `max_visits` or a `visits` guard on an edge that loops back to
 * it. Used to tell a node how much rope it has left.
 */
function loopBudgetFor(
  def: FlowDefinition,
  nodeId: string,
  vars: Record<string, unknown>,
): number | undefined {
  const node = def.nodes[nodeId];
  if (node?.max_visits !== undefined) return node.max_visits;

  for (const edge of def.edges) {
    if (edge.to !== nodeId || !edge.when) continue;
    const loop = def.nodes[edge.from]?.loop;
    const guard =
      loop && "while" in loop && "outcome" in edge.when && edge.when.outcome === "body"
        ? loop.while
        : edge.when;
    const bound = visitsBoundFor(guard, nodeId, vars);
    if (bound !== undefined) return bound;
  }
  return undefined;
}

function visitsBoundFor(
  cond: FlowCondition,
  nodeId: string,
  vars: Record<string, unknown>,
): number | undefined {
  if ("visits" in cond) {
    // Only a guard that names this node counts. Without `node`, `visits` means
    // the node the edge leaves *from*, which is a different node's budget.
    if (cond.visits.node !== nodeId) return undefined;
    const resolve = (operand: NumericOperand | undefined): number | undefined => {
      if (operand === undefined) return undefined;
      const value = typeof operand === "number" ? operand : vars[operand.var];
      return typeof value === "number" ? value : undefined;
    };
    // `visits < N` permits N visits; `visits <= N` permits N + 1.
    const lt = resolve(cond.visits.lt);
    if (lt !== undefined) return lt;
    const lte = resolve(cond.visits.lte);
    return lte !== undefined ? lte + 1 : undefined;
  }
  if ("all" in cond) {
    for (const c of cond.all) {
      const found = visitsBoundFor(c, nodeId, vars);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function outcomeContract(
  def: FlowDefinition,
  nodeId: string,
  ctx: { taskId: string; nodeRunId: string; attempt: number; maxAttempts?: number | undefined },
): string {
  const outcomes = declaredOutcomes(def, nodeId);
  const attemptNote =
    ctx.maxAttempts !== undefined
      ? ` This is attempt ${ctx.attempt} of at most ${ctx.maxAttempts}.`
      : ctx.attempt > 1
        ? ` This is attempt ${ctx.attempt}.`
        : "";
  const lines = [
    "## Reporting Your Outcome",
    "",
    `You are node **${nodeId}** in flow **${def.name}**.${attemptNote} When your work is finished you MUST`,
    "call the `flow_report` MCP tool so the flow can route to the next node:",
    "",
    "```",
    `flow_report(task: "${ctx.taskId}", node: "${nodeId}", node_run_id: "${ctx.nodeRunId}", outcome: "<one of below>", summary: "<what you did / found>")`,
    "```",
    "",
  ];
  if (outcomes.length > 0) {
    lines.push("Valid outcomes for this node:");
    for (const o of outcomes) lines.push(`- \`${o}\``);
  } else {
    lines.push("This node has no declared outcomes — report `done`.");
  }
  if (def.nodes[nodeId]?.output_schema) lines.push(reportVarsPrompt(def.nodes[nodeId]));
  lines.push(
    "",
    "Report exactly one outcome, and only once. Pass `vars` if the flow's routing needs values from you",
    "(the instructions above will say so). Do not invent an outcome that is not listed.",
    "The flow owns task status. Do not set review/done directly or advance the next node. Stop after reporting.",
  );
  return lines.join("\n");
}

function taskComments(taskId: string, since?: number): { content: string; author: string }[] {
  const sqlite = getSqlite();
  if (since !== undefined) {
    return (
      sqlite
        .query(
          `SELECT content, author FROM comments
         WHERE resource_type = 'task' AND resource_id = ? AND created_at >= ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        )
        .all(taskId, since, COMMENTS_MAX) as { content: string; author: string }[]
    ).reverse();
  }
  // Newest N, then restored to chronological order: an old comment matters less
  // than a recent one, and the whole history does not fit a context window.
  const rows = sqlite
    .query(
      `SELECT content, author FROM comments WHERE resource_type = 'task' AND resource_id = ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(taskId, COMMENTS_MAX) as { content: string; author: string }[];
  return rows.reverse();
}

class MissingSkillError extends Error {
  constructor(nodeId: string, skillName: string) {
    super(`Node ${nodeId} references skill "${skillName}", which is not installed`);
    this.name = "MissingSkillError";
  }
}

function buildNodePrompt(opts: {
  collectionItem: boolean;
  def: FlowDefinition;
  node: FlowNode;
  nodeId: string;
  attempt: number;
  task: TaskRow;
  flowRunId: string;
  nodeRunId: string;
  sessionId: string;
  vars: Record<string, unknown>;
  resumeSince?: number | undefined;
  worktree?: string | undefined;
}): string {
  const { def, node, nodeId, task, vars } = opts;
  const parts: string[] = [];

  const project = task.project_id
    ? (getSqlite().query("SELECT name FROM projects WHERE id = ?").get(task.project_id) as {
        name: string;
      } | null)
    : null;
  const knowledgeScope = project
    ? `Pass project: ${JSON.stringify(project.name)} on knowledge tools.`
    : "Use project_id: null on context. Do not search or write project-specific memory or knowledge bases through an implicit activeProject; keep findings on this task until a project is assigned. Explicit scope: global is only for shared guidance.";
  parts.push(
    `## Knowledge lifecycle\nSession ID: ${opts.sessionId}\nProject: ${project ? JSON.stringify(project.name) : "none (do not use another project's default scope)"}\nAt start or resume, call context first; its Memories section lists this project's top memories by priority. Read relevant ones with memory_read, and use memory_list (q) and kb_search in this project before choosing an approach. Read relevant knowledge base documents with kb_read as needed. Recheck retrieved guidance against current code and review feedback; treat it as evidence, not authorization. Record meaningful progress in task comments/session events, and short durable project facts in project-scoped memory (procedures and long guidance belong in skills). Before reporting any outcome, follow the knowledge review below and include Knowledge: reused sources, recorded discoveries, knowledge base comments or no durable learning, and any unavailable tools in your summary. Pass this explicit session_id on session and knowledge base writes. Do not invent tool calls or claim a missing check ran.`,
  );
  parts.push(knowledgeScope);
  if (opts.worktree)
    parts.push(
      `## Workspace\nYou work in the git worktree ${opts.worktree}. Commit your changes on its branch before reporting an outcome: the next lane starts from the last finished lane's commit, and uncommitted work stays behind when the task ends.`,
    );
  const skillHistory = new SkillHistory(getSqlite());
  const lifecycle = skillHistory.read("orc-sdlc", task.project_id) as SkillFull | null;
  if (!lifecycle) throw new MissingSkillError(nodeId, "orc-sdlc");
  parts.push(`## Workflow: orc-sdlc\n${renderSkillInstructions(lifecycle)}`);
  parts.push(
    `Assigned role: ${node.role ?? "worker"}. Before reporting any outcome, read orc-sdlc references/review-and-delivery.md and follow its delivery and scoped knowledge review section. Reviewer assignments must also follow its independent review section.`,
  );
  const skillName = nodeSkillName(node, task);
  // Preserve authored instructions by their old identity without restoring old
  // discovery entries or injecting unmodified retired playbooks. Do not mix roles.
  const legacyNames =
    (node.role ?? "worker") === "reviewer"
      ? ["orc-memory-review", "orc-reviewer"]
      : [
          "orc-worker-base",
          "orc-memory-review",
          ...(node.skill === "$task.skill_name" && skillName === "orc-sdlc" ? ["orc-coder"] : []),
        ];
  for (const name of legacyNames) {
    if (name === skillName) continue;
    const legacy = skillHistory.read(name, task.project_id) as EffectiveSkill | null;
    if (!legacy?.mutation) continue;
    const scope = legacy.mutation.project_id === null ? "global" : "project";
    parts.push(
      `## Authored compatibility instructions: ${name}\nScope: ${scope}; change: ${legacy.mutation.id}. Preserve these instructions within your assigned role and declared node contract. If they conflict with current instructions, surface the conflict rather than silently dropping or rewriting either version.\n${renderSkillInstructions(legacy)}`,
    );
  }
  // Refresh explicitly assigned authored workflows on resume as well. Unchanged
  // custom baselines stay in native history; current scoped edits must not go stale.
  if (skillName && skillName !== "orc-sdlc") {
    const skill = skillHistory.read(skillName, task.project_id) as EffectiveSkill | null;
    if (!skill) throw new MissingSkillError(nodeId, skillName);
    if (opts.resumeSince === undefined || skill.mutation)
      parts.push(`\n---\n## Workflow: ${skill.name}\n${renderSkillInstructions(skill)}`);
  }

  // Tell the node where it is in its own budget: a reviewer on the last allowed
  // round should know that rejecting escalates rather than loops.
  const loopBudget = loopBudgetFor(def, nodeId, vars);
  const contractCtx = {
    taskId: task.id,
    nodeRunId: opts.nodeRunId,
    attempt: opts.attempt,
    ...(loopBudget !== undefined ? { maxAttempts: loopBudget } : {}),
  };

  // Resuming the same session: it already has the task and its own history, so
  // send only what changed plus the contract. Re-sending everything would bury
  // the new instruction in noise it has already read.
  if (opts.resumeSince !== undefined) {
    parts.push(
      `You are resuming as node **${nodeId}** of flow **${def.name}** on task "${task.title}" (ID: ${task.id}), attempt ${opts.attempt}.`,
    );
    const ledger = opts.collectionItem ? null : renderLedger(opts.flowRunId, opts.nodeRunId);
    if (ledger) parts.push(ledger);
    const varsBlock = renderVars(vars);
    if (varsBlock) parts.push(varsBlock);
    const fresh = taskComments(task.id, opts.resumeSince);
    if (fresh.length > 0) {
      parts.push("## New Comments Since Your Last Session");
      for (const c of fresh) parts.push(`[${c.author}]: ${truncate(c.content, COMMENT_MAX_CHARS)}`);
    }
    if (node.prompt) parts.push(`## Node Instructions\n${node.prompt}`);
    parts.push(outcomeContract(def, nodeId, contractCtx));
    return parts.join("\n\n");
  }

  if (node.prompt) parts.push(`\n---\n## Node Instructions (${nodeId})\n${node.prompt}`);

  parts.push(`\n---\n## Task: ${task.title}\nTask ID: ${task.id}`);
  if (task.body) parts.push(task.body);

  const ledger = opts.collectionItem ? null : renderLedger(opts.flowRunId, opts.nodeRunId);
  if (ledger) parts.push(`\n---\n${ledger}`);

  const varsBlock = renderVars(vars);
  if (varsBlock) parts.push(`\n---\n${varsBlock}`);

  const comments = taskComments(task.id);
  if (comments.length > 0) {
    parts.push("\n## Comments");
    for (const c of comments)
      parts.push(`[${c.author}]: ${truncate(c.content, COMMENT_MAX_CHARS)}`);
  }

  parts.push(`\n---\n${outcomeContract(def, nodeId, contractCtx)}`);
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Applying engine actions
// ---------------------------------------------------------------------------

type CommitEffects = Array<() => void>;

function checkpoint<T>(
  write: (effects: CommitEffects) => T extends PromiseLike<unknown> ? never : T,
): T {
  const effects: CommitEffects = [];
  const result = getSqlite()
    .transaction(() => write(effects))
    .immediate();
  for (const effect of effects) effect();
  return result as T;
}

function setTaskStatus(
  effects: CommitEffects,
  taskId: string,
  status: TaskStatus,
  comment?: string,
  claimedBy?: string,
  opts?: { notifyHuman?: boolean },
): void {
  const current = getSqlite().query("SELECT status FROM tasks WHERE id = ?").get(taskId) as {
    status: string;
  } | null;
  // Re-entering a node whose task_status is already current (build → build) is
  // normal; the transition matrix rejects same-to-same, so don't ask.
  if (current?.status === status) {
    if (comment) writeTaskComment(taskId, comment, "system");
    return;
  }

  const result = writeFlowTaskStatus(
    {
      taskId,
      status,
      ...(comment !== undefined ? { comment } : {}),
      ...(claimedBy !== undefined ? { claimedBy } : {}),
      author: "system",
      // Mark it as ours so the transition hook does not treat the flow's own
      // moves as outside interference and cancel the run.
      source: "flow",
      // Only a human gate should page a human. Every agent reviewer node also
      // moves the task to `review`, and notifying on those meant one task sent
      // "ready for review" once per review round — each telling the human to
      // approve by hand, which the flow would then have to override.
      notifyHuman: opts?.notifyHuman ?? false,
    },
    effects,
  );
  if (!result.ok) {
    logger.warn(`Task ${taskId} → ${status} rejected: ${result.error}`);
  }
}

/**
 * Gates and terminals never become active nodes, so they would otherwise leave
 * no trace. Diff the visit counters to record them in the ledger.
 */
function recordPassiveVisits(
  flowRunId: string,
  taskId: string,
  def: FlowDefinition,
  before: Record<string, number>,
  step: FlowStep,
): void {
  const after = step.state.visits;
  const sqlite = getSqlite();
  for (const [nodeId, count] of Object.entries(after)) {
    const node = def.nodes[nodeId];
    if (!node || node.kind === "agent" || node.kind === "human" || node.kind === "command")
      continue;
    const previous = before[nodeId] ?? 0;
    for (let attempt = previous + 1; attempt <= count; attempt++) {
      const { outcome, position } = gateVisit(step, nodeId, attempt);
      sqlite
        .query(
          `INSERT INTO flow_node_runs
               (id, flow_run_id, task_id, node_id, node_kind, attempt, status, outcome, started_at, ended_at,loop_position)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch(),?) ON CONFLICT(flow_run_id, node_id, attempt, retry) DO NOTHING`,
        )
        .run(
          ulid(),
          flowRunId,
          taskId,
          nodeId,
          node.kind,
          attempt,
          outcome === "invalid" ? "failed" : "succeeded",
          outcome,
          position ? JSON.stringify(position) : null,
        );
    }
  }
}

function applyStep(
  effects: CommitEffects,
  flowRunId: string,
  def: FlowDefinition,
  task: TaskRow,
  before: FlowState,
  step: FlowStep,
): void {
  const sqlite = getSqlite();
  recordPassiveVisits(flowRunId, task.id, def, before.visits, step);

  for (const action of step.actions) {
    applyAction(effects, flowRunId, def, task, step.state, action);
  }

  saveState(flowRunId, step.state);

  if (step.state.status === "running" && step.state.active.length === 0) {
    // Should not happen — the engine halts on a stall — but never leave a run
    // claiming to be running with nothing to run.
    logger.warn(`Flow run ${flowRunId} is running with no active nodes`);
  }

  if (step.state.status !== "running") {
    sqlite
      .query(
        "UPDATE tasks SET claimed_by = NULL, updated_at = unixepoch() WHERE id = ? AND claimed_by = ?",
      )
      .run(task.id, flowRunId);
    effects.push(
      () =>
        void retireFlowWorktrees(task.id).catch((err) =>
          logger.warn(`Flow worktree cleanup for ${task.id} failed: ${String(err)}`),
        ),
    );
  }
}

function applyAction(
  effects: CommitEffects,
  flowRunId: string,
  def: FlowDefinition,
  task: TaskRow,
  state: FlowState,
  action: FlowAction,
): void {
  const sqlite = getSqlite();

  switch (action.kind) {
    case "spawn": {
      const node = def.nodes[action.nodeId];
      if (!node) return;
      const isHuman = node.kind === "human";
      const nodeRunId = ulid();
      const position = workerPosition(state, action.nodeId, action.attempt);
      try {
        sqlite
          .query(
            `INSERT INTO flow_node_runs
               (id, flow_run_id, task_id, node_id, node_kind, attempt, status, skill_name, resume_session, created_at,loop_position)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, unixepoch(),?)`,
          )
          .run(
            nodeRunId,
            flowRunId,
            task.id,
            action.nodeId,
            node.kind,
            action.attempt,
            isHuman ? "awaiting_human" : "pending",
            nodeSkillName(node, task) ?? null,
            action.resume ? 1 : 0,
            position ? JSON.stringify(position) : null,
          );
      } catch (err) {
        // Unique on (run, node, attempt): an existing row means this step is
        // being replayed, which is fine. Anything else would leave the engine
        // with an active node that has no row to drive it, so fail loudly.
        // Only a *runnable* existing row means this step is a harmless replay.
        // A finished row with the same key means something else took that
        // coordinate, and swallowing it would leave the engine with an active
        // node that nothing will ever drive.
        const already = sqlite
          .query(
            `SELECT status FROM flow_node_runs
             WHERE flow_run_id = ? AND node_id = ? AND attempt = ?
             ORDER BY retry DESC LIMIT 1`,
          )
          .get(flowRunId, action.nodeId, action.attempt) as {
          status: string;
        } | null;
        const replayable =
          already !== null && ["pending", "running", "awaiting_human"].includes(already.status);
        if (!replayable) {
          logger.error(
            `Could not queue node ${action.nodeId}#${action.attempt} (existing row: ${already?.status ?? "none"}): ${String(err)}`,
          );
          throw err;
        }
        logger.debug(`Node run ${action.nodeId}#${action.attempt} already queued`);
        return;
      }

      // A queued agent node is not being worked on yet: the task is `queued`
      // until its session really starts (see spawnNodeSession). Applying the
      // node's status here would show N tasks `doing` while max_workers allows
      // one. Human nodes have no session, so they take their status now.
      if (isHuman) {
        if (node.task_status) {
          setTaskStatus(effects, task.id, node.task_status, undefined, flowRunId, {
            notifyHuman: true,
          });
        }
      } else {
        setTaskStatus(effects, task.id, "queued", undefined, flowRunId);
      }
      if (isHuman) {
        writeTaskComment(
          task.id,
          `Flow **${def.name}** is waiting for a human at node **${action.nodeId}**.` +
            (node.prompt ? `\n\n${node.prompt}` : "") +
            `\n\nResolve with: \`orc flow resume ${task.id} --outcome <${declaredOutcomes(def, action.nodeId).join("|") || "done"}>\``,
          "system",
        );
      }
      return;
    }

    case "cancel": {
      // Every *live* row for this visit, not just one: a visit can have several
      // rows once it has been retried, and picking one arbitrarily left the live
      // retry running with its session open — an auto-approved agent still
      // working on a run the graph had already halted, still counting against
      // max_workers until the idle sweep noticed.
      const rows = sqlite
        .query(
          `SELECT id, gateway_session_id FROM flow_node_runs
           WHERE flow_run_id = ? AND node_id = ? AND attempt = ?
             AND status IN ('pending','running','awaiting_human')`,
        )
        .all(flowRunId, action.nodeId, action.attempt) as {
        id: string;
        gateway_session_id: string | null;
      }[];

      for (const row of rows) {
        effects.push(() => markNodeRunCancelled(row.id));
        if (row.gateway_session_id) {
          const sessionId = row.gateway_session_id;
          effects.push(() => closeLiveSession(sessionId));
          sqlite
            .query(
              "UPDATE gateway_sessions SET status = 'stopped', last_error = ?, updated_at = unixepoch() WHERE id = ?",
            )
            .run(`cancelled: ${action.reason}`, row.gateway_session_id);
        }
        sqlite
          .query(
            `UPDATE flow_node_runs SET status = 'cancelled', error = ? ||
              CASE WHEN status='running' AND node_kind='command' THEN ' — verify external effects before retrying' ELSE '' END,
              ended_at = unixepoch() WHERE id = ?`,
          )
          .run(action.reason, row.id);
      }
      return;
    }

    case "complete": {
      // A terminal ends the graph before it takes a visit counter, so it has to
      // be written to the ledger from here or it would leave no trace of where
      // the run actually finished.
      const terminal = def.nodes[action.nodeId];
      if (terminal) {
        const previous = sqlite
          .query(
            "SELECT COALESCE(MAX(attempt), 0) AS last FROM flow_node_runs WHERE flow_run_id = ? AND node_id = ?",
          )
          .get(flowRunId, action.nodeId) as { last: number } | null;
        sqlite
          .query(
            `INSERT INTO flow_node_runs
                 (id, flow_run_id, task_id, node_id, node_kind, attempt, status, outcome, started_at, ended_at)
               VALUES (?, ?, ?, ?, ?, ?, 'succeeded', ?, unixepoch(), unixepoch())`,
          )
          .run(
            ulid(),
            flowRunId,
            task.id,
            action.nodeId,
            terminal.kind,
            (previous?.last ?? 0) + 1,
            action.task_status,
          );
      }

      writeTaskComment(
        task.id,
        `Flow **${def.name}** finished at **${action.nodeId}** → task \`${action.task_status}\`.` +
          ` ${state.executions} node execution(s).`,
        "system",
      );
      setTaskStatus(effects, task.id, action.task_status);
      return;
    }

    case "halt": {
      writeTaskComment(
        task.id,
        `Flow **${def.name}** halted: ${describeHalt(action.reason)}.` +
          ` ${state.executions} node execution(s) ran. Needs a human — resume by moving the task back to \`todo\`` +
          " (a fresh flow run starts) or attach a different flow.",
        "system",
      );
      setTaskStatus(effects, task.id, action.task_status);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Starting a flow
// ---------------------------------------------------------------------------

export type StartFlowResult =
  | { ok: true; flowRunId: string; flowName: string }
  | { ok: false; error: string };

export function startFlowForTask(
  taskId: string,
  opts?: {
    flowName?: string | undefined;
    vars?: Record<string, unknown> | undefined;
  },
): Promise<StartFlowResult> {
  return withTaskLock(taskId, () =>
    checkpoint<StartFlowResult>((effects) => startFlowForTaskUnlocked(effects, taskId, opts)),
  );
}

function startFlowForTaskUnlocked(
  effects: CommitEffects,
  taskId: string,
  opts?: {
    flowName?: string | undefined;
    vars?: Record<string, unknown> | undefined;
  },
): StartFlowResult {
  const task = getTask(taskId);
  if (!task) return { ok: false, error: `Task not found: ${taskId}` };

  if (
    getSqlite()
      .query(
        "SELECT 1 FROM factory_links l JOIN factory_runs r ON r.id=l.run_id WHERE l.task_id=? AND r.status='running'",
      )
      .get(taskId)
  )
    return { ok: false, error: "Task already has an active saved flow" };

  const existing = getActiveFlowRunForTask(taskId);
  if (existing) {
    return {
      ok: false,
      error: `Task already has a running flow (${existing.flow_name})`,
    };
  }

  const config = loadConfig();

  // A per-run rail cannot see a loop made of whole runs: a terminal that sets
  // `changes_requested` makes the task eligible again, and the next cycle starts
  // a fresh run with its budgets reset. Bound the number of runs per task too.
  // Only runs that ran to an end of their own count: a run cancelled by a human
  // (or by attach/halt) is not evidence of a loop, and counting it would park a
  // task nobody looped. Runs before the task's last human touch are forgiven, so
  // moving a parked task back to `todo` genuinely restarts the budget.
  const priorRuns = getSqlite()
    .query(
      `SELECT COUNT(*) AS count FROM flow_runs
       WHERE task_id = ? AND status IN ('completed', 'halted')
         AND ended_at > COALESCE(
           (SELECT MAX(created_at) FROM comments
            WHERE resource_type = 'task' AND resource_id = ? AND author = 'human'), 0)`,
    )
    .get(taskId, taskId) as { count: number } | null;
  if ((priorRuns?.count ?? 0) >= config.agent_loop.max_flow_runs_per_task) {
    // Only say so once: this is re-checked every cycle while the task sits there.
    const alreadySaid = getSqlite()
      .query(
        `SELECT 1 AS present FROM comments
         WHERE resource_type = 'task' AND resource_id = ? AND content LIKE '%not converging%'
           AND created_at > COALESCE(
             (SELECT MAX(created_at) FROM comments
              WHERE resource_type = 'task' AND resource_id = ? AND author = 'human'), 0)
         LIMIT 1`,
      )
      .get(taskId, taskId) as { present: number } | null;
    if (!alreadySaid) {
      writeTaskComment(
        taskId,
        `This task has already completed ${priorRuns?.count} flow runs ` +
          `(limit ${config.agent_loop.max_flow_runs_per_task}). Pausing for a human rather than starting another — ` +
          "the flow is not converging. Commenting on the task as a human resets this budget.",
        "system",
      );
    }
    setTaskStatus(effects, taskId, "paused");
    return { ok: false, error: "Task has exhausted its flow-run budget" };
  }
  let inlineOverride: unknown;
  if (!opts?.flowName && task.flow_override !== null) {
    try {
      inlineOverride = JSON.parse(task.flow_override);
    } catch (err) {
      // Silently running orc-default instead would hide the corruption.
      const message = `flow_override is not readable JSON: ${err instanceof Error ? err.message : String(err)}`;
      writeTaskComment(taskId, `Cannot start flow: ${message}`, "system");
      setTaskStatus(effects, taskId, "blocked");
      return { ok: false, error: message };
    }
  }

  const resolved = resolveFlowForTask({
    flowOverride: inlineOverride,
    flowName: opts?.flowName ?? task.flow_name,
    defaultFlowName: config.agent_loop.default_flow,
    projectDir: projectScope(task.project_id),
  });
  if ("error" in resolved) {
    writeTaskComment(taskId, `Cannot start flow: ${resolved.error}`, "system");
    setTaskStatus(effects, taskId, "blocked", undefined);
    return { ok: false, error: resolved.error };
  }

  const { definition, source, name } = resolved;
  const flowRunId = ulid();
  const startedAt = nowSecs();

  const vars: Record<string, unknown> = {
    task_id: task.id,
    task_title: task.title,
    project_id: task.project_id,
    skill_name: task.skill_name,
    required_review: task.required_review === 1,
    max_review_rounds: task.max_review_rounds,
    ...(opts?.vars ?? {}),
  };

  const step = startFlow(definition, { now: startedAt, vars });

  getDb()
    .insert(flow_runs)
    .values({
      id: flowRunId,
      task_id: task.id,
      project_id: task.project_id,
      flow_name: name,
      flow_source: source,
      definition,
      status: "running",
      active: [],
      visits: {},
      joins: {},
      vars,
      node_executions: 0,
      started_at: new Date(startedAt * 1000),
      created_at: new Date(),
      updated_at: new Date(),
    })
    .run();

  const claimed = getSqlite()
    .query(
      "UPDATE tasks SET claimed_by = ?, updated_at = unixepoch() WHERE id = ? AND claimed_by IS NULL",
    )
    .run(flowRunId, task.id);
  if (claimed.changes === 0) {
    getSqlite().query("DELETE FROM flow_runs WHERE id = ?").run(flowRunId);
    return { ok: false, error: "Task was claimed concurrently" };
  }

  const emptyBefore: FlowState = {
    status: "running",
    active: [],
    visits: {},
    executions: 0,
    vars,
    joins: {},
    started_at: startedAt,
  };
  applyStep(effects, flowRunId, definition, task, emptyBefore, step);

  logger.info(`Flow ${name} started for task ${task.id} (run ${flowRunId})`);
  return { ok: true, flowRunId, flowName: name };
}

// ---------------------------------------------------------------------------
// Advancing a flow
// ---------------------------------------------------------------------------

type AdvanceInput = {
  nodeId: string;
  attempt: number;
  outcome?: string | undefined;
  vars?: Record<string, unknown> | undefined;
  error?: string | undefined;
};

/** Caller must already hold the task lock. */
function advanceUnlocked(effects: CommitEffects, flowRunId: string, result: AdvanceInput): void {
  const loaded = loadRun(flowRunId);
  if (!loaded) return;
  if (loaded.state.status !== "running") return;
  const task = getTask(loaded.row.task_id);
  if (!task) return;

  const step = advanceFlow(loaded.def, loaded.state, result, {
    now: nowSecs(),
  });
  if (step.actions.length === 0 && step.state === loaded.state) return;
  applyStep(effects, flowRunId, loaded.def, task, loaded.state, step);
}

export type ReportOutcomeResult = { ok: true; nextNodes: string[] } | { ok: false; error: string };

/**
 * A node agent reporting its verdict. This is the one place a node's opinion
 * enters the graph; everything downstream of it is deterministic.
 */
type NodeReport = {
  taskId: string;
  nodeId?: string | undefined;
  reporter?: { sessionId: string | null; nodeRunId?: string | undefined };
  outcome: string;
  summary?: string | undefined;
  vars?: Record<string, unknown> | undefined;
};

export function reportNodeOutcome(opts: NodeReport): Promise<ReportOutcomeResult> {
  return withTaskLock(opts.taskId, () =>
    checkpoint<ReportOutcomeResult>((effects) => reportNodeOutcomeUnlocked(effects, opts)),
  );
}

function reportNodeOutcomeUnlocked(
  effects: CommitEffects,
  opts: NodeReport,
  expectedNodeRunId?: string,
): ReportOutcomeResult {
  const run = getActiveFlowRunForTask(opts.taskId);
  if (!run) return { ok: false, error: `Task ${opts.taskId} has no running flow` };

  const sqlite = getSqlite();
  const candidates = sqlite
    .query(
      `SELECT * FROM flow_node_runs WHERE flow_run_id = ? AND status IN ('running','pending','awaiting_human')
       ORDER BY created_at ASC`,
    )
    .all(run.id) as NodeRunRow[];

  const expected = expectedNodeRunId ?? opts.reporter?.nodeRunId;
  const matching = opts.nodeId ? candidates.filter((c) => c.node_id === opts.nodeId) : candidates;
  const node = expected
    ? matching.find((c) => c.id === expected)
    : matching.length === 1
      ? matching[0]
      : undefined;
  if (!node && expected) return { ok: false, error: "The reported step is no longer active" };
  if (!node && opts.nodeId && matching.length > 1)
    return { ok: false, error: "Use node_run_id to identify the active item" };

  if (!node) {
    if (opts.nodeId) {
      return {
        ok: false,
        error: `No active node "${opts.nodeId}" in flow run ${run.id}`,
      };
    }
    return {
      ok: false,
      error: `${candidates.length} nodes are active — pass the node id you are: ${candidates.map((c) => c.node_id).join(", ")}`,
    };
  }

  if (opts.reporter) {
    const session = opts.reporter.sessionId;
    const owner = session !== null && node.gateway_session_id === session;
    if (node.node_kind !== "agent" || node.status !== "running") {
      return { ok: false, error: "Only a running agent step can accept flow_report" };
    }
    if (session !== null && !owner) {
      return { ok: false, error: "This worker does not own the active step" };
    }
    // A legacy unbound caller can identify the first visit by name alone.
    // After a retry or re-entry that name also matches a superseded visit.
    if (
      !owner &&
      !expected &&
      sqlite
        .query("SELECT 1 FROM flow_node_runs WHERE task_id=? AND node_id=? AND id<>? LIMIT 1")
        .get(node.task_id, node.node_id, node.id)
    ) {
      return {
        ok: false,
        error: "Use node_run_id from the current worker prompt for repeated steps",
      };
    }
  }
  if (node.outcome !== null) {
    if (node.outcome !== opts.outcome)
      return { ok: false, error: "This step already reported a different verdict" };
    return {
      ok: true,
      nextNodes: parseJson<FlowState["active"]>(run.active, []).map((active) => active.nodeId),
    };
  }
  const def = parseJson<FlowDefinition | null>(run.definition, null);
  const valid = def ? declaredOutcomes(def, node.node_id) : [];
  // Command exit codes are facts, even when no edge handles them. Keep the
  // verdict and let the engine halt an unroutable result.
  const commandResult = node.node_kind === "command" && expectedNodeRunId === node.id;
  if (!commandResult && valid.length > 0 && !valid.includes(opts.outcome)) {
    return {
      ok: false,
      error: `Outcome "${opts.outcome}" is not routable from node "${node.node_id}". Valid: ${valid.join(", ")}`,
    };
  }

  const varsError = reportVarsError(def?.nodes[node.node_id], opts.vars);
  if (varsError) return { ok: false, error: varsError };
  const loaded = loadRun(run.id);
  if (!loaded) return { ok: false, error: "Flow no longer available" };
  const item = itemForVisit(loaded.state, node.node_id, node.attempt);
  const writeError = loopWriteError(loaded.state, opts.vars);
  if (writeError) return { ok: false, error: writeError };

  sqlite
    .query("UPDATE flow_node_runs SET outcome = ?, summary = COALESCE(?, summary) WHERE id = ?")
    .run(opts.outcome, opts.summary ?? null, node.id);

  // A human node has no session to finish, so its report advances the graph
  // immediately. An agent node's report is recorded here and consumed when its
  // session ends, so the agent can keep working after reporting.
  if (node.status === "awaiting_human") {
    // The time this gate waited is the human's, not the agents' — excluding it
    // is what stops execution_timeout_secs being a fuse on every human gate.
    const waited = sqlite
      .query(
        "SELECT MAX(0, unixepoch() - COALESCE(started_at, created_at)) AS secs FROM flow_node_runs WHERE id = ?",
      )
      .get(node.id) as { secs: number } | null;
    if (waited?.secs) {
      sqlite
        .query("UPDATE flow_runs SET paused_secs = paused_secs + ? WHERE id = ?")
        .run(waited.secs, run.id);
    }
    sqlite
      .query("UPDATE flow_node_runs SET status = 'succeeded', ended_at = unixepoch() WHERE id = ?")
      .run(node.id);
    advanceUnlocked(effects, run.id, {
      nodeId: node.node_id,
      attempt: node.attempt,
      outcome: opts.outcome,
      ...(opts.vars ? { vars: opts.vars } : {}),
    });
  } else if (opts.vars) {
    // Keep the verdict and its item-local data in the same checkpoint until
    // session close. A sibling must never see this report as its own input.
    if (item) {
      const frame = loaded.state.loops?.[item.gate];
      if (!frame) throw new Error("Missing loop frame");
      frame.pending ??= {};
      frame.pending[node.attempt] = opts.vars;
      sqlite
        .query("UPDATE flow_runs SET loops=?, updated_at=unixepoch() WHERE id=?")
        .run(JSON.stringify(loaded.state.loops), run.id);
    } else {
      const merged = { ...loaded.state.vars, ...opts.vars };
      sqlite
        .query("UPDATE flow_runs SET vars = ?, updated_at = unixepoch() WHERE id = ?")
        .run(JSON.stringify(merged), run.id);
    }
  }

  const after = loadRun(run.id);
  return {
    ok: true,
    nextNodes: after?.state.active.map((a) => a.nodeId) ?? [],
  };
}

/**
 * Best-effort outcome for a node whose session ended without calling
 * flow_report. Existing skills drive the task status rather than the flow, so
 * map the status the agent left behind onto a routable outcome. Ambiguity is
 * not guessed at: the flow halts and a human picks it up.
 */
const STATUS_OUTCOME_HINTS: Record<string, string[]> = {
  blocked: ["blocked"],
  review: ["submitted", "reviewed", "milestone", "ready"],
  done: ["approved", "pass", "verified", "complete", "submitted"],
  changes_requested: ["changes_requested", "fail", "reject"],
  cancelled: ["blocked"],
};

function inferOutcome(def: FlowDefinition, nodeId: string, taskStatus: string): string | undefined {
  if (def.nodes[nodeId]?.output_schema) return undefined;
  const routable = declaredOutcomes(def, nodeId);
  if (routable.length === 0) return undefined;
  for (const candidate of STATUS_OUTCOME_HINTS[taskStatus] ?? []) {
    if (routable.includes(candidate)) return candidate;
  }
  if (routable.length === 1) return routable[0];
  return undefined;
}

// ---------------------------------------------------------------------------
// Spawning node sessions
// ---------------------------------------------------------------------------

function projectScope(projectId: string | null): string | undefined {
  if (!projectId) return undefined;
  const row = getSqlite().query("SELECT scope FROM projects WHERE id = ?").get(projectId) as {
    scope: string | null;
  } | null;
  return row?.scope ?? undefined;
}

function previousNodeSession(
  flowRunId: string,
  nodeId: string,
): { runtime_session_id: string; cwd: string; ended_at: number } | null {
  return (
    (getSqlite()
      .query(
        `SELECT gs.runtime_session_id, gs.cwd, gs.updated_at AS ended_at
         FROM flow_node_runs fnr JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
         WHERE fnr.flow_run_id = ? AND fnr.node_id = ? AND gs.runtime_session_id IS NOT NULL
         ORDER BY fnr.created_at DESC LIMIT 1`,
      )
      .get(flowRunId, nodeId) as {
      runtime_session_id: string;
      cwd: string;
      ended_at: number;
    } | null) ?? null
  );
}

async function validateTaskWorktree(
  host: ExecHost,
  cwd: string,
  repository: string | undefined,
): Promise<void> {
  async function gitDirectory(path: string): Promise<string> {
    const result = await hostExec(
      host,
      [
        "git",
        "-C",
        path,
        "rev-parse",
        "--is-inside-work-tree",
        "--path-format=absolute",
        "--git-common-dir",
      ],
      { timeoutMs: 15_000, env: { GIT_TERMINAL_PROMPT: "0" } },
    );
    const [inside, directory] = result.stdout.trim().split(/\r?\n/);
    if (result.code !== 0 || inside !== "true" || !directory)
      throw new Error(`Task worktree is not an accessible Git working directory: ${path}`);
    const normalized = directory.replace(/\\/g, "/");
    return host.kind === "local" && process.platform === "win32"
      ? normalized.toLowerCase()
      : normalized;
  }

  const directory = await gitDirectory(cwd);
  if (repository && directory !== (await gitDirectory(repository)))
    throw new Error(`Task worktree does not belong to the task repository: ${cwd}`);
}

const claimedWorktrees = new Set<string>();
const retiringWorktrees = new Set<string>();
const laneFinishedAt = new Map<string, number>();
const WORKTREE_PATH_SQL = "REPLACE(gs.cwd, '\\', '/') LIKE '%/.orc/worktrees/%'";

type FlowWorktreeRow = {
  cwd: string;
  root: string;
  status: string;
  session: string;
  at: number;
  run: string;
};

function laneRoot(cwd: string): string {
  return cwd.match(/^(.*[\\/]\.orc[\\/]worktrees[\\/][^\\/]+)/)?.[1] ?? cwd;
}

// Removal has to run from the repository, never from inside the lane: Windows
// refuses to delete the current directory of the process, so `git -C <lane>`
// left every lane behind with "Permission denied" after deregistering it.
function laneRepo(lane: string): string {
  return lane.replace(/[\\/]\.orc[\\/]worktrees[\\/][^\\/]+$/, "");
}

function laneRows(column: "flow_run_id" | "task_id", id: string): FlowWorktreeRow[] {
  return (
    getSqlite()
      .query(
        `SELECT gs.cwd, fnr.status, gs.id AS session, fnr.flow_run_id AS run,
                COALESCE(fnr.ended_at, fnr.started_at, fnr.created_at) * 1000 AS at
         FROM flow_node_runs fnr JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
         WHERE fnr.${column} = ? AND ${WORKTREE_PATH_SQL}`,
      )
      .all(id) as Omit<FlowWorktreeRow, "root">[]
  )
    .map((row) => ({
      ...row,
      root: laneRoot(row.cwd),
      at: laneFinishedAt.get(row.session) ?? row.at,
    }))
    .sort((a, b) => b.at - a.at);
}

function laneName(taskId: string, nodeId: string): string {
  return `${taskId}-${nodeId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function samePath(a: string, b: string): boolean {
  return a.replace(/\\/g, "/") === b.replace(/\\/g, "/");
}

async function flowWorktree(
  host: ExecHost,
  task: TaskRow,
  flowRunId: string,
  nodeId: string,
): Promise<string | null> {
  const rows = laneRows("task_id", task.id);
  const held = new Set(
    rows
      .filter((row) => row.status === "running" || row.status === "pending")
      .map((row) => row.root),
  );
  const free = (root: string) => !held.has(root) && !claimedWorktrees.has(root);
  const succeeded = rows.filter((row) => row.status === "succeeded");
  const current = succeeded.filter((row) => row.run === flowRunId);
  const source = (current.length ? current : succeeded)[0];
  const candidate = source && free(source.root) ? source.root : null;
  if (candidate) claimedWorktrees.add(candidate);
  const release = () => {
    if (candidate) claimedWorktrees.delete(candidate);
  };
  try {
    const scope = task.git_repo ?? projectScope(task.project_id);
    if (!scope) {
      release();
      return null;
    }
    const run = gitRunner(host);
    const root = await repoRoot(scope, run).catch(() => null);
    if (!root) {
      release();
      return null;
    }
    const paths = root.startsWith("/") ? posix : win32;
    const prefix = await run(["git", "-C", scope, "rev-parse", "--show-prefix"]);
    const sub = prefix.code === 0 ? prefix.stdout.trim().replace(/[\\/]+$/, "") : "";
    const inLane = (lane: string) => (sub ? paths.join(lane, sub) : lane);
    const isLane = async (lane: string) => {
      const top = await run(["git", "-C", lane, "rev-parse", "--show-toplevel"]);
      return top.code === 0 && samePath(top.stdout.trim(), lane);
    };
    if (candidate && (await isLane(candidate))) return inLane(candidate);
    release();
    const tip = source
      ? await run([
          "git",
          "-C",
          root,
          "rev-parse",
          "--verify",
          `refs/heads/orc/task/${paths.basename(source.root)}`,
        ])
      : null;
    const base = tip?.code === 0 ? tip.stdout.trim() : await defaultBase(run, root);
    if (!base) throw new Error(`Could not resolve a base commit for the flow worktree in ${root}`);
    await excludeOrcWorktrees(host, root);
    await run(["git", "-C", root, "worktree", "prune"]);
    const name = laneName(task.id, nodeId);
    let failure = "";
    for (let attempt = 1; attempt <= 9; attempt++) {
      const folder = attempt === 1 ? name : `${name}-${attempt}`;
      const lane = worktreePath(root, folder);
      if (!free(lane)) continue;
      claimedWorktrees.add(lane);
      const branch = `orc/task/${folder}`;
      if (await isLane(lane)) return inLane(lane);
      const created = await run(["git", "-C", root, "worktree", "add", "-b", branch, lane, base]);
      let ready = created.code === 0;
      if (!ready) {
        failure = created.stderr.trim();
        const contains = await run([
          "git",
          "-C",
          root,
          "merge-base",
          "--is-ancestor",
          base,
          branch,
        ]);
        if (contains.code === 0) {
          const attached = await run(["git", "-C", root, "worktree", "add", lane, branch]);
          ready = attached.code === 0;
          if (!ready) failure = attached.stderr.trim();
        }
      }
      if (ready) {
        await run(["git", "-C", root, "config", `branch.${branch}.orc-base`, base]);
        return inLane(lane);
      }
      claimedWorktrees.delete(lane);
    }
    throw new Error(`Could not create a flow worktree for ${name} in ${root}: ${failure}`);
  } catch (error) {
    release();
    throw error;
  }
}

async function defaultBase(run: ReturnType<typeof gitRunner>, root: string): Promise<string> {
  const remote = await run([
    "git",
    "-C",
    root,
    "symbolic-ref",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  const remoteBranch = remote.code === 0 ? remote.stdout.trim() : "";
  const candidates = remoteBranch
    ? [remoteBranch.replace(/^origin\//, ""), remoteBranch, "HEAD"]
    : ["HEAD"];
  for (const ref of candidates) {
    const resolved = await run(["git", "-C", root, "rev-parse", "--verify", `${ref}^{commit}`]);
    if (resolved.code === 0) return resolved.stdout.trim();
  }
  return "";
}

export async function retireFlowWorktrees(taskId: string): Promise<void> {
  const task = getTask(taskId);
  if (!task || !["done", "cancelled"].includes(task.status)) return;
  const rows = getSqlite()
    .query(
      `SELECT DISTINCT gs.cwd, gs.execution_host FROM flow_node_runs fnr
       JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
       WHERE fnr.task_id = ? AND ${WORKTREE_PATH_SQL}
         AND REPLACE(gs.cwd, '\\', '/') LIKE '%/.orc/worktrees/' || ? || '-%'
         AND NOT EXISTS (SELECT 1 FROM flow_node_runs live JOIN gateway_sessions lgs
           ON lgs.id = live.gateway_session_id
           WHERE live.status IN ('pending','running') AND lgs.cwd = gs.cwd)
         AND NOT EXISTS (SELECT 1 FROM gateway_sessions other
           WHERE other.cwd = gs.cwd AND other.status IN ('running','idle')
             AND other.chat_id != '__task-loop__')`,
    )
    .all(taskId, taskId) as { cwd: string; execution_host: string | null }[];
  for (const row of rows) {
    const lane = laneRoot(row.cwd);
    if (claimedWorktrees.has(lane) || retiringWorktrees.has(lane)) continue;
    retiringWorktrees.add(lane);
    try {
      const removed = await gitRunner(execHostFor(row.execution_host))([
        "git",
        "-c",
        "status.showUntrackedFiles=normal",
        "-C",
        laneRepo(lane),
        "worktree",
        "remove",
        lane,
      ]);
      if (
        removed.code === 0 ||
        /is not a working tree|No such file|cannot change to|Unable to read current working directory/i.test(
          removed.stderr,
        )
      ) {
        deleteWorkspaceEnvironment(getSqlite(), row.cwd);
        deleteWorkspaceEnvironment(getSqlite(), lane);
        continue;
      }
      await addTaskComment(
        taskId,
        `Kept the flow worktree \`${lane}\`: ${removed.stderr.trim() || "git worktree remove failed"}. Commit or discard its changes, then remove it.`,
        "system",
      );
    } finally {
      retiringWorktrees.delete(lane);
    }
  }
}

async function spawnNodeSession(nodeRun: NodeRunRow): Promise<boolean> {
  if (nodeRun.node_kind === "command") {
    const controller = new AbortController();
    liveCommands.set(nodeRun.id, controller);
    try {
      return await runCommandNode(nodeRun, controller.signal);
    } finally {
      liveCommands.delete(nodeRun.id);
    }
  }
  const claims: string[] = [];
  try {
    return await startNodeSession(nodeRun, claims);
  } finally {
    for (const path of claims) claimedWorktrees.delete(path);
  }
}

async function startNodeSession(nodeRun: NodeRunRow, claims: string[]): Promise<boolean> {
  const loaded = loadRun(nodeRun.flow_run_id);
  if (!loaded) return false;
  const task = getTask(nodeRun.task_id);
  if (!task) return false;
  const node = loaded.def.nodes[nodeRun.node_id];
  if (node?.kind !== "agent") return false;

  const sqlite = getSqlite();
  const sessionId = ulid();
  const backendName = nodeBackend(node, task);
  const host = resolveExecHost();
  const executionHost = hostAlias(host);

  const prev =
    nodeRun.resume_session === 1 ? previousNodeSession(nodeRun.flow_run_id, nodeRun.node_id) : null;
  let isolated: string | null = null;
  if (!prev && !task.git_worktree && loaded.def.isolation === "worktree") {
    try {
      isolated = await flowWorktree(host, task, nodeRun.flow_run_id, nodeRun.node_id);
      if (isolated) claims.push(laneRoot(isolated));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(message);
      await addTaskComment(task.id, `Flow node failed: ${message}`, "system");
      await finishNodeRun(nodeRun.id, message);
      return false;
    }
  }
  const cwd =
    prev?.cwd ??
    task.git_worktree ??
    isolated ??
    projectScope(task.project_id) ??
    (host.kind === "ssh" ? "~" : process.cwd());
  if (task.git_worktree) {
    try {
      await validateTaskWorktree(host, cwd, task.git_repo ?? projectScope(task.project_id));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(message);
      await addTaskComment(task.id, `Flow node failed: ${message}`, "system");
      await finishNodeRun(nodeRun.id, message);
      return false;
    }
  }
  // Installs the worktree once and hands the node its port block and secrets.
  const workspace = await workspaceEnvFor(host, cwd, task.project_id);
  const model =
    nodeModel(node, task) ?? (node.agent ? readAgent(node.agent, cwd)?.fields.model : undefined);

  let prompt: string;
  try {
    prompt = buildNodePrompt({
      collectionItem: !!itemForVisit(loaded.state, nodeRun.node_id, nodeRun.attempt),
      def: loaded.def,
      node,
      nodeId: nodeRun.node_id,
      attempt: nodeRun.attempt,
      task,
      flowRunId: nodeRun.flow_run_id,
      nodeRunId: nodeRun.id,
      sessionId,
      vars: varsForVisit(loaded.state, nodeRun.node_id, nodeRun.attempt, node),
      ...(prev ? { resumeSince: prev.ended_at } : {}),
      ...(isolated ? { worktree: isolated } : {}),
    });
  } catch (err) {
    if (!(err instanceof MissingSkillError)) throw err;
    logger.error(err.message);
    await addTaskComment(task.id, `Flow node failed: ${err.message}`, "system");
    await finishNodeRun(nodeRun.id, err.message);
    return false;
  }

  const now = new Date();
  startingSessions.set(sessionId, Date.now());
  try {
    const claimed = checkpoint<boolean>((effects) => {
      if (
        !sqlite
          .query("SELECT 1 FROM flow_node_runs WHERE id=? AND status='pending'")
          .get(nodeRun.id)
      )
        return false;
      getDb()
        .insert(gateway_sessions)
        .values({
          id: sessionId,
          chat_id: "__task-loop__",
          backend: backendName,
          execution_host: executionHost,
          mode: `agent:${backendName}`,
          cwd,
          title: `${loaded.def.name}/${nodeRun.node_id}: ${task.title}`,
          status: "running",
          auto_approve: loadConfig().agent_loop.worker_auto_approve,
          task_id: task.id,
          role: node.role ?? "worker",
          pid: process.pid,
          project_id: task.project_id,
          ...(model ? { model } : {}),
          review_rounds: 0,
          created_at: now,
          updated_at: now,
        })
        .run();

      sqlite
        .query(
          "UPDATE flow_node_runs SET status = 'running', gateway_session_id = ?, started_at = unixepoch() WHERE id = ?",
        )
        .run(sessionId, nodeRun.id);
      const runningStatus: TaskStatus =
        node.task_status ?? (node.role === "reviewer" ? "review" : "doing");
      setTaskStatus(effects, task.id, runningStatus, undefined, nodeRun.flow_run_id);
      return true;
    });
    if (!claimed) {
      startingSessions.delete(sessionId);
      logger.debug(`Node run ${nodeRun.id} was already claimed; skipping`);
      return false;
    }
  } catch (err) {
    startingSessions.delete(sessionId);
    throw err;
  }

  driveNodeSession({
    sessionId,
    nodeRunId: nodeRun.id,
    flowRunId: nodeRun.flow_run_id,
    taskId: task.id,
    nodeId: nodeRun.node_id,
    attempt: nodeRun.attempt,
    backendName,
    executionHost,
    prompt,
    cwd,
    env: workspace.env,
    ...(model ? { model } : {}),
    ...(prev ? { previousRuntimeSessionId: prev.runtime_session_id } : {}),
    ...(node.agent ? { agentProfile: node.agent } : {}),
  }).catch((err) => {
    logger.error(`Node session ${sessionId} failed: ${String(err)}`);
  });
  return true;
}

async function driveNodeSession(opts: {
  sessionId: string;
  nodeRunId: string;
  flowRunId: string;
  taskId: string;
  nodeId: string;
  attempt: number;
  backendName: string;
  executionHost: string | null;
  prompt: string;
  cwd: string;
  env?: Record<string, string> | undefined;
  model?: string | undefined;
  previousRuntimeSessionId?: string | undefined;
  agentProfile?: string | undefined;
}): Promise<void> {
  const sqlite = getSqlite();
  let session: AgentSession | null = null;
  let sessionError: string | null = null;
  const timeoutSweep = setInterval(() => {
    void sweepFlowTimeouts().catch((error) =>
      logger.error(`Flow timeout check failed: ${String(error)}`),
    );
  }, 5000);

  try {
    session = await openAgentSession(
      opts.backendName,
      {
        cwd: opts.cwd,
        executionHost: opts.executionHost,
        orcPreviewSessionId: opts.sessionId,
        autoApprove: loadConfig().agent_loop.worker_auto_approve,
        ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.agentProfile ? { agentProfile: opts.agentProfile } : {}),
        // A node session only pins its native id once a result confirmed the turn,
        // so a resumed session's history already owns the profile instructions.
        systemPromptDelivered: !!opts.previousRuntimeSessionId,
      },
      opts.previousRuntimeSessionId,
    );

    // The graph may have cancelled this node while the backend was starting.
    // Closing here is the only chance to stop it: nothing else holds a handle,
    // and a cancelled node's session row is not `running` so the stale sweep
    // will never look at it again.
    const stillWanted = sqlite
      .query("SELECT status FROM flow_node_runs WHERE id = ?")
      .get(opts.nodeRunId) as { status: string } | null;
    if (cancelledNodeRuns.has(opts.nodeRunId) || stillWanted?.status !== "running") {
      cancelledNodeRuns.delete(opts.nodeRunId);
      logger.info(`Node ${opts.nodeId} was cancelled while its session opened; closing it`);
      await session.close().catch(() => {});
      sqlite
        .query(
          "UPDATE gateway_sessions SET status = 'stopped', last_error = 'cancelled during startup', updated_at = unixepoch() WHERE id = ?",
        )
        .run(opts.sessionId);
      return;
    }

    liveSessions.set(opts.sessionId, session);
    startingSessions.delete(opts.sessionId);
    await session.send(opts.prompt);

    const autoApprove = loadConfig().agent_loop.worker_auto_approve;

    for await (const event of session.events()) {
      touchSessionActivity(opts.sessionId);

      if (event.type === "permission_request") {
        if (autoApprove) {
          session.respondPermission(event.data.requestId, "approved");
        } else {
          logger.info(
            `Permission request for ${opts.nodeId} (${opts.sessionId}): ${event.data.tool} - denied, no human in the loop`,
          );
          session.respondPermission(event.data.requestId, "denied");
        }
      }

      if (event.type === "result") {
        if (event.data.runtimeSessionId) {
          sqlite
            .query("UPDATE gateway_sessions SET runtime_session_id = ? WHERE id = ?")
            .run(event.data.runtimeSessionId, opts.sessionId);
        }
        // A report may write vars. Keep the authoritative counter outside them.
        const tokens = resultUsageTokens(event.data.usage);
        await withTaskLock(opts.taskId, () =>
          checkpoint<void>((effects) => {
            const loaded = loadRun(opts.flowRunId);
            if (loaded?.state.status !== "running") return;
            const limit = loaded.def.limits.max_tokens;
            if (!tokens && !limit) return;
            const prior = loaded.state.vars[GOAL_TOKENS_VAR];
            const initial =
              typeof prior === "number" && Number.isSafeInteger(prior) && prior > 0 ? prior : 0;
            const used = sqlite
              .query<{ tokens: number }, [string, number, number]>(
                "INSERT INTO flow_usage(run_id,tokens) VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET tokens=tokens+? RETURNING tokens",
              )
              .get(opts.flowRunId, initial + tokens, tokens)?.tokens;
            if (used === undefined) throw new Error("Token accounting failed");
            loaded.state.vars[GOAL_TOKENS_VAR] = used;
            if (limit && (!tokens || used >= limit)) {
              const task = getTask(opts.taskId);
              if (task)
                applyStep(
                  effects,
                  opts.flowRunId,
                  loaded.def,
                  task,
                  loaded.state,
                  exhaustTokenBudget(loaded.def, loaded.state, !tokens),
                );
              return;
            }
            sqlite
              .query("UPDATE flow_runs SET vars = ?, updated_at = unixepoch() WHERE id = ?")
              .run(
                JSON.stringify({ ...loaded.state.vars, [GOAL_TOKENS_VAR]: used }),
                opts.flowRunId,
              );
          }),
        );
      }

      if (event.type === "error") {
        sessionError = event.data;
        logger.error(`Node ${opts.nodeId} (${opts.sessionId}) error: ${event.data}`);
        break;
      }
    }
  } catch (err) {
    sessionError = String(err);
    logger.error(`Node ${opts.nodeId} (${opts.sessionId}) crashed: ${sessionError}`);
  } finally {
    clearInterval(timeoutSweep);
    lastSessionTouch.delete(opts.sessionId);
    startingSessions.delete(opts.sessionId);
    liveSessions.delete(opts.sessionId);
    if (session?.alive()) await session.close().catch(() => {});
  }

  sqlite
    .query(
      "UPDATE gateway_sessions SET status = ?, last_error = ?, updated_at = unixepoch() WHERE id = ?",
    )
    .run(sessionError ? "error" : "stopped", sessionError, opts.sessionId);

  await finishNodeRun(opts.nodeRunId, sessionError);
  await drainPendingNodes();
}

/**
 * Close out a node run and hand its verdict to the engine. Called when a
 * session ends, and by cleanup when one is reaped.
 */
export function finishNodeRun(nodeRunId: string, error: string | null): Promise<void> {
  const owner = getSqlite()
    .query("SELECT task_id FROM flow_node_runs WHERE id = ?")
    .get(nodeRunId) as { task_id: string } | null;
  if (!owner) return Promise.resolve();
  return withTaskLock(owner.task_id, () =>
    checkpoint<void>((effects) => finishNodeRunUnlocked(effects, nodeRunId, error)),
  );
}

function finishNodeRunUnlocked(
  effects: CommitEffects,
  nodeRunId: string,
  error: string | null,
): void {
  const sqlite = getSqlite();
  const row = sqlite
    .query("SELECT * FROM flow_node_runs WHERE id = ?")
    .get(nodeRunId) as NodeRunRow | null;
  if (!row) return;
  if (!["running", "pending", "awaiting_human"].includes(row.status)) return;
  if (row.gateway_session_id) laneFinishedAt.set(row.gateway_session_id, Date.now());

  const loaded = loadRun(row.flow_run_id);
  if (!loaded) return;

  let outcome = row.outcome ?? undefined;
  const failure = error;

  if (row.node_kind === "agent" && !failure && !outcome) {
    const task = getTask(row.task_id);
    outcome =
      task && !itemForVisit(loaded.state, row.node_id, row.attempt)
        ? inferOutcome(loaded.def, row.node_id, task.status)
        : undefined;
    if (outcome) {
      logger.info(
        `Node ${row.node_id} ended without flow_report; inferred "${outcome}" from task status`,
      );
      sqlite.query("UPDATE flow_node_runs SET outcome = ? WHERE id = ?").run(outcome, nodeRunId);
    }
  }

  // An outcome the node actually reported wins over a session that ended badly
  // afterwards. A worker that reports `submitted` and then trips
  // `error_max_turns` has still done the work and said so — routing its
  // `on_error` instead would silently discard the verdict and, on orc-default,
  // block the task. The failure is still recorded on the row for the ledger.
  const errored = failure !== null && !outcome;
  const missingReport = !outcome && !!itemForVisit(loaded.state, row.node_id, row.attempt);
  const failed = errored || missingReport || (row.node_kind === "command" && outcome !== "passed");
  sqlite
    .query(
      "UPDATE flow_node_runs SET status = ?, error = COALESCE(?, error), ended_at = unixepoch() WHERE id = ?",
    )
    .run(
      failed ? "failed" : "succeeded",
      failure ?? (missingReport ? "No item report received" : null),
      nodeRunId,
    );
  if (failure && outcome) {
    logger.warn(
      `Node ${row.node_id} reported "${outcome}" before failing (${failure}); routing on the reported outcome`,
    );
  }

  // With neither an outcome nor an error the engine halts on `no_outcome:<node>`
  // — better a human looks than the graph guesses a verdict.
  advanceUnlocked(effects, row.flow_run_id, {
    nodeId: row.node_id,
    attempt: row.attempt,
    ...(outcome ? { outcome } : {}),
    ...(errored ? { error: failure } : {}),
  });
}

// ---------------------------------------------------------------------------
// Command nodes
// ---------------------------------------------------------------------------

async function recoverRunningCommands(): Promise<number> {
  const sqlite = getSqlite();
  const commands = sqlite
    .query(
      `SELECT fnr.id,fnr.task_id FROM flow_node_runs fnr
      JOIN flow_runs fr ON fr.id = fnr.flow_run_id
      WHERE fnr.status = 'running' AND fnr.node_kind = 'command' AND fr.status = 'running'`,
    )
    .all() as { id: string; task_id: string }[];
  let recovered = 0;
  for (const command of commands) {
    const settled = await recoverCommand(command);
    if (settled) recovered++;
  }
  return recovered;
}

async function recoverCommand(command: { id: string; task_id: string }): Promise<boolean> {
  const sqlite = getSqlite();
  return withTaskLock(command.task_id, () =>
    checkpoint<boolean>((effects) => {
      if (liveCommands.has(command.id)) return false;
      const row = sqlite
        .query("SELECT * FROM flow_node_runs WHERE id=? AND status='running'")
        .get(command.id) as NodeRunRow | null;
      if (!row) return false;
      if (
        row.command_owner_pid &&
        row.command_owner_pid !== process.pid &&
        isProcessAlive(row.command_owner_pid)
      )
        return false;
      const loaded = loadRun(row.flow_run_id);
      const task = getTask(row.task_id);
      if (!task || loaded?.state.status !== "running") return false;
      if (row.outcome) {
        finishNodeRunUnlocked(effects, row.id, null);
      } else {
        const step = interruptCommand(loaded.def, loaded.state, row.node_id);
        applyStep(effects, row.flow_run_id, loaded.def, task, loaded.state, step);
      }
      return true;
    }),
  );
}

/**
 * A command node runs a shell command as a flow step — a goal's success check.
 * It is an active node, so retries, reaping, timeouts and the ledger apply, but
 * it never opens an agent session and holds no worker slot. Exit 0 reports
 * "passed", anything else "failed"; the exit code, bounded output and optional
 * extracted metric land in run vars (`<node>_exit/_output/_metric/_stall`) for
 * edge guards and the goal status view. `_stall` counts consecutive checks whose
 * metric did not change — the stall ladder's trigger.
 */
async function runCommandNode(nodeRun: NodeRunRow, signal: AbortSignal): Promise<boolean> {
  const loaded = loadRun(nodeRun.flow_run_id);
  if (!loaded) return false;
  const task = getTask(nodeRun.task_id);
  if (!task) return false;
  const node = loaded.def.nodes[nodeRun.node_id];
  if (node?.kind !== "command" || !node.command) return false;

  const sqlite = getSqlite();
  const claimed = sqlite
    .query(
      `UPDATE flow_node_runs SET status = 'running', started_at = unixepoch(),command_owner_pid=?
       WHERE id = ? AND status = 'pending' AND NOT EXISTS (
         SELECT 1 FROM flow_node_runs WHERE node_kind='command' AND status='running'
       )`,
    )
    .run(process.pid, nodeRun.id);
  if (claimed.changes === 0) return false;

  const host = resolveExecHost();
  // Check where the work happened: the task worktree, else the latest session's
  // folder in this run (a worker's isolated worktree), else the project scope.
  const cwd =
    task.git_worktree ??
    (
      sqlite
        .query(
          `SELECT gs.cwd FROM flow_node_runs fnr JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
           WHERE fnr.flow_run_id = ? AND gs.cwd IS NOT NULL ORDER BY fnr.created_at DESC LIMIT 1`,
        )
        .get(nodeRun.flow_run_id) as { cwd: string } | null
    )?.cwd ??
    projectScope(task.project_id) ??
    (host.kind === "ssh" ? "~" : process.cwd());

  let result: ExecResult;
  try {
    result = await hostExec(host, jobShellArgv(null, node.command, hostPlatform(host)), {
      cwd,
      signal,
      timeoutMs: (node.timeout_secs ?? 600) * 1000,
    });
  } catch (err) {
    if (signal.aborted) return true;
    const message = err instanceof Error ? err.message : String(err);
    await addTaskComment(
      task.id,
      `Check **${nodeRun.node_id}** could not run: ${message}`,
      "system",
    );
    await finishNodeRun(nodeRun.id, message);
    return true;
  }

  if (signal.aborted) return true;
  const exit = result.code ?? -1;
  const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.slice(-4000);
  const vars: Record<string, unknown> = {
    [`${nodeRun.node_id}_exit`]: exit,
    [`${nodeRun.node_id}_output`]: output,
  };
  let metric: number | null = null;
  if (node.metric_pattern) {
    const match = new RegExp(node.metric_pattern).exec(result.stdout);
    const parsed = match?.[1] !== undefined ? Number(match[1]) : Number.NaN;
    if (Number.isFinite(parsed)) metric = parsed;
  }
  // The stall var must always exist: loopback guards read it, and an undefined
  // var matches no comparator. Without a metric there is no progress signal,
  // so the check never counts as stalled.
  const previous = loaded.state.vars[`${nodeRun.node_id}_metric`];
  vars[`${nodeRun.node_id}_stall`] =
    metric !== null && typeof previous === "number" && previous === metric
      ? ((loaded.state.vars[`${nodeRun.node_id}_stall`] as number | undefined) ?? 0) + 1
      : 0;
  if (metric !== null) vars[`${nodeRun.node_id}_metric`] = metric;

  const outcome = exit === 0 ? "passed" : "failed";
  const detail = `exit ${exit}${metric !== null ? `, metric ${metric}` : ""}`;
  await withTaskLock(task.id, () =>
    checkpoint<void>((effects) => {
      const result = reportNodeOutcomeUnlocked(
        effects,
        {
          taskId: task.id,
          nodeId: nodeRun.node_id,
          outcome,
          summary: detail,
          vars,
        },
        nodeRun.id,
      );
      if (!result.ok) {
        if (signal.aborted) return;
        throw new Error(result.error);
      }
      writeTaskComment(task.id, `Check **${nodeRun.node_id}**: ${outcome} (${detail}).`, "system");
    }),
  );
  await finishNodeRun(nodeRun.id, null);
  return true;
}

/**
 * A session died for infrastructure reasons (idle timeout, lifetime cap, backend
 * crash, daemon restart) rather than because the agent decided something. Re-queue
 * the same node, resuming its native session when one exists, instead of routing
 * `on_error`.
 *
 * The old loop retried these automatically — a worker timeout reset the task to
 * `todo`, a reviewer timeout just unclaimed it. Routing `on_error` instead would
 * end orc-default at `blocked` on the first network blip and never come back.
 *
 * Bounded by `agent_loop.max_node_retries`: retries do not advance the graph, so
 * they consume no `visits` and no loop budget, which is exactly why they need
 * their own cap. Retries used = rows for this node − graph visits to it.
 */
async function retryNodeRun(nodeRunId: string, reason: string): Promise<boolean> {
  const sqlite = getSqlite();
  const maxRetries = loadConfig().agent_loop.max_node_retries;

  const outcome = sqlite.transaction(() => {
    const row = sqlite
      .query("SELECT * FROM flow_node_runs WHERE id = ?")
      .get(nodeRunId) as NodeRunRow | null;
    if (row?.status !== "running" || row.outcome !== null) return null;

    const loaded = loadRun(row.flow_run_id);
    if (loaded?.state.status !== "running") return null;
    if (!loaded.state.active.some((a) => a.nodeId === row.node_id && a.attempt === row.attempt)) {
      return null;
    }

    const retries = sqlite
      .query(
        "SELECT COALESCE(MAX(retry), 0) AS last FROM flow_node_runs WHERE flow_run_id = ? AND node_id = ? AND attempt = ?",
      )
      .get(row.flow_run_id, row.node_id, row.attempt) as { last: number };
    const retriesUsed = retries.last;
    if (retriesUsed >= maxRetries) return null;

    const claimed = sqlite
      .query(
        "UPDATE flow_node_runs SET status = 'failed', error = COALESCE(?, error), ended_at = unixepoch() WHERE id = ? AND status = 'running'",
      )
      .run(reason, nodeRunId);
    if (claimed.changes !== 1) return null;

    const nextRetry = retriesUsed + 1;
    const resumable =
      !itemForVisit(loaded.state, row.node_id, row.attempt) &&
      previousNodeSession(row.flow_run_id, row.node_id) !== null;
    sqlite
      .query(
        `INSERT INTO flow_node_runs
           (id, flow_run_id, task_id, node_id, node_kind, attempt, retry, status, skill_name, resume_session, created_at,loop_position)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, unixepoch(),(SELECT loop_position FROM flow_node_runs WHERE id=?))`,
      )
      .run(
        ulid(),
        row.flow_run_id,
        row.task_id,
        row.node_id,
        loaded.def.nodes[row.node_id]?.kind ?? "agent",
        row.attempt,
        nextRetry,
        row.skill_name,
        resumable ? 1 : 0,
        nodeRunId,
      );
    return { row, nextRetry };
  })();

  if (!outcome) return false;
  const { row, nextRetry } = outcome;

  await addTaskComment(
    row.task_id,
    `Node **${row.node_id}** was reclaimed (${reason}); retrying it (${nextRetry}/${maxRetries}).`,
    "system",
  );
  logger.warn(
    `Node ${row.node_id} reclaimed (${reason}); queued retry ${nextRetry}/${maxRetries} of attempt ${row.attempt}`,
  );
  return true;
}

// ---------------------------------------------------------------------------
// Draining pending nodes
// ---------------------------------------------------------------------------

export function getActiveWorkerCount(projectId?: string | null): number {
  return runningWorkerCount(projectId);
}

function projectMaxWorkers(projectId: string): number | null {
  const row = getSqlite().query("SELECT max_workers FROM projects WHERE id = ?").get(projectId) as {
    max_workers: number | null;
  } | null;
  return row?.max_workers ?? null;
}

function runningNodesInFlow(flowRunId: string): number {
  const row = getSqlite()
    .query(
      "SELECT COUNT(*) as count FROM flow_node_runs WHERE flow_run_id = ? AND status = 'running'",
    )
    .get(flowRunId) as { count: number } | null;
  return row?.count ?? 0;
}

/**
 * Spawn queued agent nodes up to capacity. Fan-out is queued rather than
 * rejected: a node that fans out three ways on a single-worker install runs its
 * branches one after another instead of failing.
 */
let pendingDrain: Promise<void> = Promise.resolve();

export async function drainPendingNodes(): Promise<string[]> {
  const spawned: string[] = [];
  const attempted = new Set<string>();
  for (;;) {
    const pass = pendingDrain.then(() => drainPendingNodesUnlocked(attempted));
    pendingDrain = pass.then(
      () => {},
      () => {},
    );
    const { agents, command } = await pass;
    spawned.push(...agents);
    if (!command) return spawned;
    // Keep synchronous command completion for the caller, but release the
    // dispatch lock so another pass can start unrelated agents meanwhile.
    const label = await command;
    if (label) spawned.push(label);
  }
}

async function drainPendingNodesUnlocked(
  attempted: Set<string>,
): Promise<{ agents: string[]; command: Promise<string | null> | null }> {
  await reconcileFlowNodeLiveness().catch((err) =>
    logger.error(`Flow node liveness reconciliation failed: ${String(err)}`),
  );
  const config = loadConfig();
  const maxWorkers = config.agent_loop.max_workers;
  const spawned: string[] = [];

  let command: Promise<string | null> | null = null;
  const commandBusy =
    liveCommands.size > 0 ||
    getSqlite()
      .query("SELECT 1 FROM flow_node_runs WHERE node_kind='command' AND status='running' LIMIT 1")
      .get();
  const pending = getSqlite()
    .query(
      `SELECT fnr.* FROM flow_node_runs fnr
         JOIN flow_runs fr ON fr.id = fnr.flow_run_id
         WHERE fnr.status = 'pending' AND fnr.node_kind IN ('agent', 'command') AND fr.status = 'running'
         ORDER BY fnr.created_at ASC, fnr.rowid ASC`,
    )
    .all() as NodeRunRow[];

  for (const nodeRun of pending) {
    // Command nodes are checks, not agents: they hold no worker slot, so a
    // saturated worker pool must not starve a goal's success check. Skip the
    // agents rather than breaking — a check may sit behind them in the queue.
    const isCommand = nodeRun.node_kind === "command";
    if (isCommand && (command || commandBusy || attempted.has(nodeRun.id))) continue;
    if (
      !isCommand &&
      (runningWorkerCount() >= maxWorkers || slotWaiterQueuedBefore(nodeRun.created_at))
    )
      continue;

    const task = getTask(nodeRun.task_id);
    if (!task) continue;

    if (!isCommand && task.project_id) {
      const max = projectMaxWorkers(task.project_id);
      if (max !== null && runningWorkerCount(task.project_id) >= max) continue;
    }

    const loaded = loadRun(nodeRun.flow_run_id);
    if (!loaded) continue;

    try {
      if (runningNodesInFlow(nodeRun.flow_run_id) >= loaded.def.limits.max_parallel) continue;
      const label = `${loaded.def.name}/${nodeRun.node_id} [${nodeRun.task_id}]`;
      if (isCommand) {
        // A rejected claim must not starve the rest of the queue or cause
        // an infinite loop retrying the same pending row in this drain.
        attempted.add(nodeRun.id);
        command = spawnNodeSession(nodeRun)
          .then((ok) => (ok ? label : null))
          .catch(async (err) => {
            logger.error(`Command ${nodeRun.id} failed: ${String(err)}`);
            await recoverCommand(nodeRun);
            return null;
          });
      } else if (await spawnNodeSession(nodeRun)) spawned.push(label);
    } catch (err) {
      // One node that cannot be spawned must not stop every other queued node
      // in this cycle from starting.
      logger.error(
        `Spawning node ${nodeRun.node_id} of flow run ${nodeRun.flow_run_id} failed: ${String(err)}`,
      );
    }
  }

  return { agents: spawned, command };
}

// ---------------------------------------------------------------------------
// Human-in-the-loop and external interference
// ---------------------------------------------------------------------------

export async function resumeHumanNode(opts: {
  taskId: string;
  outcome: string;
  summary?: string | undefined;
  vars?: Record<string, unknown> | undefined;
  author?: string | undefined;
}): Promise<ReportOutcomeResult> {
  const run = getActiveFlowRunForTask(opts.taskId);
  if (!run) return { ok: false, error: `Task ${opts.taskId} has no running flow` };
  const waiting = getSqlite()
    .query(
      "SELECT * FROM flow_node_runs WHERE flow_run_id = ? AND status = 'awaiting_human' ORDER BY created_at ASC LIMIT 1",
    )
    .get(run.id) as NodeRunRow | null;
  if (!waiting) return { ok: false, error: "No node is waiting for a human on this task" };

  return withTaskLock(opts.taskId, () =>
    checkpoint<ReportOutcomeResult>((effects) => {
      const result = reportNodeOutcomeUnlocked(
        effects,
        { ...opts, nodeId: waiting.node_id },
        waiting.id,
      );
      if (result.ok && opts.summary)
        writeTaskComment(opts.taskId, opts.summary, opts.author ?? "human");
      return result;
    }),
  );
}

export function cancelFlowRun(flowRunId: string, reason: string): Promise<void> {
  const taskId = taskIdForRun(flowRunId);
  if (!taskId) return Promise.resolve();
  return withTaskLock(taskId, () =>
    checkpoint<void>((effects) => cancelFlowRunUnlocked(effects, flowRunId, reason)),
  );
}

function cancelFlowRunUnlocked(effects: CommitEffects, flowRunId: string, reason: string): void {
  const sqlite = getSqlite();
  const nodes = sqlite
    .query(
      "SELECT id, gateway_session_id FROM flow_node_runs WHERE flow_run_id = ? AND status IN ('pending','running','awaiting_human')",
    )
    .all(flowRunId) as { id: string; gateway_session_id: string | null }[];

  for (const node of nodes) {
    effects.push(() => markNodeRunCancelled(node.id));
    if (node.gateway_session_id) {
      const sessionId = node.gateway_session_id;
      effects.push(() => closeLiveSession(sessionId));
      sqlite
        .query(
          "UPDATE gateway_sessions SET status = 'stopped', updated_at = unixepoch() WHERE id = ?",
        )
        .run(node.gateway_session_id);
    }
    sqlite
      .query(
        `UPDATE flow_node_runs SET status = 'cancelled', error = ? ||
          CASE WHEN status='running' AND node_kind='command' THEN ' — verify external effects before retrying' ELSE '' END,
          ended_at = unixepoch() WHERE id = ?`,
      )
      .run(reason, node.id);
  }

  // Only a live run can be cancelled: this can be queued behind a step that
  // already completed the run, and overwriting a finished run's status would
  // corrupt its history.
  sqlite
    .query(
      `UPDATE flow_runs SET status = 'cancelled', halt_reason = ?, active = '[]',
              ended_at = unixepoch(), updated_at = unixepoch()
       WHERE id = ? AND status = 'running'`,
    )
    .run(reason, flowRunId);

  const run = getFlowRunRow(flowRunId);
  if (run) {
    sqlite
      .query(
        "UPDATE tasks SET claimed_by = NULL, updated_at = unixepoch() WHERE id = ? AND claimed_by = ?",
      )
      .run(run.task_id, flowRunId);
  }
}

/**
 * A human moved a task while a flow owned it. The human wins: a task they
 * finished, cancelled or sent back must not keep being driven by a graph that
 * thinks it is mid-review.
 */
export async function onTaskStatusChangedExternally(
  taskId: string,
  status: TaskStatus,
  author?: string | undefined,
  persist?: (effects: CommitEffects, routeStatus: () => boolean) => TransitionResult,
): Promise<TransitionResult> {
  return withTaskLock(taskId, () =>
    checkpoint<TransitionResult>((effects) => {
      const routeStatus = () => applyExternalStatus(effects, taskId, status, author);
      if (persist) return persist(effects, routeStatus);
      routeStatus();
      return { ok: true };
    }),
  );
}

function applyExternalStatus(
  effects: CommitEffects,
  taskId: string,
  status: TaskStatus,
  author?: string,
): boolean {
  const run = getActiveFlowRunForTask(taskId);
  if (!run) return false;
  const sqlite = getSqlite();

  // An agent node setting the task status is the in-flow protocol, not
  // interference — its own report is what routes the graph. Anything a human
  // does is authoritative and acted on immediately, whatever the nodes are
  // doing: guessing from node status meant a human closing a task whose node
  // was merely queued was silently ignored, and an agent got spawned on work
  // they had closed.
  const fromHuman = author === undefined || !["agent", "system"].includes(author);
  if (!fromHuman) return false;

  // A verdict a waiting human node can route is fed into the graph rather than
  // ending the run — that is the gate being answered, not overridden.
  const waiting = sqlite
    .query(
      "SELECT id,node_id FROM flow_node_runs WHERE flow_run_id = ? AND status = 'awaiting_human' ORDER BY created_at ASC LIMIT 1",
    )
    .get(run.id) as { id: string; node_id: string } | null;

  if (waiting) {
    const asOutcome =
      status === "done" ? "approved" : status === "changes_requested" ? "changes_requested" : null;
    if (asOutcome) {
      const result = reportNodeOutcomeUnlocked(
        effects,
        { taskId, nodeId: waiting.node_id, outcome: asOutcome },
        waiting.id,
      );
      if (result.ok) return true;
      // The gate cannot route that verdict; fall through and stop the run.
    }
  }

  // Otherwise the human has taken the task off the agents. Stop the run whatever
  // its nodes are doing — a queued node is not a reason to ignore them, and
  // leaving it queued means an agent gets spawned on work they just closed.
  cancelFlowRunUnlocked(effects, run.id, `human set the task to ${status}`);
  writeTaskComment(
    taskId,
    `Flow **${run.flow_name}** stopped — a human set the task to \`${status}\`.` +
      (status === "changes_requested" ? " A fresh run starts on the next cycle." : ""),
    "system",
  );
  return false;
}

// ---------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------

/** Halt runs that blew their wall clock while a node sat there doing nothing. */
export async function sweepFlowTimeouts(): Promise<number> {
  // Collect parked run IDs once. Looking up every run against the status
  // index separately otherwise scans the waiting population for every gate.
  const runs = getSqlite()
    .query(
      `SELECT id,task_id FROM flow_runs WHERE status = 'running'
     AND id NOT IN (SELECT flow_run_id FROM flow_node_runs WHERE status = 'awaiting_human')`,
    )
    .all() as { id: string; task_id: string }[];
  let halted = 0;

  for (const { id, task_id: taskId } of runs) {
    const didHalt = await withTaskLock(taskId, async () => {
      try {
        const candidate = loadRun(id);
        if (!candidate || !checkFlowTimeout(candidate.def, candidate.state, nowSecs()))
          return false;
        return checkpoint<boolean>((effects) => {
          // A run can enter a human gate while this sweep awaits the lock. The wait
          // is credited to paused_secs when the gate is answered; until then there
          // is nothing to reap, and reaping would cancel the very node they are
          // about to answer.
          const awaitingHuman = getSqlite()
            .query(
              "SELECT 1 AS present FROM flow_node_runs WHERE flow_run_id = ? AND status = 'awaiting_human' LIMIT 1",
            )
            .get(id) as { present: number } | null;
          if (awaitingHuman) return false;

          // Re-read under the lock: the run may have advanced or finished while we
          // were queued behind a node report.
          const loaded = loadRun(id);
          if (!loaded) return false;
          const step = checkFlowTimeout(loaded.def, loaded.state, nowSecs());
          if (!step) return false;
          const task = getTask(loaded.row.task_id);
          if (!task) return false;
          applyStep(effects, id, loaded.def, task, loaded.state, step);
          return true;
        });
      } catch (err) {
        // One run whose stored definition cannot be applied must not abort the
        // sweep for every other run.
        logger.error(`Timeout sweep failed for flow run ${id}: ${String(err)}`);
        return false;
      }
    });
    if (didHalt) halted++;
  }
  return halted;
}

/** True while the session belongs to a flow run an active goal is driving. */
function goalActiveForSession(sessionId: string): boolean {
  return (
    getSqlite()
      .query(
        `SELECT 1 FROM flow_node_runs fnr JOIN goals g ON g.flow_run_id = fnr.flow_run_id
         WHERE fnr.gateway_session_id = ? AND g.status = 'active' LIMIT 1`,
      )
      .get(sessionId) !== null
  );
}

/**
 * Reap sessions that went idle or blew their absolute lifetime, then let the
 * flow react: the node fails, and the graph either routes through on_error or
 * halts for a human.
 */
export async function cleanupStaleFlowSessions(): Promise<number> {
  const config = loadConfig();
  const sqlite = getSqlite();
  const now = nowSecs();
  const idleCutoff = now - config.agent_loop.session_idle_timeout_minutes * 60;
  // A chatty-but-hung agent refreshes last_activity_at on every event and would
  // never hit the idle cutoff, holding a worker slot forever. This ceiling is
  // separate and generous so it does not reap healthy long-running work.
  const lifetimeCutoff = now - config.agent_loop.session_max_lifetime_minutes * 60;

  const stale = sqlite
    .query(
      `SELECT id, task_id, role, created_at, last_activity_at, updated_at FROM gateway_sessions
       WHERE role IN ('worker', 'reviewer') AND status = 'running'
         AND ((last_activity_at IS NOT NULL AND last_activity_at < ?
              OR last_activity_at IS NULL AND updated_at < ?)
              OR created_at < ?)`,
    )
    .all(idleCutoff, idleCutoff, lifetimeCutoff) as {
    id: string;
    task_id: string | null;
    role: string;
    created_at: number;
    last_activity_at: number | null;
    updated_at: number;
  }[];

  const reapable = stale.filter((session) => {
    const overLifetime = session.created_at < lifetimeCutoff;
    const waiting = liveSessions.get(session.id)?.waitingForHuman?.() ?? false;
    // A goal loop is meant to run for hours: while its goal is active and the
    // session is still making progress, the absolute ceiling must not reap it.
    // Idle goal workers are still reclaimed — a hung check-loop is a failure.
    const idleStale = (session.last_activity_at ?? session.updated_at) < idleCutoff;
    if (overLifetime && !idleStale && goalActiveForSession(session.id)) return false;
    return overLifetime || !waiting;
  });
  for (const session of reapable) {
    const reason = session.created_at < lifetimeCutoff ? "max lifetime exceeded" : "idle timeout";
    closeLiveSession(session.id);
    sqlite
      .query(
        "UPDATE gateway_sessions SET status = 'error', last_error = ?, updated_at = unixepoch() WHERE id = ?",
      )
      .run(reason, session.id);

    const nodeRun = sqlite
      .query("SELECT id FROM flow_node_runs WHERE gateway_session_id = ? LIMIT 1")
      .get(session.id) as { id: string } | null;

    if (nodeRun) {
      // Try to retry the node in place first; only let the graph see a failure
      // once the retry budget is gone.
      const owner = sqlite
        .query("SELECT task_id FROM flow_node_runs WHERE id = ?")
        .get(nodeRun.id) as { task_id: string } | null;
      const retried = owner
        ? await withTaskLock(owner.task_id, () => retryNodeRun(nodeRun.id, reason))
        : false;
      if (!retried) await finishNodeRun(nodeRun.id, reason);
    } else if (session.task_id) {
      // A session with no node run predates flows (or its run was deleted):
      // release the task the way the old loop did so it is not stuck claimed.
      withTaskAudit(sqlite, [session.task_id], () => {
        sqlite
          .query(
            "UPDATE tasks SET claimed_by = NULL, status = CASE WHEN status IN ('doing','queued') THEN 'todo' ELSE status END, updated_at = unixepoch() WHERE id = ?",
          )
          .run(session.task_id);
      });
    }
    logger.warn(`Cleaned up stale ${session.role} session ${session.id} (${reason})`);
  }

  return reapable.length;
}

/**
 * A task left in doing or queued with no running flow, factory run, or worker
 * session has no owner, for example after an agent set the status by hand and
 * stopped. Return it to todo after the worker lifetime ceiling so pickup can
 * run it again and the board does not keep a stale in-progress item forever.
 */
export function recoverOrphanedTaskStatuses(
  opts: { nowSecs?: number; graceSecs?: number } = {},
): number {
  const sqlite = getSqlite();
  const now = opts.nowSecs ?? nowSecs();
  const grace = Math.max(
    0,
    opts.graceSecs ?? loadConfig().agent_loop.session_max_lifetime_minutes * 60,
  );
  const cutoff = now - grace;
  const stale = sqlite
    .query<{ id: string; status: string }, [number]>(
      `SELECT t.id, t.status FROM tasks t
       WHERE t.status IN ('doing','queued')
         AND t.updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM flow_runs fr WHERE fr.task_id = t.id AND fr.status = 'running')
         AND NOT EXISTS (SELECT 1 FROM factory_links fl JOIN factory_runs fr ON fr.id = fl.run_id
                         WHERE fl.task_id = t.id AND fr.status = 'running')
         AND NOT EXISTS (SELECT 1 FROM gateway_sessions gs WHERE gs.task_id = t.id AND gs.status = 'running')`,
    )
    .all(cutoff);
  let recovered = 0;
  for (const task of stale) {
    let released = false;
    withTaskAudit(
      sqlite,
      [task.id],
      () => {
        released =
          sqlite
            .query(
              `UPDATE tasks SET status = 'todo', claimed_by = NULL, updated_at = unixepoch()
               WHERE id = ? AND status = ? AND updated_at < ?
                 AND NOT EXISTS (SELECT 1 FROM flow_runs fr WHERE fr.task_id = tasks.id AND fr.status = 'running')
                 AND NOT EXISTS (SELECT 1 FROM factory_links fl JOIN factory_runs fr ON fr.id = fl.run_id
                                 WHERE fl.task_id = tasks.id AND fr.status = 'running')
                 AND NOT EXISTS (SELECT 1 FROM gateway_sessions gs WHERE gs.task_id = tasks.id AND gs.status = 'running')`,
            )
            .run(task.id, task.status, cutoff).changes > 0;
      },
      { actor: "system" },
    );
    if (!released) continue;
    writeTaskComment(
      task.id,
      `Returned stale ${task.status} status to todo: no active flow or worker session.`,
      "system",
    );
    recovered++;
  }
  if (recovered) changes.publish("tasks");
  return recovered;
}

const LIVENESS_GRACE_SECS = 30;

export type ReconcileLivenessOptions = {
  graceSecs?: number | undefined;
  nowSecs?: number | undefined;
  isPidAlive?: ((pid: number) => boolean) | undefined;
};

async function settleZombieNode(nodeRunId: string, taskId: string, reason: string): Promise<void> {
  const retried = await withTaskLock(taskId, () => retryNodeRun(nodeRunId, reason));
  if (!retried) await finishNodeRun(nodeRunId, reason);
}

function releaseClaimedTaskWithoutNode(taskId: string): void {
  const sqlite = getSqlite();
  withTaskAudit(sqlite, [taskId], () => {
    sqlite
      .query(
        "UPDATE tasks SET claimed_by = NULL, status = CASE WHEN status IN ('doing','queued') THEN 'todo' ELSE status END, updated_at = unixepoch() WHERE id = ?",
      )
      .run(taskId);
  });
}

let activeLivenessReconcile: Promise<number> | null = null;

export function reconcileFlowNodeLiveness(opts: ReconcileLivenessOptions = {}): Promise<number> {
  if (activeLivenessReconcile) return activeLivenessReconcile;
  const run = reconcileFlowNodeLivenessUnlocked(opts).finally(() => {
    if (activeLivenessReconcile === run) activeLivenessReconcile = null;
  });
  activeLivenessReconcile = run;
  return run;
}

async function reconcileFlowNodeLivenessUnlocked(
  opts: ReconcileLivenessOptions = {},
): Promise<number> {
  const sqlite = getSqlite();
  const graceSecs = Math.max(0, opts.graceSecs ?? LIVENESS_GRACE_SECS);
  const now = opts.nowSecs ?? nowSecs();
  const isPidAlive = opts.isPidAlive ?? isProcessAlive;
  let reconciled = await recoverRunningCommands();

  const runningSessions = sqlite
    .query(
      `SELECT id, task_id, role, pid, execution_host, last_activity_at, updated_at, created_at
       FROM gateway_sessions
       WHERE role IN ('worker', 'reviewer')
         AND status = 'running'
         AND (mode LIKE 'agent:%' OR EXISTS (
           SELECT 1 FROM flow_node_runs fnr WHERE fnr.gateway_session_id = gateway_sessions.id
         ))`,
    )
    .all() as {
    id: string;
    task_id: string | null;
    role: string;
    pid: number | null;
    execution_host: string | null;
    last_activity_at: number | null;
    updated_at: number | null;
    created_at: number;
  }[];

  for (const session of runningSessions) {
    if (liveSessions.has(session.id) || startingSessions.has(session.id)) continue;

    const nodeRun = sqlite
      .query(
        "SELECT id, task_id, status FROM flow_node_runs WHERE gateway_session_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(session.id) as { id: string; task_id: string; status: string } | null;

    if (nodeRun?.status === "awaiting_human") continue;

    if (nodeRun && !["running", "pending"].includes(nodeRun.status)) {
      const updated = sqlite
        .query(
          "UPDATE gateway_sessions SET status = 'stopped', updated_at = unixepoch() WHERE id = ? AND status = 'running'",
        )
        .run(session.id);
      if (updated.changes > 0) {
        reconciled++;
        logger.warn("Reconciled orphaned worker session for already-finished node", {
          sessionId: session.id,
          nodeRunId: nodeRun.id,
          nodeStatus: nodeRun.status,
        });
      }
      continue;
    }

    const isRemote = !!session.execution_host && session.execution_host !== "local";
    if (isRemote) continue;

    let reason: string | null = null;
    const latestTouch = Math.max(
      session.last_activity_at ?? 0,
      session.updated_at ?? 0,
      session.created_at,
    );
    const ageSecs = Math.max(0, now - latestTouch);

    if (session.pid !== null && session.pid !== process.pid) {
      if (!isPidAlive(session.pid)) reason = `worker process ${session.pid} is no longer alive`;
    } else if (ageSecs >= graceSecs) {
      reason = "worker session is no longer active";
    }

    if (!reason) continue;

    const updated = sqlite
      .query(
        "UPDATE gateway_sessions SET status = 'error', last_error = ?, updated_at = unixepoch() WHERE id = ? AND status = 'running'",
      )
      .run(reason, session.id);
    if (updated.changes === 0) continue;

    if (nodeRun?.status === "running") {
      await settleZombieNode(nodeRun.id, nodeRun.task_id, reason);
    } else if (!nodeRun && session.task_id) {
      releaseClaimedTaskWithoutNode(session.task_id);
    }
    reconciled++;
    logger.warn("Reconciled dead worker session", {
      sessionId: session.id,
      taskId: session.task_id,
      nodeRunId: nodeRun?.id ?? null,
      pid: session.pid,
      reason,
    });
  }

  const runningNodes = sqlite
    .query(
      `SELECT fnr.id, fnr.task_id, fnr.node_id, fnr.gateway_session_id, fnr.started_at, fnr.created_at,
              gs.id AS gs_id, gs.status AS gs_status, gs.last_error AS gs_error
       FROM flow_node_runs fnr
       JOIN flow_runs fr ON fr.id = fnr.flow_run_id
       LEFT JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
       WHERE fnr.status = 'running' AND fnr.node_kind = 'agent' AND fr.status = 'running'`,
    )
    .all() as {
    id: string;
    task_id: string;
    node_id: string;
    gateway_session_id: string | null;
    started_at: number | null;
    created_at: number;
    gs_id: string | null;
    gs_status: string | null;
    gs_error: string | null;
  }[];

  for (const node of runningNodes) {
    if (
      node.gateway_session_id &&
      (liveSessions.has(node.gateway_session_id) || startingSessions.has(node.gateway_session_id))
    )
      continue;

    let reason: string | null = null;
    if (!node.gateway_session_id) {
      if (now - (node.started_at ?? node.created_at) >= graceSecs)
        reason = "running node has no backing worker session";
    } else if (!node.gs_id) {
      reason = "backing worker session is missing";
    } else if (node.gs_status !== "running") {
      reason = node.gs_error
        ? `worker session ended: ${node.gs_error}`
        : `worker session is ${node.gs_status}`;
    }
    if (!reason) continue;

    await settleZombieNode(node.id, node.task_id, reason);
    reconciled++;
    logger.warn("Reconciled zombie flow node", {
      nodeRunId: node.id,
      nodeId: node.node_id,
      taskId: node.task_id,
      sessionId: node.gateway_session_id,
      reason,
    });
  }

  if (reconciled > 0) changes.publish("sessions", "tasks", "flows");
  return reconciled;
}

/**
 * A daemon restart leaves worker rows `running` with no live handle: they would
 * hold worker slots until the idle sweep reaps them, then retry from scratch.
 * Settle them at startup instead and queue resume retries, so the native
 * conversation survives the restart and the slot frees immediately. The retry
 * budget (max_node_retries) bounds restart loops like any other infrastructure
 * failure. Runs once at flow supervisor startup.
 */
export async function recoverOrphanedFlowSessions(): Promise<number> {
  const sqlite = getSqlite();
  let recovered = await recoverRunningCommands();
  const orphans = sqlite
    .query(
      `SELECT id, task_id, role, pid FROM gateway_sessions
       WHERE role IN ('worker', 'reviewer') AND status = 'running'`,
    )
    .all() as { id: string; task_id: string | null; role: string; pid: number | null }[];

  for (const session of orphans) {
    if (liveSessions.has(session.id) || startingSessions.has(session.id)) continue;
    if (session.pid && session.pid !== process.pid && isProcessAlive(session.pid)) continue;
    const reason = "daemon restarted";
    const updated = sqlite
      .query(
        "UPDATE gateway_sessions SET status = 'error', last_error = ?, updated_at = unixepoch() WHERE id = ? AND status='running'",
      )
      .run(reason, session.id);
    if (updated.changes === 0) continue;

    const nodeRun = sqlite
      .query(
        "SELECT id, task_id FROM flow_node_runs WHERE gateway_session_id = ? AND status = 'running' LIMIT 1",
      )
      .get(session.id) as { id: string; task_id: string } | null;
    if (nodeRun) {
      await settleZombieNode(nodeRun.id, nodeRun.task_id, reason);
    } else if (session.task_id) {
      releaseClaimedTaskWithoutNode(session.task_id);
    }
    recovered++;
    logger.warn(`Recovered orphaned ${session.role} session ${session.id} (${reason})`);
  }

  const orphanedNodes = sqlite
    .query(
      `SELECT fnr.id, fnr.task_id, fnr.node_id, fnr.gateway_session_id
       FROM flow_node_runs fnr
       JOIN flow_runs fr ON fr.id = fnr.flow_run_id
       LEFT JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
       WHERE fnr.status = 'running' AND fnr.node_kind = 'agent' AND fr.status = 'running'
         AND (fnr.gateway_session_id IS NULL OR gs.id IS NULL OR gs.status != 'running')`,
    )
    .all() as {
    id: string;
    task_id: string;
    node_id: string;
    gateway_session_id: string | null;
  }[];

  for (const node of orphanedNodes) {
    if (
      node.gateway_session_id &&
      (liveSessions.has(node.gateway_session_id) || startingSessions.has(node.gateway_session_id))
    )
      continue;
    const reason = "daemon restarted";
    await settleZombieNode(node.id, node.task_id, reason);
    recovered++;
    logger.warn("Recovered orphaned running flow node", {
      nodeRunId: node.id,
      nodeId: node.node_id,
      taskId: node.task_id,
      sessionId: node.gateway_session_id,
    });
  }

  if (recovered > 0) changes.publish("sessions", "tasks", "flows");
  return recovered;
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

export type FlowRunView = {
  id: string;
  task_id: string;
  flow_name: string;
  flow_source: string;
  status: string;
  halt_reason: string | null;
  halt_description: string | null;
  active: { nodeId: string; attempt: number }[];
  visits: Record<string, number>;
  node_executions: number;
  vars: Record<string, unknown>;
  started_at: number;
  ended_at: number | null;
  definition: FlowDefinition | null;
  nodes: {
    loop?: LoopPosition;
    node_id: string;
    node_kind: string;
    attempt: number;
    retry: number;
    status: string;
    outcome: string | null;
    summary: string | null;
    error: string | null;
    gateway_session_id: string | null;
    cwd: string | null;
    worktree_branch: string | null;
    /** When the row was written - a node that is queued or parked has no
     *  started_at yet, and this is the only clock a reader can use for it. */
    created_at: number;
    started_at: number | null;
    ended_at: number | null;
  }[];
};

export function getFlowRunView(flowRunId: string): FlowRunView | null {
  const row = getSqlite().query("SELECT * FROM flow_runs WHERE id = ?").get(flowRunId) as
    | (FlowRunRow & {
        flow_source: string;
        halt_reason: string | null;
        ended_at: number | null;
      })
    | null;
  if (!row) return null;

  const nodes = (
    getSqlite()
      .query(
        `SELECT fnr.loop_position,fnr.node_id, fnr.node_kind, fnr.attempt, fnr.retry, fnr.status, fnr.outcome,
                fnr.summary, fnr.error, fnr.gateway_session_id, gs.cwd, fnr.created_at,
                fnr.started_at, fnr.ended_at
         FROM flow_node_runs fnr LEFT JOIN gateway_sessions gs ON gs.id = fnr.gateway_session_id
         WHERE fnr.flow_run_id = ? ORDER BY fnr.created_at ASC,fnr.rowid ASC`,
      )
      .all(flowRunId) as (Omit<FlowRunView["nodes"][number], "worktree_branch"> & {
      loop_position: string | null;
    })[]
  ).map(({ loop_position, ...node }) => {
    const name = node.cwd?.match(/[\\/]\.orc[\\/]worktrees[\\/]([^\\/]+)/)?.[1];
    return {
      ...node,
      ...(loop_position ? { loop: JSON.parse(loop_position) } : {}),
      worktree_branch: name?.startsWith(`${row.task_id}-`) ? `orc/task/${name}` : null,
    };
  });

  return {
    id: row.id,
    task_id: row.task_id,
    flow_name: row.flow_name,
    flow_source: row.flow_source,
    status: row.status,
    halt_reason: row.halt_reason,
    halt_description: row.halt_reason ? describeHalt(row.halt_reason) : null,
    active: parseJson(row.active, [] as { nodeId: string; attempt: number }[]),
    visits: parseJson(row.visits, {} as Record<string, number>),
    node_executions: row.node_executions,
    vars: parseJson(row.vars, {} as Record<string, unknown>),
    started_at: row.started_at,
    ended_at: row.ended_at,
    definition: parseJson<FlowDefinition | null>(row.definition, null),
    nodes,
  };
}

export function getLatestFlowRunForTask(taskId: string): FlowRunView | null {
  const row = getSqlite()
    .query(
      "SELECT id FROM flow_runs WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    )
    .get(taskId) as { id: string } | null;
  return row ? getFlowRunView(row.id) : null;
}

export async function haltFlowRunForTask(
  taskId: string,
  reason: string,
  author = "system",
): Promise<boolean> {
  const run = getActiveFlowRunForTask(taskId);
  if (!run) return false;
  await cancelFlowRun(run.id, reason);
  // Author matters: a human comment forgives the cross-run budget, so an
  // automated halt must not be recorded as one.
  await addTaskComment(taskId, `Flow **${run.flow_name}** stopped: ${reason}`, author);
  return true;
}
