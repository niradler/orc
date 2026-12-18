import { ConflictError, ValidationError } from "@orcai/core/errors";
import { factoryAnswer, factorySignal, factoryStart } from "@orcai/core/factory";
import { declaredOutcomes } from "@orcai/core/flow";
import { ulid } from "@orcai/core/ids";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { getFactoryFlow, projectForFactory, snapshotFactory } from "./factory-catalog.js";
import {
  atomic,
  createRun,
  definition,
  finishStep,
  nowSecs,
  resolveNotice,
  runRow,
  stepRow,
  stopRun,
  viewRun,
} from "./factory-ledger.js";

export function startFactoryRun(raw: unknown, resumeAfter?: string) {
  const input = factoryStart.parse(raw);
  return atomic((effects) => {
    const db = getSqlite();
    const flow = getFactoryFlow(input.flow_id, input.project_id);
    const origin = `start:${input.key}`;
    const prior = db
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM factory_runs WHERE flow_id=? AND origin=?",
      )
      .get(flow.id, origin);
    if (prior) return viewRun(prior.id);
    if (input.revision !== undefined && input.revision !== flow.revision)
      throw new ConflictError("Flow changed since review");
    const project = projectForFactory(flow.project_id);
    const errors: string[] = [];
    const frozen = snapshotFactory(flow, errors);
    const selected = frozen[flow.id];
    if (errors.length || !selected) throw new ValidationError(errors.join("\n"));
    for (const item of Object.values(frozen))
      for (const node of Object.values(item.definition.nodes)) {
        if (node.kind === "agent" && node.inputs?.resume_from !== undefined) {
          const { resume_from, ...inputs } = node.inputs;
          node.inputs = inputs;
        }
      }
    if (resumeAfter) {
      const next = selected.definition.edges.filter(
        (e) => e.from === resumeAfter && selected.definition.nodes[e.to]?.kind === "agent",
      );
      const edge = next.length === 1 ? next[0] : undefined;
      const target = edge && selected.definition.nodes[edge.to];
      if (target && target.role !== "reviewer" && !target.outcomes?.includes("proposed"))
        target.inputs = { ...target.inputs, resume_from: resumeAfter };
    }
    if (input.budget?.seconds)
      selected.definition.limits.execution_timeout_secs = input.budget.seconds;
    if (input.budget?.tokens) selected.definition.limits.max_tokens = input.budget.tokens;
    const id = createRun(
      selected,
      {
        origin,
        input: input.input ?? {},
        taskId: input.task_id ?? null,
        cwd: project.scope ?? "",
        host: project.host,
        frozen: JSON.stringify(frozen),
      },
      nowSecs(),
      effects,
    );
    return viewRun(id);
  });
}

export function signalFactoryEvent(raw: unknown) {
  const input = factorySignal.parse(raw);
  return atomic(() => {
    const flow = getFactoryFlow(input.flow_id, input.project_id);
    const db = getSqlite();
    if (
      db
        .query("SELECT 1 FROM factory_events WHERE flow_id=? AND delivery=?")
        .get(flow.id, input.key)
    )
      return { accepted: false };
    const targets = db
      .query<{ id: string }, [string, string]>(
        "SELECT id FROM factory_runs WHERE flow_id=? AND correlation=? AND status='running' LIMIT 2",
      )
      .all(flow.id, input.correlation);
    if (targets.length > 1) throw new ConflictError("Ambiguous event correlation");
    const target = targets[0];
    if (!target) return { accepted: false };
    const graph = definition(runRow(target.id));
    if (!Object.values(graph.nodes).some((n) => n.kind === "event" && n.event === input.event))
      throw new ValidationError("No matching event");
    const saved = db
      .query(
        "INSERT INTO factory_events(id,flow_id,event,correlation,delivery,payload,received,run_id) VALUES(?,?,?,?,?,?,unixepoch(),?)",
      )
      .run(
        ulid(),
        flow.id,
        input.event,
        input.correlation,
        input.key,
        JSON.stringify(input.payload ?? {}),
        target.id,
      );
    return { accepted: saved.changes === 1 };
  });
}

export function answerFactoryRun(runId: string, raw: unknown) {
  const answer = factoryAnswer.parse(raw);
  return atomic((effects) => {
    const step = stepRow(answer.step_id);
    const row = runRow(runId);
    if (step.run_id !== runId || row.status !== "running") throw new ConflictError("Stale step");
    if (step.status === "waiting" && step.kind === "human" && step.child_id) {
      if (step.due !== null && step.due <= nowSecs()) throw new ConflictError("Approval expired");
      if (!declaredOutcomes(definition(row), step.node_id).includes(answer.outcome))
        throw new ValidationError("Undeclared answer");
      const store = new HumanRequestStore(getSqlite());
      const req = store.get(step.child_id);
      const result = store.respond(req.id, req.version, {
        kind: "question",
        answer: answer.outcome,
      });
      store.acknowledge(req.id, result.version);
    } else if (step.status === "uncertain") {
      if (!["passed", "failed"].includes(answer.outcome) || !answer.summary?.trim())
        throw new ValidationError(
          "Verify the external effect and record evidence before continuing",
        );
      resolveNotice(step.id);
    } else throw new ConflictError("Step is not awaiting a human decision");
    finishStep(step, answer, nowSecs(), effects);
    return viewRun(runId);
  });
}
export function cancelFactoryRun(id: string) {
  return atomic(() => {
    stopRun(runRow(id), nowSecs(), "Cancelled by user", "cancelled");
    return viewRun(id);
  });
}
