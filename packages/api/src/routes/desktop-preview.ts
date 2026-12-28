import { basename, dirname, isAbsolute, posix } from "node:path";
import { createRoute, z } from "@hono/zod-openapi";
import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import {
  BrowserActionSchema,
  PreviewBrowserInputSchema,
  PreviewClientSchema,
  PreviewOpenSchema,
  previewLink,
} from "@orcai/core/desktop-preview";
import { NotFoundError, ValidationError } from "@orcai/core/errors";
import { UPLOAD_MAX_BYTES } from "@orcai/core/session-file-types";
import { storeSessionFiles } from "@orcai/core/session-files";
import { bodyLimit } from "hono/body-limit";
import { previewBroker } from "../desktop-preview/broker.js";
import {
  readPreviewData,
  readPreviewFile,
  readPreviewImage,
  readSessionAttachment,
  savePreviewFile,
} from "../desktop-preview/files.js";
import { previewSession } from "../desktop-preview/session.js";
import { fileUrlPath } from "../git/files.js";
import { createRouter } from "../lib/router.js";
import { bearerAuth } from "../middleware/auth.js";
import { resolveSessionRef } from "../sessions/resolve.js";

const app = createRouter();
app.use("/desktop-preview/*", (c, next) =>
  bearerAuth(configuredApiSecret(loadConfig().api.secret))(c, next),
);
app.use("/desktop-preview/*", (c, next) =>
  bodyLimit({
    maxSize: /\/desktop-preview\/(recording|artifact)$/.test(c.req.path) ? 16_000_000 : 2_000_000,
  })(c, next),
);
app.use("/desktop-preview/*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  await next();
});
const requestResult = z.object({
  id: z.string(),
  client_id: z.string(),
  session_id: z.string(),
  kind: z.enum(["url", "file", "browser"]),
  target: z.string(),
  status: z.enum(["queued", "opened", "completed", "failed", "expired"]),
  error: z.string().nullable(),
  expires_at: z.number(),
  result: z.unknown().optional(),
  command: BrowserActionSchema.optional(),
  tab_id: z.string().uuid().optional(),
});
const fileResult = z.object({
  kind: z.enum(["text", "image"]),
  path: z.string(),
  root: z.string(),
  host: z.string().nullable(),
  content: z.string(),
  editable: z.boolean(),
});
const params = z.object({ id: z.string().uuid() });
const sessionQuery = z.object({ session_id: z.string().min(1).max(200) });
const fileQuery = sessionQuery.extend({ target: z.string().min(1).max(4096) });
const imageResult = z.object({
  type: z.literal("image"),
  mimeType: z.string(),
  data: z.string(),
});
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/artifact",
    tags: ["Desktop preview"],
    summary: "Save a bounded browser download in its trusted session workspace",
    request: {
      query: sessionQuery.extend({ name: z.string().min(1).max(255) }),
      body: {
        content: {
          "application/octet-stream": {
            schema: z.string().openapi({ type: "string", format: "binary" }),
          },
        },
      },
    },
    responses: {
      200: json(
        z.object({ path: z.string(), name: z.string(), size: z.number(), mimeType: z.string() }),
      ),
    },
  }),
  async (c) => {
    const input = c.req.valid("query"),
      session = await previewSession(input.session_id),
      bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > 16_000_000) throw new ValidationError("Downloads must be at most 16 MB");
    const [file] = await storeSessionFiles({
      host: session.host,
      cwd: session.cwd,
      sessionId: session.id,
      files: [{ name: input.name, mimeType: "application/octet-stream", data: bytes }],
    });
    if (!file) throw new ValidationError("Download could not be saved");
    return c.json({ path: file.path, name: file.name, size: file.size, mimeType: file.mimeType });
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/upload",
    tags: ["Desktop preview"],
    summary: "Read a bounded browser-upload file from its trusted session workspace",
    request: { query: fileQuery },
    responses: { 200: json(z.object({ name: z.string(), data: z.string() })) },
  }),
  async (c) => {
    const input = c.req.valid("query"),
      session = await previewSession(input.session_id);
    const file = await readPreviewData(session.host, session.cwd, input.target);
    return c.json({
      name: file.path.split(/[\\/]/).pop() ?? "upload",
      data: Buffer.from(file.bytes).toString("base64"),
    });
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/recording",
    tags: ["Desktop preview"],
    summary: "Save a bounded browser recording in its trusted session workspace",
    request: {
      query: sessionQuery,
      body: {
        content: {
          "video/webm": { schema: z.string().openapi({ type: "string", format: "binary" }) },
        },
      },
    },
    responses: {
      200: json(
        z.object({ path: z.string(), name: z.string(), size: z.number(), mimeType: z.string() }),
      ),
    },
  }),
  async (c) => {
    const session = await previewSession(c.req.valid("query").session_id);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (
      bytes.length < 32 ||
      bytes.length > 16_000_000 ||
      bytes[0] !== 0x1a ||
      bytes[1] !== 0x45 ||
      bytes[2] !== 0xdf ||
      bytes[3] !== 0xa3
    )
      throw new ValidationError("Expected a WebM browser recording, at most 16 MB");
    const [file] = await storeSessionFiles({
      host: session.host,
      cwd: session.cwd,
      sessionId: session.id,
      files: [{ name: `browser-${Date.now()}.webm`, mimeType: "video/webm", data: bytes }],
    });
    if (!file) throw new ValidationError("Recording could not be saved");
    return c.json({ path: file.path, name: file.name, size: file.size, mimeType: file.mimeType });
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/clients",
    tags: ["Desktop preview"],
    summary: "List desktop targets viewing one session",
    request: { query: sessionQuery },
    responses: {
      200: json(
        z.object({
          clients: z.array(
            z.object({
              client_id: z.string(),
              agent_access: z.boolean(),
              browser_ready: z.boolean(),
            }),
          ),
        }),
      ),
    },
  }),
  async (c) => {
    const session = await previewSession(c.req.valid("query").session_id);
    return c.json({ clients: previewBroker.list(session.id) });
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/clients/{id}/close",
    tags: ["Desktop preview"],
    summary: "Release this desktop lease on close or reload",
    request: { params },
    responses: { 204: { description: "Desktop lease released" } },
  }),
  (c) => {
    previewBroker.close(c.req.valid("param").id, c.req.header("X-Preview-Lease"));
    return c.body(null, 204);
  },
);
function json(schema: z.ZodType) {
  return { description: "Desktop preview result", content: { "application/json": { schema } } };
}

