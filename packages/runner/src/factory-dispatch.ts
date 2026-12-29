import type { ChannelService } from "@orcai/channels";
import { loadConfig } from "@orcai/core/config";
import { isProcessAlive } from "@orcai/core/daemon-runtime";
import { execHostFor, hostExec, hostPlatform } from "@orcai/core/exec-host";
import type { FactoryContext, FactoryFlow, FactoryResult } from "@orcai/core/factory";
import { declaredOutcomes, type FlowDefinition } from "@orcai/core/flow";
import { itemForVisit, varsForVisit } from "@orcai/core/flow-engine";
import { ulid } from "@orcai/core/ids";
import { jobShellArgv } from "@orcai/core/job-settings";
import { createLogger } from "@orcai/core/logger";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import { excludeOrcWorktrees, gitRunner, repoRoot, worktreePath } from "@orcai/core/session-dir";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { slotWaiterQueuedBefore } from "./agent-slots.js";
import { executeFactoryAgent, readFactoryReport } from "./factory-agent.js";
import { projectForFactory } from "./factory-catalog.js";
import { executeFactoryEffect, reconcileFactoryEffect } from "./factory-effects.js";
import {
  atomic,
  createRun,
  definition,
  type Effects,
  finishStep,
  notice,
  nowSecs,
  type RunRow,
  runRow,
  runState,
  type StepRow,
  stepRow,
  stopRun,
  updateFamilyClock,
  viewRun,
} from "./factory-ledger.js";
import { getActiveWorkerCount } from "./flow-runner.js";

const logger = createLogger("runner:factory");
const live = new Map<string, { stepId: string; controller: AbortController }>();
const preparing = new Map<string, Promise<string>>();

async function workspace(row: RunRow): Promise<string> {
  if (definition(row).isolation !== "worktree")
    return row.parent_id ? getWorkspace(runRow(row.parent_id)) : row.cwd;
  const host = execHostFor(row.host);
  const run = gitRunner(host);
  const root = await repoRoot(row.cwd, run);
  if (!root) throw new Error("Worktree isolation requires a project Git repository");
  const path = worktreePath(root, `factory-${row.id}`);
  const listed = await run(["git", "-C", root, "worktree", "list", "--porcelain"]);
  if (listed.code !== 0) throw new Error("Cannot inspect project worktrees");
  const normalized = path.replaceAll("\\", "/");
  if (listed.stdout.split(/\r?\n/).includes(`worktree ${normalized}`)) return path;
  await excludeOrcWorktrees(host, root);
  const added = await run([
    "git",
    "-C",
    root,
    "worktree",
    "add",
    "--no-track",
    "-b",
    `orc/factory-${row.id}`,
    path,
    "HEAD",
  ]);
  if (added.code !== 0) throw new Error("Cannot prepare isolated workspace");
  return path;
}

function getWorkspace(row: RunRow) {
  let promise = preparing.get(row.id);
  if (!promise) {
    promise = workspace(row).finally(() => preparing.delete(row.id));
    preparing.set(row.id, promise);
  }
  return promise;
}

async function command(ctx: FactoryContext, run: RunRow): Promise<FactoryResult> {
  const host = execHostFor(run.host);
  if (!ctx.node.command) throw new Error("Missing command");
  const result = await hostExec(host, jobShellArgv(null, ctx.node.command, hostPlatform(host)), {
    signal: ctx.signal,
    cwd: ctx.cwd,
    timeoutMs: 1000 * (ctx.node.timeout_secs ?? 600),
  });
  const exit = result.code ?? -1;
  const output = redactRegisteredSecrets(
    [result.stdout, result.stderr].filter(Boolean).join("\n"),
  ).slice(-4000);
  const vars: Record<string, unknown> = {
    [`${ctx.node_id}_exit`]: exit,
    [`${ctx.node_id}_output`]: output,
  };
  if (ctx.node.metric_pattern) {
    const capture = new RegExp(ctx.node.metric_pattern).exec(output)?.[1]?.trim();
    if (capture && Number.isFinite(Number(capture)))
      vars[`${ctx.node_id}_metric`] = Number(capture);
  }
  return {
    outcome: exit === 0 ? "passed" : "failed",
    summary: `Exit ${exit}\n${output}`,
    vars,
  };
}

