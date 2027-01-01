import { createRoute, z } from "@hono/zod-openapi";
import { readPeerResponse } from "@orcai/agent-runtime";
import { ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ALIAS_PATTERN } from "@orcai/core/exec-host";
import {
  MoveAcceptSchema,
  MovePreviewSchema,
  MoveSchema,
  OfferSchema,
  OfferStateSchema,
  type Peer,
  PeerActivitySchema,
  PeerCodeSchema,
  PeerConnectSchema,
  PeerListSchema,
  PeerPairedSchema,
  PeerPairSchema,
  PeerSchema,
  PeerSelfSchema,
  PeerStatusSchema,
  PeerTaskSchema,
  PeerUpdateSchema,
  peerAddress,
  SendItemSchema,
} from "@orcai/core/peers";
import { getSqlite } from "@orcai/db/client";
import { bodyLimit } from "hono/body-limit";
import { createRouter } from "../lib/router.js";
import {
  activity,
  authenticatePeer,
  cancelCode,
  findPeer,
  forgetPeer,
  newCode,
  newToken,
  pair,
  peers,
  proveKnown,
  record,
  refusePassOn,
  requireSecret,
  revokePeer,
  savePeer,
  self,
  shareableProjects,
  updatePeer,
  visibleProjects,
} from "../peers/access.js";
import {
  acceptWayBack,
  closeLink,
  peerFetch,
  peerJson,
  syncLinks,
  withSshBase,
} from "../peers/links.js";
import {
  acceptMove,
  declineMove,
  listMoves,
  offerState,
  previewMove,
  receiveOffer,
  sendItem,
} from "../peers/moves.js";

const tags = ["Connect"];
const json = <T extends z.ZodType>(schema: T) => ({ "application/json": { schema } });
const ok = <T extends z.ZodType>(description: string, schema: T) => ({
  200: { description, content: json(schema) },
});
const body = <T extends z.ZodType>(schema: T) => ({ required: true, content: json(schema) });
const done = z.object({ ok: z.literal(true) });

/** What another ORC may call. Each request shows the credential it got when pairing. */
export const connectedRouter = createRouter();
const smallBody = bodyLimit({ maxSize: 16_384 });
const offerBody = bodyLimit({ maxSize: 40_000_000 });
connectedRouter.use("/peer/*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  if (c.req.path !== "/peer/offers") return smallBody(c, next);
  // Checked before the body is read, so a stranger cannot send a large one.
  mayOffer(authenticatePeer(c.req.header("authorization")));
  return offerBody(c, next);
});
function mayOffer(peer: Peer) {
  if (peer.access === "off")
    throw new ForbiddenError("It does not accept anything from you yet. Access there is Off.");
  return peer;
}

connectedRouter.openapi(
  createRoute({
    method: "post",
    path: "/peer/pair",
    tags,
    summary: "Pair with a one-time code",
    request: { body: body(PeerPairSchema) },
    responses: ok("Paired; access starts at Off", PeerPairedSchema),
  }),
  (c) => {
    const paired = pair(c.req.valid("json"));
    if (!paired) throw new ForbiddenError("This code does not work. Get a new one.");
    return c.json(paired, 200);
  },
);
connectedRouter.openapi(
  createRoute({
    method: "get",
    path: "/peer/hello",
    tags,
    summary: "Prove that a connection is known, before its credential is sent",
    request: { query: z.object({ id: z.uuid(), nonce: z.string().min(16).max(128) }) },
    responses: ok("Proof", z.object({ proof: z.string() })),
  }),
  (c) => {
    const { id, nonce } = c.req.valid("query");
    const proof = proveKnown(id, nonce);
    if (!proof) throw new NotFoundError("Connection", "unknown");
    return c.json({ proof }, 200);
  },
);
connectedRouter.openapi(
  createRoute({
    method: "get",
    path: "/peer/me",
    tags,
    summary: "What the calling ORC may do here",
    responses: ok("Access", PeerSelfSchema),
  }),
  (c) => {
    const peer = authenticatePeer(c.req.header("authorization"));
    return c.json({ ...self(), access: peer.access, projects: visibleProjects(peer) }, 200);
  },
);

