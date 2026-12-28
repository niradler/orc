import { ConflictError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { type FactoryDraft, type FactoryFlow, factoryDraft } from "@orcai/core/factory";
import { declaredOutcomes, type FlowDefinition, parseFlowDefinition } from "@orcai/core/flow";
import { ulid } from "@orcai/core/ids";
import { getSqlite } from "@orcai/db/client";
import { freezeFactoryAgent, validateFactoryAgent } from "./factory-agent.js";
import { freezeFactoryEffect, validateFactoryEffect } from "./factory-effects.js";

type StoredFlow = Omit<FactoryFlow, "definition"> & { definition: string };
type DraftRow = StoredFlow & {
  flow_id: string;
  changes: string;
  saved: number | null;
  fingerprint: string;
};
function fingerprint(flow: FactoryFlow, errors: string[]) {
  const { id, revision, project_id, definition } = flow;
  const frozen = snapshotFactory({ id, revision, project_id, definition }, errors);
  return new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([projectForFactory(flow.project_id), frozen]))
    .digest("hex");
}
export function projectForFactory(id: string) {
  const p = getSqlite()
    .query<{ scope: string | null; host: string | null; max_workers: number | null }, [string]>(
      "SELECT scope,host,max_workers FROM projects WHERE id=? AND status='active'",
    )
    .get(id);
  if (!p) throw new NotFoundError("Active project", id);
  return p;
}

function decode(row: StoredFlow): FactoryFlow {
  return {
    id: row.id,
    revision: row.revision,
    project_id: row.project_id,
    definition: JSON.parse(row.definition),
  };
}

export function getFactoryFlow(id: string, project?: string): FactoryFlow {
  const row = getSqlite()
    .query<StoredFlow, [string]>("SELECT * FROM factory_flows WHERE id=?")
    .get(id);
  if (!row || (project && row.project_id !== project)) throw new NotFoundError("Flow", id);
  return decode(row);
}

export function listFactoryFlows(project?: string) {
  return getSqlite()
    .query<StoredFlow, [string | null]>(
      "SELECT * FROM factory_flows WHERE project_id=coalesce(?,project_id) ORDER BY updated_at DESC,id LIMIT 250",
    )
    .all(project ?? null)
    .map(decode);
}

export function snapshotFactory(root: FactoryFlow, errors: string[]) {
  const frozen: Record<string, FactoryFlow> = {};
  const project = projectForFactory(root.project_id);
  const visit = (flow: FactoryFlow, path: string[]) => {
    if (path.includes(flow.id) || path.length >= 8) {
      errors.push("Subflow recursion or depth above eight");
      return;
    }
    if (Object.hasOwn(frozen, flow.id)) return;
    if (Object.keys(frozen).length >= 64) {
      errors.push("Maximum 64 referenced flows");
      return;
    }
    const def = structuredClone(flow.definition);
    frozen[flow.id] = { ...flow, definition: def };
    for (const [id, node] of Object.entries(def.nodes)) {
      try {
        if (["agent", "command"].includes(node.kind) && !project.scope)
          errors.push(`${id}: configure a project workspace`);
        if ((node.kind === "agent" || node.kind === "human") && !declaredOutcomes(def, id).length)
          errors.push(`${id}: declare at least one outcome`);
        if (node.kind === "agent") {
          const issues = validateFactoryAgent(node, root.project_id);
          errors.push(...issues.map((s) => `${id}: ${s}`));
          if (!issues.length) def.nodes[id] = freezeFactoryAgent(node, root.project_id);
        }
        if (node.kind === "job" || node.kind === "notify") {
          const issues = validateFactoryEffect(node, root.project_id);
          errors.push(...issues.map((s) => `${id}: ${s}`));
          if (!issues.length) def.nodes[id] = freezeFactoryEffect(node, root.project_id);
        }
        if (node.kind === "subflow" && node.flow_id)
          visit(getFactoryFlow(node.flow_id, root.project_id), [...path, flow.id]);
      } catch (e) {
        errors.push(`${id}: ${e instanceof Error ? e.message : "Unavailable capability"}`);
      }
    }
  };
  visit(root, []);
  return frozen;
}

function draftRow(id: string) {
  const row = getSqlite()
    .query<DraftRow, [string]>("SELECT * FROM factory_drafts WHERE id=?")
    .get(id);
  if (!row) throw new NotFoundError("Draft", id);
  return row;
}

export function getFactoryDraft(id: string): FactoryDraft {
  const row = draftRow(id);
  const decoded = decode(row);
  const errors: string[] = [];
  if (fingerprint({ ...decoded, id: row.flow_id }, errors) !== row.fingerprint)
    errors.push("Referenced configuration changed. Preview again before saving.");
  return { ...decoded, flow_id: row.flow_id, changes: JSON.parse(row.changes), errors };
}