function budget(row: RunRow, now: number, { limits }: FlowDefinition) {
  if (limits.max_tokens !== undefined && row.tokens >= limits.max_tokens) return "token_budget";
  if (now - row.started_at - (runState(row, now).paused_secs ?? 0) >= limits.execution_timeout_secs)
    return "execution_timeout";
  return null;
}

function remainingTokens(row: RunRow): number | null {
  let remaining: number | null = null;
  for (
    let ancestor: RunRow | null = row;
    ancestor;
    ancestor = ancestor.parent_id ? runRow(ancestor.parent_id) : null
  ) {
    const limit = definition(ancestor).limits.max_tokens;
    if (limit !== undefined) remaining = Math.min(remaining ?? Infinity, limit - ancestor.tokens);
  }
  return remaining;
}

function account(s: StepRow, tokens: number) {
  if (!Number.isSafeInteger(tokens) || tokens < 1) return;
  atomic((effects) => {
    const db = getSqlite();
    if (
      !db
        .query(
          "UPDATE factory_steps SET tokens=tokens+? WHERE id=? AND lease=? AND status='running'",
        )
        .run(tokens, s.id, s.lease).changes
    )
      return;
    db.query(`INSERT INTO factory_usage(session_id,tokens)
      SELECT session_id,? FROM factory_steps WHERE id=? AND session_id IS NOT NULL
      ON CONFLICT(session_id) DO UPDATE SET tokens=tokens+excluded.tokens`).run(tokens, s.id);
    let id: string | null = s.run_id;
    while (id) {
      db.query("UPDATE factory_runs SET tokens=tokens+? WHERE id=?").run(tokens, id);
      const row = runRow(id);
      const reason = budget(row, nowSecs(), definition(row));
      if (reason) stopRun(row, nowSecs(), reason, effects);
      id = row.parent_id;
    }
  });
}

function uncertain(s: StepRow, reason: string) {
  const db = getSqlite();
  if (
    db
      .query(
        "UPDATE factory_steps SET status='uncertain',reason=?,owner=NULL,lease=NULL WHERE id=? AND status='running' AND lease IS ?",
      )
      .run(reason, s.id, s.lease).changes
  )
    notice(runRow(s.run_id), s.id, `Verify ${s.node_id} before resuming`, reason);
}

function saveResult(s: StepRow, result: FactoryResult) {
  // Receipt and progression are separate commits. A failed transition can be
  // recovered from the receipt without repeating an external action.
  const db = getSqlite();
  if (
    !db
      .query(
        "UPDATE factory_steps SET receipt=? WHERE id=? AND status='running' AND lease=? AND receipt IS NULL",
      )
      .run(JSON.stringify(result), s.id, s.lease).changes
  )
    return;
  atomic((effects) => finishStep(s, result, nowSecs(), effects));
}

