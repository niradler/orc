import { createRoute, z } from "@hono/zod-openapi";
import { ForbiddenError, UnauthorizedError } from "@orc/core/errors";
import { TeamChangeResultSchema, TeamChangeSchema, TeamSettingsSchema } from "@orc/core/team";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientOrigin } from "../lib/client-origin.js";
import { createRouter } from "../lib/router.js";
import { audit, authenticate, edit, issueJwt, requireAuth, settings } from "../team/access.js";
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

export const peerRouter = new Hono();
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
  const input = z
    .object({ destination: z.uuid() })
    .strict()
    .safeParse(await c.req.json().catch(() => null));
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
  const packet = z
    .object({ jsonrpc: z.literal("2.0"), id: z.string().max(80) })
    .and(PeerCall)
    .safeParse(await c.req.json().catch(() => null));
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