app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/session",
    tags: ["Desktop preview"],
    summary: "Resolve a preview's trusted session workspace and project",
    request: { query: sessionQuery },
    responses: {
      200: json(
        z.object({
          id: z.string(),
          cwd: z.string(),
          host: z.string().nullable(),
          projectId: z.string().nullable(),
        }),
      ),
    },
  }),
  async (c) => {
    const session = await previewSession(c.req.valid("query").session_id);
    return c.json({ ...session, host: session.host.kind === "ssh" ? session.host.alias : null });
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/clients",
    tags: ["Desktop preview"],
    summary: "Register or renew a desktop viewing one session",
    request: { body: { content: { "application/json": { schema: PreviewClientSchema } } } },
    responses: { 200: json(z.object({ client_id: z.string(), lease: z.string() })) },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const session = input.session_id ? (await previewSession(input.session_id)).id : null;
    return c.json(
      previewBroker.register(
        input.client_id,
        session,
        c.req.header("X-Preview-Lease"),
        input.agent_access,
        input.browser_ready,
      ),
    );
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/clients/{id}/requests",
    tags: ["Desktop preview"],
    summary: "Receive requests for this desktop's selected session",
    request: { params },
    responses: { 200: json(z.object({ requests: z.array(requestResult) })) },
  }),
  (c) =>
    c.json({
      requests: previewBroker.pending(c.req.valid("param").id, c.req.header("X-Preview-Lease")),
    }),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/requests",
    tags: ["Desktop preview"],
    summary: "Queue a file or URL in a desktop viewing this session",
    request: { body: { content: { "application/json": { schema: PreviewOpenSchema } } } },
    responses: { 200: json(requestResult) },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const session = await previewSession(input.session_id);
    if (input.kind === "file") await readPreviewFile(session.host, session.cwd, input.target);
    return c.json(previewBroker.create({ ...input, session_id: session.id }));
  },
);
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/browser",
    tags: ["Desktop preview"],
    summary: "Queue browser automation for an explicitly enabled session",
    request: { body: { content: { "application/json": { schema: PreviewBrowserInputSchema } } } },
    responses: { 200: json(requestResult) },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const session = await previewSession(input.session_id);
    return c.json(
      previewBroker.create({ ...input, session_id: session.id, kind: "browser", target: "" }),
    );
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/requests/{id}",
    tags: ["Desktop preview"],
    summary: "Read truthful queued/opened/completed/failed preview delivery",
    request: { params },
    responses: { 200: json(requestResult) },
  }),
  (c) => c.json(previewBroker.get(c.req.valid("param").id)),
);
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/requests/{id}/cancel",
    tags: ["Desktop preview"],
    summary: "Fail a still-queued preview request so it never runs late",
    request: { params },
    responses: { 200: json(requestResult) },
  }),
  (c) =>
    c.json(previewBroker.cancel(c.req.valid("param").id, "Cancelled: the agent stopped waiting")),
);
const acknowledgement = z
  .object({
    client_id: z.string().uuid(),
    status: z.enum(["opened", "completed", "failed"]),
    error: z.string().max(2000).nullable().default(null),
    result: z.unknown().optional(),
  })
  .strict();