async function execute(s: StepRow, controller: AbortController, channel?: ChannelService) {
  const row = runRow(s.run_id);
  const def = definition(row);
  const node = def.nodes[s.node_id];
  if (!node) throw new Error("Missing step");
  let invoked = false;
  try {
    const cwd = await getWorkspace(row);
    controller.signal.throwIfAborted();
    if (stepRow(s.id).lease !== s.lease) return;
    const state = runState(row, nowSecs());
    const item = itemForVisit(state, s.node_id, s.attempt);
    const ctx: FactoryContext = {
      run_id: row.id,
      step_id: s.id,
      node_id: s.node_id,
      project_id: row.project_id,
      task_id: s.task_id,
      node:
        node.kind === "agent"
          ? {
              ...node,
              reset_on_revisit: item
                ? true
                : (node.reset_on_revisit ?? def.limits.reset_on_revisit),
            }
          : node,
      attempt: s.attempt,
      vars: varsForVisit(state, s.node_id, s.attempt, node),
      history: item ? [] : viewRun(row.id).steps,
      cwd,
      signal: controller.signal,
      token_limit: remainingTokens(runRow(row.id)),
      bindSession: (id) => {
        if (
          !getSqlite()
            .query(
              "UPDATE factory_steps SET session_id=? WHERE id=? AND status='running' AND lease=?",
            )
            .run(id, s.id, s.lease).changes
        )
          throw new Error("Stale session");
      },
      usage: (n) => account(s, n),
    };
    invoked = true;
    const result =
      node.kind === "command"
        ? await command(ctx, row)
        : node.kind === "agent"
          ? await executeFactoryAgent(ctx)
          : await executeFactoryEffect(ctx, channel);
    saveResult(s, result);
  } catch (e) {
    const reason = redactRegisteredSecrets(e instanceof Error ? e.message : "Step failed").slice(
      0,
      500,
    );
    atomic((effects) => {
      const current = stepRow(s.id);
      if (current.lease !== s.lease || current.receipt) return;
      if (
        invoked &&
        (node.kind === "command" ||
          getSqlite().query("SELECT 1 FROM factory_effects WHERE step_id=?").get(s.id))
      )
        uncertain(s, reason);
      else {
        const message = `${s.node_id}: ${reason}`;
        stopRun(runRow(row.id), nowSecs(), message, effects);
        getSqlite()
          .query("UPDATE factory_steps SET status='failed',reason=? WHERE id=?")
          .run(message, s.id);
      }
    });
  }
}

function processWait(row: RunRow, def: FlowDefinition, s: StepRow, now: number, effects: Effects) {
  const db = getSqlite();
  if (s.kind === "subflow" && s.child_id) {
    const child = runRow(s.child_id);
    if (child.status !== "running")
      finishStep(
        s,
        {
          outcome: child.status === "completed" ? "passed" : "failed",
          summary: child.reason ?? child.status,
          evidence: [`/flows/runs/${child.id}`],
          vars: {
            [`${s.node_id}_run_id`]: child.id,
            [`${s.node_id}_result`]: runState(child, now).vars,
          },
        },
        now,
        effects,
      );
    return;
  }
  if (s.kind === "human" && s.child_id) {
    const store = new HumanRequestStore(db);
    const req = store.get(s.child_id);
    if (req.status === "answered" && req.response?.kind === "question") {
      if (s.due !== null && (req.responded_at ?? Date.now()) >= s.due * 1000) {
        store.acknowledge(req.id, req.version);
        return finishStep(s, { outcome: "timeout" }, now, effects);
      }
      const outcome = req.response.answer;
      if (!outcome || !declaredOutcomes(def, s.node_id).includes(outcome))
        return stopRun(row, now, "Invalid human outcome", effects);
      store.acknowledge(req.id, req.version);
      finishStep(s, { outcome }, now, effects);
      return;
    }
    if (req.status !== "pending") return stopRun(row, now, `Human request ${req.status}`, effects);
  }
  if (s.kind === "event") {
    const event = db
      .query<{ id: string; payload: string }, [string, string, string, string, number]>(
        `SELECT id,payload FROM factory_events WHERE flow_id=? AND event=? AND correlation=? AND run_id=? AND received<? AND consumed IS NULL ORDER BY rowid LIMIT 1`,
      )
      .get(
        row.flow_id,
        def.nodes[s.node_id]?.event ?? "",
        row.correlation,
        row.id,
        s.due ?? Number.MAX_SAFE_INTEGER,
      );
    if (event) {
      db.query("UPDATE factory_events SET consumed=? WHERE id=?").run(s.id, event.id);
      finishStep(
        s,
        {
          outcome: "received",
          vars: { [`${s.node_id}_payload`]: JSON.parse(event.payload) },
          evidence: [event.id],
        },
        now,
        effects,
      );
      return;
    }
  }
  if (s.due !== null && s.due <= now) {
    if (s.kind === "human" && s.child_id) {
      const store = new HumanRequestStore(db);
      const request = store.get(s.child_id);
      store.cancel(s.child_id, request.version);
    }
    finishStep(s, { outcome: s.kind === "timer" ? "elapsed" : "timeout" }, now, effects);
  }
}

