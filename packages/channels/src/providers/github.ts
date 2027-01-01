import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { type ChannelInbound, GitHubChannelRepositorySchema } from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import { type ChannelProvider, ProviderFailure, type TransportFactory } from "./base.js";

const replyMarker = "<!-- orc-channel -->";
const events = ["issue_comment", "pull_request_review_comment"];
export const githubWebhookEvents = events;
const numberId = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : null;
const threadNumber = /^[1-9][0-9]{0,15}$/;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function githubChannelComment(
  event: string,
  payload: unknown,
  connection: string,
  repository: string,
  self: { id: string; name: string },
): ChannelInbound | null {
  const delivery = record(payload);
  const comment = record(delivery.comment);
  const sender = record(delivery.sender);
  const repo = record(delivery.repository);
  const item = record(event === "issue_comment" ? delivery.issue : delivery.pull_request);
  const thread = numberId(item.number);
  const root = numberId(comment.id);
  const text = typeof comment.body === "string" ? comment.body.trim() : "";
  if (
    !events.includes(event) ||
    delivery.action !== "created" ||
    typeof repo.full_name !== "string" ||
    repo.full_name.toLowerCase() !== repository ||
    numberId(sender.id) !== self.id ||
    numberId(record(comment.user).id) !== self.id ||
    !thread ||
    !root ||
    !text ||
    text.length > 100_000 ||
    text.includes(replyMarker)
  )
    return null;
  const kind = event === "pull_request_review_comment" || item.pull_request ? "pull" : "issues";
  const discussionUrl = `https://github.com/${repository}/${kind}/${thread}`;
  const anchor = event === "pull_request_review_comment" ? "discussion_r" : "issuecomment-";
  const commentUrl = `${discussionUrl}#${anchor}${root}`;
  const audience =
    repo.visibility === "internal"
      ? "readers with access to the internal repository"
      : repo.private === true || repo.visibility === "private"
        ? "readers with access to the private repository"
        : repo.private === false || repo.visibility === "public"
          ? "anyone who can view the public repository"
          : "repository visibility unknown";
  const itemType = kind === "pull" ? "PR" : "issue";
  const title = typeof item.title === "string" ? item.title.slice(0, 240) : "";
  const description = typeof item.body === "string" ? item.body.slice(0, 2000) : "";
  const file =
    event === "pull_request_review_comment" && typeof comment.path === "string"
      ? comment.path.slice(0, 240)
      : "";
  return {
    connection,
    origin: { url: commentUrl },
    sender: self.id,
    sender_name: self.name,
    chat: repository,
    thread,
    root,
    text,
    message_id: `${event}:${root}`,
    reply_context: `Top-level comment on GitHub ${repository} ${itemType} #${thread} (${discussionUrl}). Audience: ${audience}.`,
    initial_context: [title && `Title: ${title}`, description && `Description: ${description}`]
      .filter(Boolean)
      .join("\n"),
    context: [
      `Source comment: ${commentUrl}`,
      file &&
        `Inline review on ${file}${Number.isSafeInteger(comment.line) ? `:${comment.line}` : ""}`,
    ]
      .filter(Boolean)
      .join("\n"),
    kind: "message",
    is_direct: false,
    is_mention: /^\/orc(?:\s|$)/i.test(text),
  };
}

// The CLI relay wraps the original HTTP body as base64 and expects an HTTP-style ack.
function relayEvent(frame: string, secret: Buffer) {
  const envelope = record(parseJson(frame));
  const headers = Object.fromEntries(
    Object.entries(record(envelope.Header ?? envelope.header)).map(([key, value]) => [
      key.toLowerCase(),
      Array.isArray(value) ? value[0] : value,
    ]),
  );
  const encoded = envelope.Body ?? envelope.body;
  if (typeof encoded !== "string" || encoded.length > 2_000_000) return { status: 400 };
  const body = Buffer.from(encoded, "base64");
  if (!githubWebhookSignature(body, headers["x-hub-signature-256"], secret.toString("hex")))
    return { status: 401 };
  const event = headers["x-github-event"];
  if (typeof event !== "string" || !events.includes(event)) return { status: 200 };
  return { status: 200, event, payload: parseJson(body.toString("utf8")) };
}

