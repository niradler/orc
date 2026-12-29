import type { FactoryContext, FactoryResult } from "@orcai/core/factory";
import { FactoryReportSchema, FactoryVerdictSchema } from "@orcai/core/factory-report";
import { declaredOutcomes, type FlowDefinition, reportVarsError } from "@orcai/core/flow";
import { loopWriteError } from "@orcai/core/flow-engine";
import { ulid } from "@orcai/core/ids";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import { getSqlite } from "@orcai/db/client";

export type AgentReceipt = { ok: true } | { ok: false; error: string; correctable?: boolean };

export function readReport(stepId: string): FactoryResult | null {
  const row = getSqlite()
    .query<{ report: string }, [string]>(
      "SELECT report FROM factory_agent_turns WHERE step_id=? AND report IS NOT NULL",
    )
    .get(stepId);
  return row ? FactoryVerdictSchema.parse(JSON.parse(row.report)) : null;
}

export function recordReport(
  input: unknown,
  caller: string | null | undefined,
  assistant = false,
): AgentReceipt {
  if (!caller) return { ok: false, error: "A saved flow report requires a bound worker session" };
  const parsed = FactoryReportSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false,
      error: "Invalid saved flow report. Use run_id, node_run_id and a declared outcome.",
    };
  const { run_id, node_run_id, node, ...result } = parsed.data;
  const db = getSqlite();
  return db
    .transaction((): AgentReceipt => {
      const current = db
        .query<
          { node_id: string; definition: string; report: string | null; state: string },
          [string, string, string, number]
        >(
          `SELECT s.node_id,r.definition,r.state,a.report FROM factory_steps s
      JOIN factory_runs r ON r.id=s.run_id
      JOIN factory_agent_turns a ON a.step_id=s.id AND a.session_id=s.session_id
      JOIN gateway_sessions g ON g.id=a.session_id
      WHERE s.id=? AND r.id=? AND s.session_id=? AND a.assistant=?
        AND r.status='running' AND s.status='running' AND s.kind='agent' AND g.status='running'
        AND a.phase IN ('working','tool','reported')`,
        )
        .get(node_run_id, run_id, caller, Number(assistant));
      if (!current || (node && node !== current.node_id))
        return { ok: false, error: "This session does not own the active saved flow step" };
      const def = JSON.parse(current.definition) as FlowDefinition;
      const valid = declaredOutcomes(def, current.node_id);
      if (!valid.includes(result.outcome))
        return { ok: false, error: `Report one of these outcomes: ${valid.join(", ")}` };
      if (def.nodes[current.node_id]?.require_summary && !result.summary?.trim())
        return { ok: false, error: "This step requires a nonblank summary" };
      const error =
        reportVarsError(def.nodes[current.node_id], result.vars) ??
        loopWriteError(JSON.parse(current.state), result.vars);
      if (error) return { ok: false, error, correctable: true };
      const report = JSON.stringify(result);
      if (redactRegisteredSecrets(report) !== report)
        return { ok: false, error: "Remove secrets before reporting" };
      if (current.report)
        return current.report === report
          ? { ok: true }
          : { ok: false, error: "This step already has a different report" };
      db.query(
        "UPDATE factory_agent_turns SET phase='reported',report=?,activity_at=unixepoch() WHERE session_id=?",
      ).run(report, caller);
      db.query("UPDATE factory_steps SET reason='Reported, finishing turn' WHERE id=?").run(
        node_run_id,
      );
      return { ok: true };
    })
    .immediate();
}

type Previous = {
  runtime_session_id: string | null;
  session_id: string;
  cwd: string;
  phase: string;
  step_id: string;
  diagnostic: string | null;
};

export function previousTurn(ctx: FactoryContext) {
  return getSqlite()
    .query<Previous, [string, string, string, number]>(
      `SELECT a.session_id,g.runtime_session_id,g.cwd,a.step_id,a.phase,a.diagnostic
    FROM factory_steps s JOIN factory_agent_turns a ON a.step_id=s.id
    JOIN gateway_sessions g ON g.id=a.session_id
    WHERE s.run_id=? AND s.node_id=? AND (s.id=? OR s.attempt<?) ORDER BY s.attempt DESC,a.rowid DESC LIMIT 1`,
    )
    .get(ctx.run_id, ctx.node_id, ctx.step_id, ctx.attempt);
}