function inline(row: RunRow, def: FlowDefinition, s: StepRow, now: number, effects: Effects) {
  const db = getSqlite();
  const node = def.nodes[s.node_id];
  if (node?.kind === "task") {
    const id = ulid();
    db.query(
      "INSERT INTO tasks(id,project_id,title,body,auto_start,author,status) VALUES(?,?,?,?,0,'system',?)",
    ).run(id, row.project_id, node.title ?? s.node_id, node.body ?? "", node.task_status ?? "todo");
    db.query("INSERT INTO factory_links VALUES(?,?)").run(row.id, id);
    db.query("UPDATE factory_runs SET task_id=? WHERE id=?").run(id, row.id);
    db.query("UPDATE factory_steps SET task_id=?,started_at=? WHERE id=?").run(id, now, s.id);
    finishStep(
      s,
      {
        outcome: "created",
        vars: { task_id: id, [`${s.node_id}_task_id`]: id },
        evidence: [`/tasks/${id}`],
      },
      now,
      effects,
    );
    return true;
  }
  if (node?.kind === "subflow" && node.flow_id) {
    const frozen: Record<string, FactoryFlow> = JSON.parse(row.frozen);
    const child = frozen[node.flow_id];
    if (!child) throw new Error("Missing frozen subflow");
    const id = createRun(
      child,
      {
        origin: `child:${s.id}`,
        input: varsForVisit(runState(row, now), s.node_id, s.attempt, node),
        taskId: s.task_id,
        parent: row,
        cwd: row.cwd,
        host: row.host,
        frozen: row.frozen,
      },
      now,
      effects,
    );
    db.query(
      "UPDATE factory_steps SET status='waiting',reason='subflow',started_at=?,child_id=? WHERE id=?",
    ).run(now, id, s.id);
    updateFamilyClock(row.id, now);
    return true;
  }
  return false;
}

function supervise(s: StepRow, now: number, effects: Effects, readDefinition: typeof definition) {
  const row = runRow(s.run_id);
  if (row.status !== "running") return;
  const def = readDefinition(row);
  const reason = budget(row, now, def);
  if (reason) return stopRun(row, now, reason, effects);
  if (s.status === "waiting") return processWait(row, def, s, now, effects);
  if (s.status !== "running") return;
  if (s.receipt) return finishStep(s, JSON.parse(s.receipt), now, effects);
  if (s.due !== null && s.due <= now) {
    live.get(s.lease ?? "")?.controller.abort();
    if (s.kind === "agent") return stopRun(row, now, `Agent step timed out: ${s.node_id}`, effects);
    return uncertain(s, "Step timed out. Verify the effect before continuing.");
  }
  if (s.owner === process.pid ? live.has(s.lease ?? "") : s.owner && isProcessAlive(s.owner))
    return;
  if (s.kind === "agent") {
    if (s.session_id)
      getSqlite()
        .query(
          "UPDATE gateway_sessions SET status='stopped',updated_at=unixepoch() WHERE id=? AND mode='factory' AND status='running'",
        )
        .run(s.session_id);
    const report = readFactoryReport(s.id);
    if (
      s.session_id &&
      remainingTokens(row) !== null &&
      !getSqlite().query("SELECT 1 FROM factory_usage WHERE session_id=?").get(s.session_id)
    )
      return stopRun(row, now, "Interrupted turn has no verified token usage", effects);
    if (report) return finishStep(s, report, now, effects);
    getSqlite()
      .query(
        "UPDATE factory_steps SET status='queued',owner=NULL,lease=NULL,reason='resuming interrupted agent' WHERE id=?",
      )
      .run(s.id);
    return;
  }
  uncertain(s, "Interrupted before the receipt was recorded");
}

