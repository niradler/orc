import { createRoute, z } from "@hono/zod-openapi";
import { ForbiddenError, UnauthorizedError } from "@orcai/core/errors";
import { TeamChangeResultSchema, TeamChangeSchema, TeamSettingsSchema } from "@orcai/core/team";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientOrigin } from "../lib/client-origin.js";
import { createRouter } from "../lib/router.js";
import { audit, authenticate, edit, issueJwt, requireAuth, settings } from "../team/access.js";
import { peerTaskSchema } from "../team/send.js";
import { agentCard, PeerCall, receive } from "../team/tasks.js";

export const teamRouter = createRouter();
const tags = ["Team"];
teamRouter.use("/settings/team", bodyLimit({ maxSize: 16384 }), async (c, next) => {
  requireAuth();
  if (c.req.header("X-ORC-Session") !== undefined)
    throw new ForbiddenError("Team settings require an operator.");
  c.header("Cache-Control", "no-store");
  await next();
});
teamRouter.openapi(
  createRoute({
    method: "get",
    path: "/settings/team",
    tags,
    summary: "Read installation identity and Team grants",
    responses: {
      200: {
        description: "Team settings without credentials",
        content: { "application/json": { schema: TeamSettingsSchema } },
      },
    },
  }),
  (c) => c.json(settings(), 200),
);
teamRouter.openapi(
  createRoute({
    method: "post",
    path: "/settings/team",
    tags,
    summary: "Manage team access, connections and scoped credentials",
    request: {
      body: { required: true, content: { "application/json": { schema: TeamChangeSchema } } },
    },
    responses: {
      200: {
        description: "Updated settings and any one-time credential",
        content: { "application/json": { schema: TeamChangeResultSchema } },
      },
    },
  }),
  (c) => c.json(edit(c.req.valid("json")), 200),
);

export const peerRouter = createRouter();
const exchange = z.object({ destination: z.uuid() }).strict();
const envelope = z.object({ jsonrpc: z.literal("2.0"), id: z.string().max(80) });
const call = envelope.and(PeerCall);
const json = (schema: z.ZodType) => ({ "application/json": { schema } });
const security = [{ TeamBearer: [] }];
peerRouter.openAPIRegistry.registerComponent("securitySchemes", "TeamBearer", {
  type: "http",
  scheme: "bearer",
  description:
    "Use enrollment credentials for exchange and peer credentials for discovery and tasks.",
});
// Parse peer packets in the handlers to preserve JSON-RPC errors and authenticate before dispatch.
peerRouter.openAPIRegistry.registerPath({
  method: "post",
  path: "/a2a/token",
  tags,
  security,
  summary: "Exchange enrollment for a destination-bound team JWT",
  request: { body: { required: true, content: json(exchange) } },
  responses: {
    200: { description: "Short-lived peer token", content: json(z.object({ token: z.string() })) },
  },
});
peerRouter.openAPIRegistry.registerPath({
  method: "get",
  path: "/a2a/agent-card.json",
  tags,
  security,
  summary: "Discover granted agents and projects",
  responses: {
    200: {
      description: "Peer-specific agent card",
      content: json(
        z.object({
          name: z.string(),
          description: z.string(),
          version: z.string(),
          installation: z.uuid(),
          supportedInterfaces: z.array(
            z.object({ url: z.string(), protocolBinding: z.string(), protocolVersion: z.string() }),
          ),
          capabilities: z.object({}),
          defaultInputModes: z.array(z.string()),
          defaultOutputModes: z.array(z.string()),
          skills: z.array(
            z.object({
              id: z.string(),
              name: z.string(),
              description: z.string(),
              tags: z.array(z.string()),
            }),
          ),
        }),
      ),
    },
  },
});
peerRouter.openAPIRegistry.registerPath({
  method: "post",
  path: "/a2a/jsonrpc",
  tags,
  security,
  summary: "Send a peer message or read a granted task",
  request: {
    headers: z.object({ "A2A-Version": z.literal("1.0") }),
    body: { required: true, content: json(call) },
  },
  responses: {
    200: {
      description: "Peer task or message receipt",
      content: json(
        envelope.extend({ result: z.union([peerTaskSchema, z.object({ task: peerTaskSchema })]) }),
      ),
    },
  },
});
peerRouter.use("/a2a/*", bodyLimit({ maxSize: 32768 }), async (c, next) => {
  requireAuth();
  c.header("Cache-Control", "no-store");
  await next();
});
export function bearer(c: Context) {
  const header = c.req.header("authorization");
  if (!header?.startsWith("Bearer ") || header.length > 4103) throw new UnauthorizedError();
  return header.slice(7);
}
peerRouter.post("/a2a/token", async (c) => {
  const input = exchange.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: "Invalid destination" }, 400);
  return c.json({ token: await issueJwt(bearer(c), input.data.destination) });
});

peerRouter.get("/a2a/agent-card.json", async (c) => {
  const caller = await authenticate(bearer(c));
  return c.json(agentCard(caller, `${clientOrigin(c.req.raw)}/a2a/jsonrpc`));
});
peerRouter.post("/a2a/jsonrpc", async (c) => {
  const token = bearer(c);
  const caller = await authenticate(token);
  const packet = call.safeParse(await c.req.json().catch(() => null));
  if (!packet.success)
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid A2A 1.0 request" } },
      400,
    );
  try {
    if (c.req.header("A2A-Version") !== "1.0")
      return c.json(
        {
          jsonrpc: "2.0",
          id: packet.data.id,
          error: { code: -32009, message: "Unsupported A2A version" },
        },
        400,
      );
    const result = receive(caller, packet.data, token);
    return c.json({
      jsonrpc: "2.0",
      id: packet.data.id,
      result: packet.data.method === "SendMessage" ? { task: result } : result,
    });
  } catch (error) {
    audit("denied", caller.peer, [caller.id], { method: packet.data.method });
    if (error instanceof ForbiddenError)
      return c.json(
        {
          jsonrpc: "2.0",
          id: packet.data.id,
          error: { code: -32001, message: "Task or grant unavailable" },
        },
        403,
      );
    throw error;
  }
});