export function githubWebhookSignature(
  body: Uint8Array,
  signature: unknown,
  secret: string,
): boolean {
  if (!secret || typeof signature !== "string" || !/^sha256=[a-f0-9]{64}$/.test(signature))
    return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

export function githubTransport(
  apiBase = "https://api.github.com",
  acceptsRelay = (url: URL) =>
    url.origin === "wss://webhook-forwarder.github.com" &&
    url.pathname === "/forward" &&
    !url.username &&
    !url.password,
): TransportFactory {
  return (connection, credentials, state) => {
    const token = credentials.token?.trim();
    if (!token) throw new ValidationError("Missing GitHub token");
    const repository = GitHubChannelRepositorySchema.parse(connection.config.repository);
    const hooks = `/repos/${repository}/hooks`;
    const secret = randomBytes(32);
    let self: { id: string; name: string } | undefined;
    let hook: string | undefined;
    let socket: WebSocket | undefined;
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let opening: Promise<void> | undefined;

    const request = async (method: string, path: string, body?: Record<string, unknown>) => {
      let result: Response;
      try {
        result = await fetch(apiBase + path, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "User-Agent": "orc",
          },
          body: body ? JSON.stringify(body) : undefined,
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        throw new ProviderFailure("network_or_timeout", method === "POST");
      }
      if (!result.ok)
        throw new ProviderFailure(`http_${result.status}_code_0`, result.status >= 500);
      return result.status === 204 ? {} : record(await result.json().catch(() => null));
    };

    const removeHook = async (path: string) => {
      try {
        await request("DELETE", path);
      } catch (error) {
        if (
          !(error instanceof ProviderFailure) ||
          error.message !== "Channel provider: http_404_code_0"
        )
          throw error;
      }
      state?.saveCursor("");
    };

    const destination = (payload: Record<string, unknown>) => {
      if (
        payload.repository !== repository ||
        typeof payload.thread !== "string" ||
        !threadNumber.test(payload.thread)
      )
        throw new ValidationError("Choose an issue or PR number in the connected repository");
      if (typeof payload.body !== "string" || !payload.body.startsWith(replyMarker))
        throw new ValidationError("Invalid GitHub channel message");
      return { thread: payload.thread, body: payload.body };
    };

    return {
      async identity() {
        if (self) return self;
        const user = await request("GET", "/user");
        const id = numberId(user.id);
        if (!id || typeof user.login !== "string") throw new ProviderFailure("invalid_response");
        self = { id, name: user.login };
        return self;
      },
      async send(payload) {
        const { thread, body } = destination(payload);
        const posted = await request("POST", `/repos/${repository}/issues/${thread}/comments`, {
          body,
        });
        const id = numberId(posted.id);
        if (!id) throw new ProviderFailure("invalid_response", true);
        return id;
      },
      async edit(id, payload) {
        const { body } = destination(payload);
        if (!threadNumber.test(id)) throw new ValidationError("Invalid GitHub comment ID");
        await request("PATCH", `/repos/${repository}/issues/comments/${id}`, { body });
      },
      async start(receive, failed) {
        if (connection.config.transport === "webhook") {
          if ((credentials.webhook_secret?.length ?? 0) < 32)
            throw new ValidationError("Set a webhook secret of at least 32 characters");
          return;
        }
        const account = await this.identity();
        let attempt = 0;

        const connect = async (url: URL): Promise<void> => {
          const current = new WebSocket(url.href, { headers: { Authorization: token } });
          socket = current;
          const opened = new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              reject(new ProviderFailure("socket_connect_timeout"));
              current.close();
            }, 8000);
            const fail = () => {
              clearTimeout(timeout);
              reject(new ProviderFailure("socket_connect_failed"));
            };
            current.addEventListener("error", fail, { once: true });
            current.addEventListener("close", fail, { once: true });
            current.addEventListener(
              "open",
              () => {
                clearTimeout(timeout);
                resolve();
              },
              { once: true },
            );
          });
          current.addEventListener("message", ({ data }) => {
            if (stopped || socket !== current || typeof data !== "string") return;
            const delivery = data.length <= 2_100_000 ? relayEvent(data, secret) : { status: 413 };
            const message = delivery.event
              ? githubChannelComment(
                  delivery.event,
                  delivery.payload,
                  connection.id,
                  repository,
                  account,
                )
              : null;
            if (message) receive(message);
            current.send(JSON.stringify({ Status: delivery.status, Header: {}, Body: "" }));
          });
          await opened;
          current.addEventListener(
            "close",
            () => {
              if (!stopped && socket === current) reconnect("socket_disconnected");
            },
            { once: true },
          );
        };

        const open = async () => {
          const previous = socket;
          socket = undefined;
          previous?.close();
          const saved = state?.loadCursor();
          const stale = hook ?? (saved && threadNumber.test(saved) ? `${hooks}/${saved}` : "");
          if (stale) await removeHook(stale);
          hook = undefined;
          const created = await request("POST", hooks, {
            name: "cli",
            events,
            active: false,
            config: {
              url: "",
              content_type: "json",
              insecure_ssl: "0",
              secret: secret.toString("hex"),
            },
          });
          const id = numberId(created.id);
          if (!id) throw new ProviderFailure("invalid_response");
          hook = `${hooks}/${id}`;
          state?.saveCursor(id);
          const url = typeof created.ws_url === "string" ? URL.parse(created.ws_url) : null;
          if (!url || !acceptsRelay(url)) throw new ProviderFailure("invalid_socket_url");
          await connect(url);
          await request("PATCH", hook, { active: true });
        };

        const reconnect = (code: string) => {
          failed(code);
          clearTimeout(retry);
          retry = setTimeout(
            () => {
              if (stopped) return;
              const previous = opening;
              opening = (async () => {
                await previous?.catch(() => {});
                if (!stopped) await open();
              })();
              void opening.then(
                () => {
                  attempt = 0;
                  if (!stopped && socket?.readyState === WebSocket.OPEN) failed("");
                },
                (error) => {
                  attempt++;
                  if (!stopped)
                    reconnect(
                      error instanceof ProviderFailure ? error.message : "socket_connect_failed",
                    );
                },
              );
            },
            Math.min(5000 * 2 ** attempt, 300_000),
          );
          retry.unref();
        };
        opening = open();
        await opening;
        failed("");
      },
      async stop() {
        stopped = true;
        clearTimeout(retry);
        await opening?.catch(() => {});
        socket?.close();
        if (hook) await removeHook(hook);
      },
    };
  };
}

