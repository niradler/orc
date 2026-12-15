import { ASSISTANT_ID } from "@orcai/core/chat";
import { ConflictError, ForbiddenError, ValidationError } from "@orcai/core/errors";
import {
  type FactoryDraft,
  type FactoryFlow,
  factoryDraft,
  factorySignal,
  factorySimulation,
  factoryStart,
} from "@orcai/core/factory";
import { flowTemplates, templateCatalog } from "@orcai/core/flow-templates";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { AgentProjectAccess } from "@orcai/db/session-messages";
import { z } from "zod";
import { orcApi } from "./api-client.js";
import { waitForInlineResponse } from "./elicit.js";

const id = z.string().trim().min(1).max(128);
const project = id.describe("Project name. Use the project the user chose for this flow.");
const draft = z.strictObject({ draft_id: id });
const run = z.strictObject({ run_id: id });
export const factoryTools = [
  {
    name: "flow_catalog",
    description:
      "List saved flows and revisions, optionally by project. Set templates=true for bundled starters and sample evidence. Clone with flow_preview, copy_from set to the template ID and definition containing a new name.",
    inputSchema: z.strictObject({ project: project.optional(), templates: z.boolean().optional() }),
    projectDefault: false,
  },
  {
    name: "flow_preview",
    description:
      'Preview a saved flow without execution. Example definition {"name":"check","entry":"test","nodes":{"test":{"kind":"command","command":"bun test"},"done":{"kind":"terminal"}},"edges":[{"from":"test","to":"done","when":{"outcome":"passed"}}]}. Use named nodes (agent, command, job, human, gate, task, timer, event, notify, subflow, terminal), ordered edges, max_visits on steps, limits.execution_timeout_secs and limits.max_tokens. For edits supply flow_id and revision. For duplication supply copy_from. Read orc-platform references/factory.md for details.',
    inputSchema: factoryDraft.omit({ project_id: true }).extend({ project }),
    projectDefault: false,
  },
  {
    name: "flow_draft",
    description:
      "Read the exact draft definition, validation errors and changes before revising, simulating or saving.",
    inputSchema: draft,
  },
  {
    name: "flow_simulate",
    description:
      "Simulate a draft without running tools. Map each node ID to outcomes in visit order. Stops at the first unspecified outcome.",
    inputSchema: factorySimulation.extend({ draft_id: id }),
  },
  {
    name: "flow_save",
    description:
      "Commit a reviewed flow draft to the project catalog after user confirmation. Supply the draft_id returned by flow_preview. Returns the definition ID and revision. This operation leaves existing runs and triggers unchanged. Preview again if the draft is stale.",
    inputSchema: draft,
  },
  {
    name: "flow_run",
    description:
      "Start an approved saved flow with a stable unique key. Reuse that key on retry. Optional task_id, input, and budget in seconds and tokens. Return FlowPreview with runId to monitor.",
    inputSchema: factoryStart.omit({ project_id: true }).extend({ project }),
    projectDefault: false,
  },
  {
    name: "flow_inspect",
    description:
      "Read the exact saved run, linked tasks, step visits, evidence, budgets, and waiting reasons.",
    inputSchema: run,
  },
  {
    name: "flow_runs",
    description: "Find saved flow runs by task or project.",
    inputSchema: z.strictObject({
      project: project.optional(),
      task_id: id.optional(),
      flow_id: id.optional(),
    }),
  },
  {
    name: "flow_signal",
    description:
      "Deliver an authenticated correlated event once to a saved flow. Reuse delivery key on retry. Human approvals are separate.",
    inputSchema: factorySignal.omit({ project_id: true }).extend({ project }),
    projectDefault: false,
  },
  {
    name: "flow_cancel",
    description: "Stop an active saved flow and its child runs.",
    inputSchema: run,
  },
] as const;

// Only the built-in Assistant's active chat may request a single exception.
// Never derive authority from a worker's lineage or a model-supplied session ID.
export async function approveAssistantFlow(
  name: string,
  caller: string | null | undefined,
  level: number,
  path: string,
  data: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const scheduling = name === "job_create" || name === "job_update";
  const db = getSqlite();
  const chats = new ChatStore(db);
  const thread = caller ? chats.get(caller) : null;
  const turn = thread?.turn;
  if (
    !thread ||
    thread.assistant?.id !== ASSISTANT_ID ||
    turn?.status !== "running" ||
    level < 1 ||
    (!scheduling && name !== "flow_save" && name !== "flow_run")
  )
    throw new ForbiddenError(
      "This session cannot control executable flows. Use the authenticated review action or a session allowed to execute commands.",
    );
  const saving = name === "flow_save";
  const flow = await orcApi<FactoryDraft | FactoryFlow>("GET", path);
  if ("errors" in flow && flow.errors.length) throw new ValidationError(flow.errors.join("; "));
  if (!saving && flow.project_id !== data.project_id)
    throw new ForbiddenError("Flow belongs to a different project.");
  if (!saving && data.revision !== undefined && data.revision !== flow.revision)
    throw new ConflictError("Flow revision changed.");
  const project = db
    .query<{ name: string; scope: string | null; host: string | null }, [string]>(
      "SELECT name,scope,host FROM projects WHERE id=? AND status='active'",
    )
    .get(flow.project_id);
  if (!project) throw new ValidationError("Flow project unavailable");
  signal?.throwIfAborted();
  const store = new HumanRequestStore(db);
  const request = store.create({
    origin: {
      session_id: thread.id,
      chat_thread_id: thread.id,
      backend: thread.backend,
      request_id: crypto.randomUUID(),
    },
    project_id: flow.project_id,
    kind: "approval",
    title: scheduling
      ? "Approve this learning schedule?"
      : saving
        ? "Save this Flow?"
        : "Run this Flow?",
    prompt: scheduling
      ? `${name === "job_create" ? "Create" : "Update"} recurring learning for ${JSON.stringify(project.name)} (${flow.project_id}), flow ${JSON.stringify(flow.definition.name)} revision ${flow.revision}. This may spend model tokens. Publication requires separate authority.\n${JSON.stringify(data)}`
      : `${saving ? "Save" : "Run"} "${flow.definition.name}" in ${project.name} (${flow.project_id}). ${saving ? "This updates the catalog used by future runs." : `This executes revision ${flow.revision} with the configured project permissions.`}`,
    action: {
      tool: name,
      input: { ...data, review: flow },
      cwd: project.scope ?? thread.cwd,
      host: project.host ?? "local",
    },
    deliver_to_session: false,
    expires_in_seconds: 120,
    notify: [],
    choices: [],
    multi_select: false,
  });
  const answer = await waitForInlineResponse(store, request.id, 120000, signal);
  const current = chats.get(thread.id);
  if (
    answer?.kind !== "approval" ||
    !answer.approved ||
    signal?.aborted ||
    current?.assistant?.id !== ASSISTANT_ID ||
    current.turn?.runId !== turn.runId ||
    current.turn.status !== "running" ||
    current.config.permissionMode !== thread.config.permissionMode
  )
    throw new ForbiddenError("Flow action denied, expired or no longer current.");
  new AgentProjectAccess(db, thread.id).require(flow.project_id);
  return flow.revision;
}