app.openapi(
  createRoute({
    method: "post",
    path: "/desktop-preview/requests/{id}/ack",
    tags: ["Desktop preview"],
    summary: "Acknowledge an actual preview or browser action result",
    request: { params, body: { content: { "application/json": { schema: acknowledgement } } } },
    responses: { 200: json(requestResult) },
  }),
  (c) => {
    const input = c.req.valid("json");
    return c.json(
      previewBroker.acknowledge(
        input.client_id,
        c.req.header("X-Preview-Lease"),
        c.req.valid("param").id,
        input.status,
        input.error,
        input.result,
      ),
    );
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/file",
    tags: ["Desktop preview"],
    summary:
      "Preview a bounded file inside a trusted session workspace, or an absolute path the conversation named",
    request: { query: fileQuery },
    responses: { 200: json(fileResult) },
  }),
  async (c) => {
    const input = c.req.valid("query");
    const session = await previewSession(input.session_id);
    try {
      return c.json(await readPreviewFile(session.host, session.cwd, input.target));
    } catch (error) {
      const local = session.host.kind === "local";
      const paths = local ? { basename, dirname, isAbsolute } : posix;
      const target = /^file:/i.test(input.target) ? fileUrlPath(input.target, local) : input.target;
      if (
        !(error instanceof ValidationError) ||
        !target ||
        !paths.isAbsolute(target) ||
        /^[\\/]{2}/.test(target) ||
        target.split(/[\\/]/).some((part) => part === ".." || part.toLowerCase() === ".git")
      )
        throw error;
      const thread = resolveSessionRef(session.id)?.thread;
      if (!thread || !namesPath(thread.messages, target, local)) throw error;
      const root = paths.dirname(target);
      const file = await readPreviewFile(session.host, root, paths.basename(target), true);
      return c.json({ ...file, root, path: target, editable: false });
    }
  },
);