function claim(id: string, now: number, readDefinition: typeof definition) {
  return atomic((effects) => {
    const db = getSqlite();
    const s = stepRow(id);
    const row = runRow(s.run_id);
    if (s.status !== "queued" || row.status !== "running") return;
    const def = readDefinition(row);
    const limit = budget(row, now, def);
    if (limit) return stopRun(row, now, limit, effects);
    const project = projectForFactory(row.project_id);
    if (s.kind === "task" && runState(row, now).active.length > 1)
      throw new Error("Create a task before branching or use a subflow for each independent task");
    if (inline(row, def, s, now, effects)) return;
    const count =
      db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM factory_steps WHERE run_id=? AND status='running'",
        )
        .get(row.id)?.n ?? 0;
    if (count >= def.limits.max_parallel) return;
    const max = loadConfig().agent_loop.max_workers;
    if (s.kind === "agent") {
      if (
        getActiveWorkerCount() >= max ||
        slotWaiterQueuedBefore(now) ||
        getActiveWorkerCount(row.project_id) >= (project.max_workers ?? max)
      )
        return;
    } else if (
      (db
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM factory_steps WHERE status='running' AND kind<>'agent'",
        )
        .get()?.n ?? 0) >= Math.max(1, max) ||
      (db
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM factory_steps s JOIN factory_runs r ON r.id=s.run_id WHERE r.project_id=? AND s.status='running' AND s.kind<>'agent'",
        )
        .get(row.project_id)?.n ?? 0) >= Math.max(1, project.max_workers ?? max)
    )
      return;
    const lease = ulid();
    const timeout = def.nodes[s.node_id]?.timeout_secs;
    db.query(
      "UPDATE factory_steps SET status='running',started_at=coalesce(started_at,?),lease=?,owner=?,due=coalesce(due,?),reason=NULL WHERE id=?",
    ).run(now, lease, process.pid, timeout ? now + timeout : null, id);
    return stepRow(id);
  });
}

function fail(id: string, cause: unknown) {
  const reason = redactRegisteredSecrets(
    cause instanceof Error ? cause.message : String(cause),
  ).slice(0, 500);
  logger.error(`Factory step ${id} failed: ${reason}`);
  atomic((effects) => {
    const s = stepRow(id);
    const row = runRow(s.run_id);
    if (row.status !== "running") return;
    stopRun(row, nowSecs(), reason, effects);
  });
}

// The service never awaits a provider or a subprocess on the dispatch path.
export async function drainFactory(
  opts: { channel?: ChannelService | undefined; now?: number | undefined } = {},
) {
  const db = getSqlite();
  const now = opts.now ?? nowSecs();
  // Adjacent runs often share a frozen definition. Keep only the last one for
  // this sweep, keyed by its exact contents so revisions cannot collide.
  let last: { source: string; parsed: FlowDefinition } | undefined;
  function readDefinition(row: RunRow) {
    if (last?.source !== row.definition) last = { source: row.definition, parsed: definition(row) };
    return last.parsed;
  }
  for (const [lease, entry] of live) {
    const current = db
      .query("SELECT 1 FROM factory_steps WHERE id=? AND lease=? AND status='running'")
      .get(entry.stepId, lease);
    if (!current) entry.controller.abort();
  }
  const active = db
    .query<{ id: string }, []>(
      "SELECT id FROM factory_steps WHERE status IN ('waiting','running','uncertain') ORDER BY rowid",
    )
    .all();
  for (const { id } of active) {
    try {
      const s = stepRow(id);
      if (s.status === "uncertain" && (s.kind === "job" || s.kind === "notify")) {
        const result = await reconcileFactoryEffect(s.id);
        if (result)
          atomic((effects) => {
            if (stepRow(id).status === "uncertain") finishStep(s, result, now, effects);
          });
      }
      atomic((effects) => supervise(stepRow(id), now, effects, readDefinition));
    } catch (e) {
      fail(id, e);
    }
  }
  const candidates = db
    .query<{ id: string }, []>("SELECT id FROM factory_steps WHERE status='queued' ORDER BY rowid")
    .all();
  let launched = 0;
  for (const { id } of candidates) {
    try {
      const s = claim(id, now, readDefinition);
      if (!s?.lease) continue;
      const lease = s.lease;
      const controller = new AbortController();
      live.set(lease, { stepId: id, controller });
      launched++;
      void execute(s, controller, opts.channel)
        .catch((e) => fail(s.id, e))
        .finally(() => live.delete(lease));
    } catch (e) {
      fail(id, e);
    }
  }
  return launched;
}

export function abortFactoryWorkers() {
  for (const entry of live.values()) entry.controller.abort();
}