const TASK = "SELECT id,title,body,status,priority,project_id,updated_at FROM tasks";
type Task = z.infer<typeof PeerTaskSchema>;
function visibleProject(peer: Peer, id: string) {
  const project = visibleProjects(peer).find((item) => item.id === id);
  if (!project) throw new NotFoundError("Project", id);
  return project;
}
connectedRouter.openapi(
  createRoute({
    method: "get",
    path: "/peer/projects/{id}/tasks",
    tags,
    summary: "Read the tasks of a shared project",
    request: { params: z.object({ id: z.string().max(64) }) },
    responses: ok("Tasks", z.object({ tasks: z.array(PeerTaskSchema) })),
  }),
  (c) => {
    const peer = authenticatePeer(c.req.header("authorization"));
    const project = visibleProject(peer, c.req.valid("param").id);
    record(peer.id, "read", `Tasks of ${project.name}`, project.id);
    const tasks = getSqlite()
      .query<Task, [string]>(`${TASK} WHERE project_id=? ORDER BY updated_at DESC LIMIT 200`)
      .all(project.id)
      .map((task) => ({ ...task, body: null }));
    return c.json({ tasks }, 200);
  },
);
connectedRouter.openapi(
  createRoute({
    method: "get",
    path: "/peer/tasks/{id}",
    tags,
    summary: "Read one task of a shared project",
    request: { params: z.object({ id: z.string().max(64) }) },
    responses: ok("Task", PeerTaskSchema),
  }),
  (c) => {
    const peer = authenticatePeer(c.req.header("authorization"));
    const { id } = c.req.valid("param");
    const task = getSqlite().query<Task, [string]>(`${TASK} WHERE id=?`).get(id);
    if (!task || !visibleProjects(peer).some((project) => project.id === task.project_id))
      throw new NotFoundError("Task", id);
    record(peer.id, "read", `Task ${task.title}`.slice(0, 200), task.project_id);
    return c.json(task, 200);
  },
);
connectedRouter.openapi(
  createRoute({
    method: "post",
    path: "/peer/link",
    tags,
    summary: "Announce where an SSH connection comes out on this machine",
    request: { body: body(z.object({ port: z.number().int().min(1).max(65535) }).strict()) },
    responses: ok("Accepted", done),
  }),
  async (c) => {
    if (!(await acceptWayBack(c.req.header("authorization"), c.req.valid("json").port)))
      throw new ValidationError("That port does not lead back to you.");
    return c.json({ ok: true as const }, 200);
  },
);
connectedRouter.openapi(
  createRoute({
    method: "post",
    path: "/peer/disconnect",
    tags,
    summary: "End the connection from the other side",
    responses: ok("Disconnected", done),
  }),
  (c) => {
    const peer = authenticatePeer(c.req.header("authorization"));
    forgetPeer(peer.id);
    closeLink(peer.id);
    return c.json({ ok: true as const }, 200);
  },
);

connectedRouter.openapi(
  createRoute({
    method: "post",
    path: "/peer/offers",
    tags,
    summary: "Offer an item; it waits until the owner accepts it",
    request: { body: body(OfferSchema) },
    responses: ok("Waiting, or already answered", OfferStateSchema),
  }),
  (c) => {
    const peer = mayOffer(authenticatePeer(c.req.header("authorization")));
    return c.json(receiveOffer(peer, c.req.valid("json")), 200);
  },
);
connectedRouter.openapi(
  createRoute({
    method: "get",
    path: "/peer/offers/{id}",
    tags,
    summary: "What became of an offered item",
    request: { params: z.object({ id: z.uuid() }) },
    responses: ok("State", OfferStateSchema),
  }),
  (c) => {
    const peer = authenticatePeer(c.req.header("authorization"));
    return c.json(offerState(peer, c.req.valid("param").id), 200);
  },
);

/** The owner's side. Agents and connected ORCs are refused. */
export const peersRouter = createRouter();
const ownerOnly: Parameters<typeof peersRouter.use>[1] = async (c, next) => {
  requireSecret();
  refusePassOn();
  if (c.req.header("X-ORC-Session") !== undefined || c.req.header("X-ORC-Session-Id") !== undefined)
    throw new ForbiddenError("Connections are changed by you, not by an agent.");
  await next();
};
peersRouter.use("/peers", ownerOnly);
peersRouter.use("/peers/*", ownerOnly);
const params = z.object({ id: z.uuid() });

