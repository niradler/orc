import { createRoute, z } from "@hono/zod-openapi";
import {
  factoryAnswer,
  factoryDraft,
  factorySignal,
  factorySimulation,
  factoryStart,
  factoryTrace,
  simulateFactory,
} from "@orcai/core/factory";
import { LoopPositionSchema } from "@orcai/core/flow";
import {
  answerFactoryRun,
  cancelFactoryRun,
  signalFactoryEvent,
  startFactoryRun,
} from "@orcai/runner/factory";
import {
  getFactoryDraft,
  getFactoryFlow,
  listFactoryFlows,
  previewFactory,
  saveFactory,
} from "@orcai/runner/factory-catalog";
import { listFactoryRuns, viewRun } from "@orcai/runner/factory-ledger";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";

const app = createRouter();
app.use("/factory/*", bodyLimit({ maxSize: 512 * 1024 }));
const id = z.string().min(1).max(128);
const params = z.object({ id });
const tags = ["Factory flows"];
const record = z.record(z.string(), z.unknown());
const flow = z.object({ id, project_id: id, revision: z.number(), definition: record });
const draft = flow.extend({
  flow_id: id,
  errors: z.array(z.string()),
  changes: z.array(z.string()),
});
const step = z.object({
  loop: LoopPositionSchema.optional(),
  id,
  node_id: id,
  status: z.string(),
  attempt: z.number(),
  session_id: id.nullable(),
  activity_at: z.number().nullable(),
  phase: z.string().nullable(),
  diagnostic: z.string().nullable(),
  child_id: id.nullable(),
  job_run_id: id.nullable(),
  due: z.number().nullable(),
  task_id: id.nullable(),
  tokens: z.number(),
  summary: z.string().nullable(),
  reason: z.string().nullable(),
  outcome: z.string().nullable(),
  evidence: z.array(z.string()),
  started_at: z.number().nullable(),
  ended_at: z.number().nullable(),
});
const run = flow.extend({
  flow_id: id,
  status: z.string(),
  task_id: id.nullable(),
  task_ids: z.array(id),
  parent_id: id.nullable(),
  reason: z.string().nullable(),
  tokens: z.number(),
  steps: z.array(step),
  elapsed_secs: z.number(),
  started_at: z.number(),
  ended_at: z.number().nullable(),
});
const json = <S extends z.ZodType>(schema: S) => ({ content: { "application/json": { schema } } });
const body = <S extends z.ZodType>(schema: S) => ({ ...json(schema), required: true });
const reply = <S extends z.ZodType>(schema: S) => ({
  200: { description: "Result", ...json(schema) },
});

app.openapi(
  createRoute({
    method: "get",
    path: "/factory/flows",
    tags,
    summary: "Browse saved project flows",
    request: { query: z.object({ project_id: id.optional() }) },
    responses: reply(z.object({ flows: z.array(flow) })),
  }),
  (c) => c.json({ flows: listFactoryFlows(c.req.valid("query").project_id) }, 200),
);
app.openapi(
  createRoute({
    method: "get",
    path: "/factory/flows/{id}",
    tags,
    summary: "Inspect saved definition",
    request: { params },
    responses: reply(flow),
  }),
  (c) => c.json(getFactoryFlow(c.req.valid("param").id), 200),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/drafts",
    tags,
    summary: "Review a new definition, revision or project copy",
    request: { body: body(factoryDraft) },
    responses: reply(draft),
  }),
  (c) => c.json(previewFactory(c.req.valid("json")), 200),
);
app.openapi(
  createRoute({
    method: "get",
    path: "/factory/drafts/{id}",
    tags,
    summary: "Load review and current capabilities",
    request: { params },
    responses: reply(draft),
  }),
  (c) => c.json(getFactoryDraft(c.req.valid("param").id), 200),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/drafts/{id}/save",
    tags,
    summary: "Commit exactly the reviewed draft without triggering it",
    request: { params },
    responses: reply(z.object({ id, revision: z.number() })),
  }),
  (c) => c.json(saveFactory(c.req.valid("param").id), 200),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/drafts/{id}/simulate",
    tags,
    summary: "Trace outcomes without dispatching workers",
    request: { params, body: body(factorySimulation) },
    responses: reply(factoryTrace),
  }),
  (c) =>
    c.json(
      simulateFactory(getFactoryDraft(c.req.valid("param").id).definition, c.req.valid("json")),
      200,
    ),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/runs",
    tags,
    summary: "Start a frozen run using an idempotency key",
    request: { body: body(factoryStart) },
    responses: reply(run),
  }),
  (c) => c.json(startFactoryRun(c.req.valid("json")), 200),
);
app.openapi(
  createRoute({
    method: "get",
    path: "/factory/runs",
    tags,
    summary: "List runs with their linked tasks and steps",
    request: {
      query: z.object({
        project_id: id.optional(),
        task_id: id.optional(),
        flow_id: id.optional(),
      }),
    },
    responses: reply(z.object({ runs: z.array(run) })),
  }),
  (c) => c.json({ runs: listFactoryRuns(c.req.valid("query")) }, 200),
);
app.openapi(
  createRoute({
    method: "get",
    path: "/factory/runs/{id}",
    tags,
    summary: "Read run and step history",
    request: { params },
    responses: reply(run),
  }),
  (c) => c.json(viewRun(c.req.valid("param").id), 200),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/runs/{id}/answer",
    tags,
    summary: "Answer a human gate or reconcile an interrupted action",
    request: { params, body: body(factoryAnswer) },
    responses: reply(run),
  }),
  (c) => c.json(answerFactoryRun(c.req.valid("param").id, c.req.valid("json")), 200),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/runs/{id}/cancel",
    tags,
    summary: "Cancel the run and its active child flows",
    request: { params },
    responses: reply(run),
  }),
  (c) => c.json(cancelFactoryRun(c.req.valid("param").id), 200),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/factory/events",
    tags,
    summary: "Submit an authenticated correlated delivery",
    request: { body: body(factorySignal) },
    responses: reply(z.object({ accepted: z.boolean() })),
  }),
  (c) => c.json(signalFactoryEvent(c.req.valid("json")), 200),
);

export { app as factoryRouter };
