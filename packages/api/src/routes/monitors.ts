import { createRoute, z } from "@hono/zod-openapi";
import { changes } from "@orc/core/changes";
import { MonitorCreateSchema, MonitorSchema } from "@orc/core/monitors";
import { getSqlite } from "@orc/db/client";
import { MonitorStore } from "@orc/db/monitors";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";
import { createMonitor, monitorOwner, monitorOwnerInfo } from "../monitors.js";

const app = createRouter();
app.use("/monitors", bodyLimit({ maxSize: 8192 }));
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
    summary: "Watch a linked pull request or existing job",
    request: {
      body: { required: true, content: { "application/json": { schema: MonitorCreateSchema } } },
    },
    responses: { 201: response },
  }),
  (c) =>
    c.json({ monitor: createMonitor(c.req.valid("json"), c.req.header("X-ORC-Session")) }, 201),
);

app.openapi(
  createRoute({
    method: "get",
    path: "/monitors",
    tags: ["Monitors"],
    summary: "List a session's watches",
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
    responses: { 200: response },
  }),
  (c) => {
    const { id } = c.req.valid("param");
    return c.json({ monitor: authorizedStore(id, c.req.header("X-ORC-Session")).get(id) }, 200);
  },
);

app.openapi(
  createRoute({
    method: "delete",
    path: "/monitors/{id}",
    tags: ["Monitors"],
    summary: "Clear a watch and its pending notifications without stopping its source",
    request: { params },
    responses: {
      200: {
        description: "Watch cleared",
        content: { "application/json": { schema: z.object({ cleared: z.literal(true) }) } },
      },
    },
  }),
  (c) => {
    const { id } = c.req.valid("param");
    const caller = c.req.header("X-ORC-Session");
    authorizedStore(id, caller).clear(id, caller ?? "user");
    changes.publish("session-messages");
    return c.json({ cleared: true as const }, 200);
  },
);

for (const action of ["pause", "resume", "stop"] as const) {
  app.openapi(
    createRoute({
      method: "post",
      path: `/monitors/{id}/${action}`,
      tags: ["Monitors"],
      summary: `Monitor control: ${action}`,
      request: { params },
      responses: { 200: response },
    }),
    (c) => {
      const { id } = c.req.valid("param");
      const caller = c.req.header("X-ORC-Session");
      return c.json(
        { monitor: authorizedStore(id, caller).control(id, action, caller ?? "user") },
        200,
      );
    },
  );
}

export { app as monitorsRouter };