// Only reuse a finished classifier on a direct, serial handoff. The verifier
// always starts independently, even when synthesis resumes the intake transcript.
export function compatiblePredecessor(ctx: FactoryContext, hash: string) {
  const from = ctx.node.inputs?.resume_from;
  if (typeof from !== "string" || ctx.node.role === "reviewer" || ctx.attempt !== 1) return;
  const db = getSqlite();
  const row = db
    .query<{ definition: string; node_id: string; runtime: string }, [string, string, string]>(`
 SELECT r.definition,s.node_id,g.runtime_session_id AS runtime FROM factory_runs r JOIN factory_steps s ON s.run_id=r.id
 JOIN factory_agent_turns a ON a.step_id=s.id AND a.session_id=s.session_id
 JOIN gateway_sessions g ON g.id=a.session_id
 WHERE r.id=? AND r.project_id=? AND g.project_id=r.project_id AND g.cwd=?
 AND s.status='succeeded' AND a.assistant=1 AND a.report IS NOT NULL
 AND g.status='stopped' AND g.runtime_session_id IS NOT NULL
 AND (SELECT count(*) FROM factory_steps x WHERE x.run_id=r.id AND x.status IN ('running','waiting','queued'))=1
 ORDER BY s.rowid DESC LIMIT 1`)
    .get(ctx.run_id, ctx.project_id, ctx.cwd);
  if (!row || row.node_id !== from) return;
  const graph: FlowDefinition = JSON.parse(row.definition);
  const previous = graph.nodes[row.node_id];
  if (
    previous?.reference_hash !== hash ||
    previous.routing === "all" ||
    previous.agent !== "$assistant" ||
    !graph.edges.some((e) => e.from === row.node_id && e.to === ctx.node_id)
  )
    return;
  return row.runtime;
}

export function bindTurn(
  ctx: FactoryContext,
  backend: string,
  cwd: string,
  model: string | undefined,
  approve: boolean,
  diagnostic: string | null,
) {
  const db = getSqlite();
  const id = ulid();
  return db
    .transaction(() => {
      ctx.signal.throwIfAborted();
      const run = db
        .query<{ definition: string; host: string | null }, [string, string, string, number]>(
          `SELECT r.definition,r.host FROM factory_runs r JOIN factory_steps s ON s.run_id=r.id
      WHERE r.id=? AND s.id=? AND s.node_id=? AND s.attempt=? AND r.status='running' AND s.status='running' AND s.kind='agent'`,
        )
        .get(ctx.run_id, ctx.step_id, ctx.node_id, ctx.attempt);
      if (!run) throw new Error("This agent assignment is no longer active");
      const outcomes = declaredOutcomes(JSON.parse(run.definition), ctx.node_id);
      if (!outcomes.length) throw new Error("A saved agent step requires declared outcomes");
      const prior = previousTurn(ctx);
      if (prior?.step_id === ctx.step_id) {
        if (readReport(ctx.step_id)) throw new Error("The interrupted step already has a verdict");
        db.query(
          "UPDATE gateway_sessions SET status='stopped',updated_at=unixepoch() WHERE id=? AND status='running'",
        ).run(prior.session_id);
      }
      db.query(`INSERT INTO gateway_sessions(id,chat_id,backend,mode,cwd,title,status,auto_approve,pid,project_id,model,execution_host,last_activity_at)
      VALUES(?,'__task-loop__',?,'factory',?,?,'running',?,?,?,?,?,unixepoch())`).run(
        id,
        backend,
        cwd,
        `Flow ${ctx.run_id} / ${ctx.node_id} · ${ctx.attempt}`,
        Number(approve),
        process.pid,
        ctx.project_id,
        model ?? null,
        run.host,
      );
      ctx.bindSession(id);
      db.query(`INSERT INTO factory_agent_turns(session_id,step_id,phase,assistant,activity_at,diagnostic)
      VALUES(?,?,'opening',?,unixepoch(),?)`).run(
        id,
        ctx.step_id,
        Number(ctx.node.agent === "$assistant"),
        diagnostic,
      );
      return { id, host: run.host, outcomes };
    })
    .immediate();
}

export function assertOwner(ctx: FactoryContext, id: string) {
  ctx.signal.throwIfAborted();
  const active = getSqlite()
    .query(`SELECT 1 FROM factory_steps s JOIN factory_runs r ON r.id=s.run_id
    WHERE s.id=? AND s.session_id=? AND s.status='running' AND r.status='running'
    AND r.id=? AND s.node_id=? AND s.attempt=?`)
    .get(ctx.step_id, id, ctx.run_id, ctx.node_id, ctx.attempt);
  if (!active) throw new Error("Worker ownership changed");
}

export function heartbeat(
  ctx: FactoryContext,
  id: string,
  phase: string,
  reason: string,
  native?: string,
  diagnostic?: string,
) {
  const db = getSqlite();
  db.transaction(() => {
    assertOwner(ctx, id);
    const row = db
      .query<{ report: string | null }, [string]>(
        "SELECT report FROM factory_agent_turns WHERE session_id=?",
      )
      .get(id);
    db.query(
      `UPDATE factory_agent_turns SET phase=?,activity_at=unixepoch(),diagnostic=coalesce(?,diagnostic) WHERE session_id=?`,
    ).run(row?.report ? "reported" : phase, diagnostic ?? null, id);
    db.query(`UPDATE gateway_sessions SET runtime_session_id=coalesce(?,runtime_session_id),
      updated_at=unixepoch(),last_activity_at=unixepoch() WHERE id=?`).run(native ?? null, id);
    db.query("UPDATE factory_steps SET reason=? WHERE id=?").run(
      row?.report ? "Reported, finishing turn" : reason,
      ctx.step_id,
    );
  }).immediate();
}

export function finishTurn(id: string, failure: string | null) {
  getSqlite()
    .query(`UPDATE gateway_sessions SET status=?,last_error=?,updated_at=unixepoch()
    WHERE id=? AND status='running'`)
    .run(failure ? "error" : "stopped", failure, id);
}