export const github: ChannelProvider = {
  info: {
    id: "github",
    name: "GitHub",
    credentials: [
      { key: "token", label: "GitHub token", env: "ORC_GITHUB_CHANNEL_TOKEN" },
      { key: "webhook_secret", label: "Webhook secret", env: "ORC_GITHUB_CHANNEL_WEBHOOK_SECRET" },
    ],
    documentation: "https://docs.github.com/en/webhooks/using-webhooks/creating-webhooks",
    capabilities: {
      markdown: true,
      links: true,
      buttons: false,
      edit: true,
      threads: true,
      files: false,
      native_overrides: false,
      read: false,
    },
    setup: [
      "Use a GitHub token with permission to comment on this repository.",
      "Save and verify the connection. Add your numeric GitHub user ID as an approved sender.",
      "Add a routing rule, then comment with /orc on an issue or pull request.",
    ],
  },
  accountKey: "token",
  replyControls: false,
  transport: githubTransport(),
  destination: (chat, thread) => ({ repository: chat, thread }),
  render(message) {
    const links = message.links.map(({ label, url }) => `[${label}](${url})`);
    const text = [message.text, ...links].join("\n");
    const chunks = text.match(/[\s\S]{1,15000}/gu) ?? [];
    return {
      payloads: chunks.map((chunk) => ({ body: `${replyMarker}\n${chunk}` })),
      warnings: [],
    };
  },
  controls(text, _format, rows) {
    const commands = rows
      .flat()
      .map(({ label, value }) => `${label}: \`/orc ${value.replace(/^\//, "")}\``);
    return { body: [replyMarker, text, ...commands].join("\n") };
  },
  pairing() {
    throw new ValidationError("GitHub channels use approved sender IDs");
  },
};