peersRouter.openapi(
  createRoute({
    method: "get",
    path: "/peers",
    tags,
    summary: "List connected ORCs",
    responses: ok("Connected ORCs, without credentials", PeerListSchema),
  }),
  (c) => c.json({ self: self(), peers: peers(), projects: shareableProjects() }, 200),
);
peersRouter.openapi(
  createRoute({
    method: "post",
    path: "/peers/code",
    tags,
    summary: "Show a one-time code for another ORC",
    responses: ok("Works once, for 10 minutes", PeerCodeSchema),
  }),
  (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(newCode(), 200);
  },
);
peersRouter.openapi(
  createRoute({
    method: "delete",
    path: "/peers/code",
    tags,
    summary: "Cancel the one-time code",
    responses: ok("Cancelled", done),
  }),
  (c) => {
    cancelCode();
    return c.json({ ok: true as const }, 200);
  },
);
peersRouter.openapi(
  createRoute({
    method: "post",
    path: "/peers",
    tags,
    summary: "Connect to another ORC with the code it shows",
    request: { body: body(PeerConnectSchema) },
    responses: ok("Connected; access starts at Off", PeerSchema),
  }),
  async (c) => {
    const input = c.req.valid("json");
    const url = input.url ? peerAddress(input.url) : null;
    const ssh = input.ssh ? { host: input.ssh.trim(), port: input.port ?? 7700 } : null;
    if (ssh && !ALIAS_PATTERN.test(ssh.host))
      throw new ValidationError("Enter an SSH host from your SSH config, or user@host.");
    const accept = newToken();
    const ask = async (base: string) => {
      const response = await fetch(`${base}/peer/pair`, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...self(),
          code: input.code,
          token: accept,
          url: input.my_url ? peerAddress(input.my_url) : null,
        }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => null);
      if (!response) throw new ValidationError("No ORC answered at that address.");
      const answer = await readPeerResponse(response).catch(() => null);
      if (!response.ok) {
        const error = (answer as { error?: unknown } | null)?.error;
        throw new ValidationError(
          typeof error === "string" && response.status !== 404
            ? error.slice(0, 300)
            : "That ORC cannot connect yet. Update it first.",
        );
      }
      return PeerPairedSchema.parse(answer);
    };
    const paired = url ? await ask(url) : ssh ? await withSshBase(ssh, ask) : null;
    if (!paired) throw new ValidationError("Enter a web address or an SSH host.");
    const peer = savePeer(
      { id: paired.id, name: paired.name, url, ssh },
      { accept, present: paired.token },
    );
    if (ssh) void syncLinks();
    return c.json(peer, 200);
  },
);
peersRouter.openapi(
  createRoute({
    method: "post",
    path: "/peers/{id}/send",
    tags,
    summary: "Copy or move an item to a connected ORC",
    request: { params, body: body(SendItemSchema) },
    responses: ok("On its way", MoveSchema),
  }),
  async (c) => c.json(await sendItem(c.req.valid("param").id, c.req.valid("json")), 200),
);
peersRouter.openapi(
  createRoute({
    method: "get",
    path: "/peers/moves",
    tags,
    summary: "Items sent and received",
    responses: ok("Open items first", z.object({ items: z.array(MoveSchema) })),
  }),
  (c) => c.json({ items: listMoves() }, 200),
);
peersRouter.openapi(
  createRoute({
    method: "get",
    path: "/peers/moves/{id}",
    tags,
    summary: "Read a waiting item before accepting it",
    request: { params },
    responses: ok("Content", MovePreviewSchema),
  }),
  (c) => c.json(previewMove(c.req.valid("param").id), 200),
);
peersRouter.openapi(
  createRoute({
    method: "post",
    path: "/peers/moves/{id}/accept",
    tags,
    summary: "Save a waiting item here",
    request: { params, body: body(MoveAcceptSchema) },
    responses: ok("Saved", MoveSchema),
  }),
  async (c) => c.json(await acceptMove(c.req.valid("param").id, c.req.valid("json")), 200),
);
peersRouter.openapi(
  createRoute({
    method: "post",
    path: "/peers/moves/{id}/decline",
    tags,
    summary: "Decline a waiting item",
    request: { params },
    responses: ok("Declined", MoveSchema),
  }),
  (c) => c.json(declineMove(c.req.valid("param").id), 200),
);
peersRouter.openapi(
  createRoute({
    method: "patch",
    path: "/peers/{id}",
    tags,
    summary: "Change what a connected ORC may do here",
    request: { params, body: body(PeerUpdateSchema) },
    responses: ok("Updated", PeerSchema),
  }),
  (c) => {
    const peer = updatePeer(c.req.valid("param").id, c.req.valid("json"));
    void syncLinks();
    return c.json(peer, 200);
  },
);
peersRouter.openapi(
  createRoute({
    method: "delete",
    path: "/peers/{id}",
    tags,
    summary: "Disconnect an ORC",
    request: { params },
    responses: ok("Disconnected", done),
  }),
  async (c) => {
    const peer = findPeer(c.req.valid("param").id);
    revokePeer(peer.id);
    const told = await peerFetch(peer, "/peer/disconnect", { method: "POST" }, 4000).catch(
      () => null,
    );
    await told?.body?.cancel();
    forgetPeer(peer.id);
    closeLink(peer.id);
    return c.json({ ok: true as const }, 200);
  },
);
peersRouter.openapi(
  createRoute({
    method: "get",
    path: "/peers/{id}/status",
    tags,
    summary: "Check a connected ORC and what it allows",
    request: { params },
    responses: ok("Status", PeerStatusSchema),
  }),
  async (c) => {
    const peer = findPeer(c.req.valid("param").id);
    try {
      const there = PeerSelfSchema.parse(await peerJson(peer, "/peer/me"));
      return c.json(
        {
          online: true,
          reachable: true,
          access: there.access,
          projects: there.projects,
          error: null,
        },
        200,
      );
    } catch (error) {
      return c.json(
        {
          online: false,
          reachable: Boolean(peer.url || peer.ssh),
          access: null,
          projects: [],
          error: error instanceof ValidationError ? error.message : "It gave an unexpected answer.",
        },
        200,
      );
    }
  },
);
peersRouter.openapi(
  createRoute({
    method: "get",
    path: "/peers/{id}/activity",
    tags,
    summary: "What a connected ORC did here",
    request: { params },
    responses: ok("Newest first", z.object({ items: z.array(PeerActivitySchema) })),
  }),
  (c) => c.json({ items: activity(findPeer(c.req.valid("param").id).id) }, 200),
);
peersRouter.openapi(
  createRoute({
    method: "get",
    path: "/peers/{id}/projects/{project}/tasks",
    tags,
    summary: "Read tasks another ORC shares with this one",
    request: { params: params.extend({ project: z.string().max(64) }) },
    responses: ok("Tasks", z.object({ tasks: z.array(PeerTaskSchema) })),
  }),
  async (c) => {
    const { id, project } = c.req.valid("param");
    const path = `/peer/projects/${encodeURIComponent(project)}/tasks`;
    const answer = await peerJson(findPeer(id), path, undefined, 4 * 1024 * 1024);
    return c.json(z.object({ tasks: z.array(PeerTaskSchema) }).parse(answer), 200);
  },
);

