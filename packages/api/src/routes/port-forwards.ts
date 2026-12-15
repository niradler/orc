import { createRoute, z } from "@hono/zod-openapi";
import { ForbiddenError, NotFoundError } from "@orcai/core/errors";
import {
  PortForwardIdSchema,
  PortForwardInputSchema,
  PortForwardPageSchema,
  PortForwardSchema,
} from "@orcai/core/port-proxy";
import { recordAudit } from "../lib/audit-actor.js";
import { createRouter } from "../lib/router.js";
import { portProxy } from "../port-proxy/manager.js";
import { resolveSessionRef } from "../sessions/resolve.js";

const app = createRouter();
const params = z.object({ sessionId: z.string().min(1).max(200) });
const response = { "application/json": { schema: PortForwardSchema } };

function session(id: string, projectIds?: string): string {
  const resolved = resolveSessionRef(id);
  if (!resolved) throw new NotFoundError("Session", id);
  const project = resolved.thread?.projectId ?? resolved.gateway?.project_id ?? null;
  if (projectIds && (!project || !projectIds.split(",").includes(project)))
    throw new ForbiddenError("Session outside selected projects");
  if (resolved.thread?.host || resolved.gateway?.execution_host)
    throw new ForbiddenError("Only dev servers on the ORC API host can be forwarded");
  return resolved.canonicalId;
}

app.openapi(
  createRoute({
    method: "get",
    path: "/sessions/{sessionId}/port-forwards",
    tags: ["Sessions"],
    summary: "List temporary dev-port forwards and available routing modes",
    request: { params, query: z.object({ project_ids: z.string().optional() }) },
    responses: {
      200: {
        description: "Forward leases",
        content: { "application/json": { schema: PortForwardPageSchema } },
      },
    },
  }),
  (c) =>
    c.json(
      portProxy.list(session(c.req.valid("param").sessionId, c.req.valid("query").project_ids)),
      200,
    ),
);

app.openapi(
  createRoute({
    method: "post",
    path: "/sessions/{sessionId}/port-forwards",
    tags: ["Sessions"],
    summary: "Forward an allowed loopback dev port with a routing mode and TTL",
    request: {
      params,
      query: z.object({ project_ids: z.string().optional() }),
      body: { content: { "application/json": { schema: PortForwardInputSchema } } },
    },
    responses: { 201: { description: "Forward lease", content: response } },
  }),
  (c) => {
    const forward = portProxy.create(
      session(c.req.valid("param").sessionId, c.req.valid("query").project_ids),
      c.req.valid("json"),
    );
    recordAudit(c, {
      action: "port_proxy.created",
      session_id: forward.session_id,
      subject_ids: [forward.id],
      snapshot: { port: forward.port, mode: forward.mode, expires_at: forward.expires_at },
    });
    return c.json(forward, 201);
  },
);

app.openapi(
  createRoute({
    method: "delete",
    path: "/sessions/{sessionId}/port-forwards/{id}",
    tags: ["Sessions"],
    summary: "Revoke a forward and its active connections without stopping the dev server",
    request: {
      params: params.extend({ id: PortForwardIdSchema }),
      query: z.object({ project_ids: z.string().optional() }),
    },
    responses: { 204: { description: "Forward stopped" } },
  }),
  (c) => {
    const { sessionId, id } = c.req.valid("param");
    const canonical = session(sessionId, c.req.valid("query").project_ids);
    portProxy.stop(id, canonical);
    recordAudit(c, {
      action: "port_proxy.stopped",
      session_id: canonical,
      subject_ids: [id],
      snapshot: {},
    });
    return c.body(null, 204);
  },
);

export { app as portForwardsRouter };