export async function callFactoryTool(
  name: string,
  args: unknown,
  resolve: (name: string) => string,
  level: () => Promise<number>,
  scopes?: readonly string[],
  caller?: string | null,
  signal?: AbortSignal,
) {
  const tool = factoryTools.find((t) => t.name === name);
  if (!tool) return;
  const input = tool.inputSchema.parse(args);
  const { project, draft_id, run_id, ...rest } = input as Record<string, unknown>;
  const projectId = project ? resolve(String(project)) : undefined;
  const db = getSqlite();
  const access = new AgentProjectAccess(db, caller);
  access.require(projectId);
  // A copy can read another project. Draft and run handles have no project argument.
  if (access.excludedProjectIds.length) {
    const requireOwner = (
      table: "factory_flows" | "factory_drafts" | "factory_runs" | "tasks",
      id: unknown,
    ) => {
      if (typeof id !== "string") return;
      const row = db
        .query<{ project_id: string | null }, [string]>(
          `SELECT project_id FROM ${table} WHERE id=?`,
        )
        .get(id);
      access.require(row?.project_id);
    };
    requireOwner("factory_flows", rest.copy_from);
    requireOwner("factory_flows", rest.flow_id);
    requireOwner("factory_drafts", draft_id);
    requireOwner("factory_runs", run_id);
    requireOwner("tasks", rest.task_id);
  }
  const data: Record<string, unknown> = projectId ? { ...rest, project_id: projectId } : rest;
  const draft = `/factory/drafts/${encodeURIComponent(String(draft_id))}`;
  const run = `/factory/runs/${encodeURIComponent(String(run_id))}`;
  if (["flow_save", "flow_run", "flow_signal", "flow_cancel"].includes(name)) {
    const rank = await level();
    if (rank < 4) {
      const revision = await approveAssistantFlow(
        name,
        caller,
        rank,
        name === "flow_save" ? draft : `/factory/flows/${encodeURIComponent(String(rest.flow_id))}`,
        name === "flow_save" ? { draft_id } : data,
        signal,
      );
      if (name === "flow_run") data.revision = revision;
    }
  }
  if (name === "flow_catalog") {
    if (rest.templates) return { templates: templateCatalog() };
    delete rest.templates;
  }
  if (
    name === "flow_preview" &&
    typeof rest.copy_from === "string" &&
    rest.copy_from.startsWith("template:")
  ) {
    const source = flowTemplates.find((t) => t.id === rest.copy_from);
    if (!source || rest.flow_id || rest.revision !== undefined)
      throw new ValidationError("Choose a bundled template and a new flow");
    data.definition = { ...source.definition, ...(rest.definition as Record<string, unknown>) };
    delete data.copy_from;
  }
  if (name === "flow_catalog" || name === "flow_runs") {
    const key = name === "flow_catalog" ? "flows" : "runs";
    const list: unknown[] = [];
    for (const scope of projectId ? [projectId] : (scopes ?? [undefined])) {
      if (!access.allows(scope)) continue;
      const filters = new URLSearchParams();
      if (scope) filters.set("project_id", scope);
      for (const [k, v] of Object.entries(rest)) filters.set(k, String(v));
      const page = await orcApi<Record<string, { project_id: string }[]>>(
        "GET",
        `/factory/${key}?${filters}`,
      );
      list.push(...(page[key] ?? []).filter((row) => access.allows(row.project_id)));
    }
    return { [key]: list };
  }
  switch (name) {
    case "flow_draft":
      return orcApi("GET", draft);
    case "flow_preview":
      return orcApi("POST", "/factory/drafts", { body: data });
    case "flow_save":
      return orcApi("POST", `${draft}/save`, { body: {} });
    case "flow_simulate":
      return orcApi("POST", `${draft}/simulate`, { body: rest });
    case "flow_run":
      return orcApi("POST", "/factory/runs", { body: data });
    case "flow_inspect":
      return orcApi("GET", run);
    case "flow_cancel":
      return orcApi("POST", `${run}/cancel`, { body: {} });
    case "flow_signal":
      return orcApi("POST", "/factory/events", { body: data });
  }
}