function changes(old: FlowDefinition | undefined, next: FlowDefinition) {
  const changed: string[] = [];
  for (const key of new Set([...Object.keys(old?.nodes ?? {}), ...Object.keys(next.nodes)])) {
    if (JSON.stringify(old?.nodes[key]) !== JSON.stringify(next.nodes[key]))
      changed.push(
        `${!old?.nodes[key] ? "Added" : !next.nodes[key] ? "Removed" : "Updated"} ${key}`,
      );
    const routes = (def?: FlowDefinition) => def?.edges.filter((e) => e.from === key) ?? [];
    if (JSON.stringify(routes(old)) !== JSON.stringify(routes(next)))
      changed.push(
        `${key} → ${
          routes(next)
            .map((e) => e.to)
            .join(", ") || "none"
        }`,
      );
  }
  if (old && JSON.stringify(old.limits) !== JSON.stringify(next.limits))
    changed.push("Execution limits changed");
  if (old && old.entry !== next.entry) changed.push(`Entry → ${next.entry}`);
  return changed;
}

export function previewFactory(raw: unknown): FactoryDraft {
  const input = factoryDraft.parse(raw);
  projectForFactory(input.project_id);
  if (input.copy_from && input.flow_id) throw new ValidationError("Copies require a new flow ID");
  const current = input.flow_id ? getFactoryFlow(input.flow_id, input.project_id) : null;
  if (current && current.revision !== input.revision)
    throw new ConflictError("Reload the current flow revision");
  const copy = input.copy_from ? getFactoryFlow(input.copy_from) : null;
  const graph: Record<string, unknown> = { ...copy?.definition, ...input.definition };
  // Rework in a saved flow normally continues the specialist's conversation.
  // File flows retain their existing fresh-session default.
  const limits = graph.limits;
  if (limits === undefined || (limits && typeof limits === "object" && !Array.isArray(limits))) {
    graph.limits = { reset_on_revisit: false, ...limits };
  }
  const parsed = parseFlowDefinition(graph, true);
  if (!parsed.ok) throw new ValidationError(parsed.errors.slice(0, 20).join("\n"));
  for (const node of Object.values(parsed.definition.nodes)) delete node.reference_hash;
  const id = ulid();
  const flow_id = current?.id ?? ulid();
  const revision = current?.revision ?? 0;
  const hash = fingerprint(
    { id: flow_id, project_id: input.project_id, revision, definition: parsed.definition },
    [],
  );
  getSqlite()
    .query(
      "INSERT INTO factory_drafts(id,project_id,flow_id,revision,definition,changes,created_at,fingerprint) VALUES(?,?,?,?,?,?,unixepoch(),?)",
    )
    .run(
      id,
      input.project_id,
      flow_id,
      revision,
      JSON.stringify(parsed.definition),
      JSON.stringify(changes(current?.definition ?? copy?.definition, parsed.definition)),
      hash,
    );
  return getFactoryDraft(id);
}

export function saveFactory(id: string) {
  const db = getSqlite();
  return db
    .transaction(() => {
      const row = draftRow(id);
      if (row.saved !== null) return { id: row.flow_id, revision: row.saved };
      const draft = getFactoryDraft(id);
      const parsed = parseFlowDefinition(draft.definition, true);
      if (!parsed.ok || draft.errors.length)
        throw new ValidationError((!parsed.ok ? parsed.errors : draft.errors).join("\n"));
      const { name } = draft.definition;
      if (
        db
          .query("SELECT 1 FROM factory_flows WHERE project_id=? AND name=? AND id<>?")
          .get(row.project_id, name, row.flow_id)
      )
        throw new ConflictError("Flow name already used in this project");
      const revision = row.revision + 1;
      if (!row.revision)
        db.query(
          "INSERT INTO factory_flows(id,project_id,name,definition,revision,updated_at) VALUES(?,?,?,?,?,unixepoch())",
        ).run(row.flow_id, row.project_id, name, row.definition, revision);
      else if (
        !db
          .query(
            "UPDATE factory_flows SET revision=?,name=?,definition=?,updated_at=unixepoch() WHERE id=? AND revision=?",
          )
          .run(revision, name, row.definition, row.flow_id, row.revision).changes
      )
        throw new ConflictError("This draft is stale. Preview the latest revision.");
      db.query("UPDATE factory_drafts SET saved=? WHERE id=?").run(revision, id);
      return { id: row.flow_id, revision };
    })
    .immediate();
}
