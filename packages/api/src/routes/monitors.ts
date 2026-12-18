import { createRoute, z } from "@hono/zod-openapi";
import { changes } from "@orcai/core/changes";
import { MonitorCreateSchema, MonitorSchema } from "@orcai/core/monitors";
import { getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";
import {
  createMonitor,
  inspectMonitor,
  monitorOwner,
  monitorOwnerInfo,
  stopMonitor,
} from "../monitors.js";

const app = createRouter();
app.use("/monitors", bodyLimit({ maxSize: 98304 }));
const id = z.string().trim().min(1).max(200);
const params = z.object({ id });
const response = {
  description: "Session monitor",
  content: { "application/json": { schema: z.object({ monitor: MonitorSchema }) } },
};

app.openapi(
  createRoute({
    method: "post",
    path: "/monitors",
    tags: ["Monitors"],
    summary: "Start a managed command or monitor a linked PR or job",
    request: {
      body: { required: true, content: { "application/json": { schema: MonitorCreateSchema } } },
    },
    responses: { 201: response },
  }),
  async (c) =>
    c.json(
      { monitor: await createMonitor(c.req.valid("json"), c.req.header("X-ORC-Session")) },
      201,
    ),
);

app.openapi(
  createRoute({
    method: "get",
    path: "/monitors",
    tags: ["Monitors"],
    summary: "List a session's monitors",
    request: { query: z.object({ session_id: id }) },
    responses: {
      200: {
        description: "Session monitors",
        content: {
          "application/json": {
            schema: z.object({
              owner: z.object({
                session_id: id,
                project_id: id.nullable(),
                can_queue: z.boolean(),
              }),
              monitors: z.array(MonitorSchema),
            }),
          },
        },
      },
    },
  }),
  (c) => {
    const owner = monitorOwner(c.req.valid("query").session_id, c.req.header("X-ORC-Session"));
    return c.json(
      {
        owner: monitorOwnerInfo(owner),
        monitors: new MonitorStore(getSqlite()).list(owner.canonicalId, owner.gateway?.id),
      },
      200,
    );
  },
);

function authorizedStore(id: string, caller?: string) {
  const store = new MonitorStore(getSqlite());
  if (caller) monitorOwner(store.get(id).session_id, caller);
  return store;
}

app.openapi(
  createRoute({
    method: "get",
    path: "/monitors/{id}",
    tags: ["Monitors"],
    summary: "Inspect a monitor",
    request: { params },
    responses: {
      200: {
        description: "Monitor and optional command output",
        content: {
          "application/json": {
            schema: z.object({
              monitor: MonitorSchema,
              elapsed_secs: z.number(),
              command: z
                .object({
                  status: z.string().optional(),
                  exit_code: z.number().nullable().optional(),
                  log_path: z.string().optional(),
                  log_tail: z.string(),
                  log_truncated: z.boolean(),
                  log_size_bytes: z.number(),
                })
                .optional(),
            }),
          },
        },
      },
    },
  }),
  (c) => {
    const { id } = c.req.valid("param");
    const store = authorizedStore(id, c.req.header("X-ORC-Session"));
    return c.json(inspectMonitor(store.get(id)), 200);
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/monitors/{id}/stop",
    tags: ["Monitors"],
    summary: "Stop a monitor and any command it owns",
    request: { params },
    responses: { 200: response },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const caller = c.req.header("X-ORC-Session");
    const monitor = await stopMonitor(authorizedStore(id, caller), id, caller ?? "user");
    changes.publish("session-messages");
    return c.json({ monitor }, 200);
  },
);

export { app as monitorsRouter };