const PASS_REQUEST = ["content-type", "accept", "last-event-id", "if-match", "if-none-match"];
const PASS_RESPONSE = ["content-type", "content-disposition", "cache-control", "etag"];
/** Opens the other ORC's own API in this screen; that ORC allows it only with Everything. */
peersRouter.all("/peers/:id/open/*", async (c) => {
  const peer = findPeer(c.req.param("id"));
  const raw = new URL(c.req.url);
  const rest = raw.pathname.slice(raw.pathname.indexOf("/open/") + "/open".length);
  const target = new URL(`/api${rest}${raw.search}`, "http://peer");
  if (!target.pathname.startsWith("/api/")) throw new ValidationError("Invalid path");
  const headers = new Headers();
  for (const name of PASS_REQUEST) {
    const value = c.req.header(name);
    if (value) headers.set(name, value);
  }
  const hasBody = !["GET", "HEAD"].includes(c.req.method);
  const answer = await peerFetch(peer, `${target.pathname}${target.search}`, {
    method: c.req.method,
    headers,
    signal: c.req.raw.signal,
    ...(hasBody ? { body: await c.req.raw.arrayBuffer() } : {}),
  });
  const out = new Headers({
    // Its answers must never run as a page of this ORC.
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  for (const name of PASS_RESPONSE) {
    const value = answer.headers.get(name);
    if (value) out.set(name, value);
  }
  // A 401 here would sign this screen out of its own ORC.
  return new Response(answer.body, {
    status: answer.status === 401 ? 403 : answer.status,
    headers: out,
  });
});
