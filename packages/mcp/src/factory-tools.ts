import { ForbiddenError } from "@orc/core/errors";
import { factoryDraft, factorySignal, factorySimulation, factoryStart } from "@orc/core/factory";
import { z } from "zod";
import { orcApi } from "./api-client.js";

const id = z.string().trim().min(1).max(128);
const project = id.describe("Project name. Use the project the user chose for this flow.");
const draft = z.strictObject({ draft_id: id });
const run = z.strictObject({ run_id: id });
export const factoryTools = [
  {
    name: "flow_catalog",
    description:
      "Read saved flows and their exact definitions across projects, or filter by project. Includes stable IDs and revisions.",
    inputSchema: z.strictObject({ project: project.optional() }),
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

export async function callFactoryTool(
  name: string,
  args: unknown,
  resolve: (name: string) => string,
  level: () => Promise<number>,
  scopes?: readonly string[],
) {
  const tool = factoryTools.find((t) => t.name === name);
  if (!tool) return;
  const input = tool.inputSchema.parse(args);
  if (["flow_save", "flow_run", "flow_signal", "flow_cancel"].includes(name) && (await level()) < 4)
    throw new ForbiddenError(
      "This session cannot control executable flows. Use the authenticated review action or a session allowed to execute commands.",
    );
  const { project, draft_id, run_id, ...rest } = input as Record<string, unknown>;
  const data = project ? { ...rest, project_id: resolve(String(project)) } : rest;
  const draft = `/factory/drafts/${encodeURIComponent(String(draft_id))}`;
  const run = `/factory/runs/${encodeURIComponent(String(run_id))}`;
  if (scopes) {
    // Connection projects default lists. Explicit project and copy targets
    // follow the same global selection rules as other ORC tools.
    if (!project && (name === "flow_catalog" || name === "flow_runs")) {
      const key = name === "flow_catalog" ? "flows" : "runs";
      const list: unknown[] = [];
      for (const project_id of scopes) {
        const filters = new URLSearchParams({ project_id });
        for (const [k, v] of Object.entries(rest)) filters.set(k, String(v));
        const page = await orcApi<Record<string, unknown[]>>("GET", `/factory/${key}?${filters}`);
        list.push(...(page[key] ?? []));
      }
      return { [key]: list };
    }
  }
  const query = new URLSearchParams();
  if (name === "flow_catalog" || name === "flow_runs")
    for (const [k, v] of Object.entries(data)) query.set(k, String(v));
  switch (name) {
    case "flow_draft":
      return orcApi("GET", draft);
    case "flow_catalog":
      return orcApi("GET", `/factory/flows?${query}`);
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
    case "flow_runs":
      return orcApi("GET", `/factory/runs?${query}`);
    case "flow_cancel":
      return orcApi("POST", `${run}/cancel`, { body: {} });
    case "flow_signal":
      return orcApi("POST", "/factory/events", { body: data });
  }
}