function namesFileUrl(value: string, path: string, local: boolean): boolean {
  if (!/file:\//i.test(value)) return false;
  function matches(href: string) {
    // Markdown renderers can disagree about escapes in raw destinations. Require
    // percent encoding for ambiguous names rather than granting the literal spelling.
    if (!/^file:\//i.test(href) || /&(?:#\d+|#x[\da-f]+|[a-z][a-z\d]*);|\\[^\w\s]/i.test(href))
      return false;
    const link = previewLink(href);
    return link?.kind === "file" && fileUrlPath(link.target, local) === path;
  }

  // Let Markdown delimit destinations. Splitting at spaces or trimming a closing
  // parenthesis can authorize a different file. Only scan the remaining prose for bare URLs.
  let found = false;
  const prose = Bun.markdown.render(value, {
    link: (_, { href }) => {
      found ||= matches(href);
      return " ";
    },
    image: (_, { src }) => {
      found ||= matches(src);
      return " ";
    },
  });
  if (found) return true;
  for (const [, url] of prose.matchAll(/(?:^|[\s"])(file:\/[^\s"<>]+)/gi)) {
    if (url && matches(url) && value.includes(url)) return true;
  }
  return false;
}

function namesPath(value: unknown, path: string, local: boolean): boolean {
  if (typeof value === "string") {
    if (namesFileUrl(value, path, local)) return true;
    const pathChar = /[\w.~\\/-]/;
    for (let at = value.indexOf(path); at !== -1; at = value.indexOf(path, at + 1)) {
      if (value.slice(Math.max(0, at - 5), at).toLowerCase() === "file:") continue;
      const end = at + path.length;
      const after = value[end] === "." ? (value[end + 1] ?? "") : (value[end] ?? "");
      if (!pathChar.test(value[at - 1] ?? "") && !pathChar.test(after)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((item) => namesPath(item, path, local));
  if (value && typeof value === "object") {
    // Tool inputs can contain JSON-escaped Windows separators. Only accept a whole argument.
    if (
      path.includes("\\") &&
      "type" in value &&
      value.type === "tool" &&
      "input" in value &&
      typeof value.input === "string" &&
      value.input.includes(JSON.stringify(path))
    ) {
      try {
        const args: unknown = JSON.parse(value.input);
        if (args && typeof args === "object" && Object.values(args).includes(path)) return true;
      } catch {
        // Plain-text and incomplete inputs still use the literal path check below.
      }
    }
    return Object.values(value).some((item) => namesPath(item, path, local));
  }
  return false;
}

app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/attachment",
    tags: ["Desktop preview"],
    summary: "Attach a bounded workspace image or prepare a text file link for a chat reply",
    request: { query: fileQuery },
    responses: {
      200: json(
        z.union([imageResult, z.object({ type: z.literal("file"), markdown: z.string() })]),
      ),
    },
  }),
  async (c) => {
    const input = c.req.valid("query");
    const session = await previewSession(input.session_id);
    return c.json(await readSessionAttachment(session.host, session.cwd, input.target));
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/image",
    tags: ["Desktop preview"],
    summary: "Read a bounded image from a session workspace",
    request: { query: fileQuery },
    responses: {
      200: json(imageResult),
    },
  }),
  async (c) => {
    const input = c.req.valid("query");
    const session = await previewSession(input.session_id);
    return c.json(await readPreviewImage(session.host, session.cwd, input.target));
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/desktop-preview/attachment-image",
    tags: ["Desktop preview"],
    summary: "Preview an image retained by a specific conversation",
    request: { query: sessionQuery.extend({ attachment_id: z.string().min(1).max(200) }) },
    responses: { 200: json(imageResult), 404: { description: "Attachment not found" } },
  }),
  async (c) => {
    const { session_id, attachment_id } = c.req.valid("query");
    const thread = resolveSessionRef(session_id)?.thread;
    const attachment = thread?.messages
      .flatMap((message) => message.attachments ?? [])
      .find((file) => file.id === attachment_id);
    if (!thread || !attachment) throw new NotFoundError("Attachment", attachment_id);
    const { host } = await previewSession(thread.id);
    const paths = host.kind === "ssh" ? posix : { basename, dirname, isAbsolute };
    const folder = paths.dirname(attachment.path);
    if (
      !paths.isAbsolute(attachment.path) ||
      paths.basename(folder) !== attachment.id ||
      paths.basename(paths.dirname(folder)) !== "uploads"
    ) {
      throw new ValidationError("Invalid retained attachment path");
    }
    return c.json(
      await readPreviewImage(host, folder, paths.basename(attachment.path), UPLOAD_MAX_BYTES, true),
    );
  },
);

const save = fileQuery
  .extend({ content: z.string().max(200_000), original: z.string().max(200_000) })
  .strict();
app.openapi(
  createRoute({
    method: "put",
    path: "/desktop-preview/file",
    tags: ["Desktop preview"],
    summary: "Save workspace text with optimistic conflict protection",
    request: { body: { content: { "application/json": { schema: save } } } },
    responses: {
      204: { description: "File saved" },
      409: { description: "File changed on disk; original content is required" },
    },
  }),
  async (c) => {
    const input = c.req.valid("json");
    const session = await previewSession(input.session_id);
    await savePreviewFile(session.host, session.cwd, input.target, input.content, input.original);
    return c.body(null, 204);
  },
);

export { app as desktopPreviewRouter };
