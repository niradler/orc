import { changes } from "@orcai/core/changes";
import { type HumanRequest, parseSnoozeDurationSeconds } from "@orcai/core/human-requests";
import { currentHumanRequest, type HumanRequestStore } from "@orcai/db/human-requests";
import { NotificationDeliveryStore } from "@orcai/db/notification-deliveries";
import { redactSecrets } from "./redact.js";
import type { GatewayAdapter, IncomingMessage, SupportsInlineButtons } from "./types.js";

type Target = {
  platform: string;
  provider?: string;
  chat_id: string;
  project_id: string | null;
  thread_id: string | null;
};
const destination = (chatId: string, threadId?: string | null) =>
  JSON.stringify([chatId, threadId ?? null]);
const credentialFields = new Set([
  "token",
  "bottoken",
  "apptoken",
  "accesstoken",
  "refreshtoken",
  "secret",
  "clientsecret",
  "password",
  "apikey",
  "authorization",
  "cookie",
  "privatekey",
  "credentials",
  "orcapisecret",
  "orctelegramtoken",
]);
function privateInput(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (typeof value === "string")
    return (
      redactSecrets(value) !== value ||
      /Bearer\s+\S+|(?:password|secret|token|api[_-]?key)\s*[=:]\s*\S+/i.test(value)
    );
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => privateInput(item, depth + 1));
  return Object.entries(value).some(
    ([key, item]) =>
      (credentialFields.has(key.replace(/[_-]/g, "").toLowerCase()) &&
        item !== null &&
        item !== "") ||
      privateInput(item, depth + 1),
  );
}

function approvalInput(action: NonNullable<HumanRequest["input"]["action"]>): unknown {
  const input = action.input as Record<string, unknown>;
  const meta = input?._meta as Record<string, unknown> | undefined;
  const item = input?.item as Record<string, unknown> | undefined;
  if (
    meta?.codex_approval_kind === "mcp_tool_call" &&
    item?.type === "mcpToolCall" &&
    typeof item.server === "string" &&
    typeof item.tool === "string" &&
    action.tool === `mcp__${item.server}__${item.tool}` &&
    JSON.stringify(meta.tool_params) === JSON.stringify(item.arguments)
  )
    return { arguments: item.arguments };
  return action.input;
}

/** Uses the existing gateway's authorized targets and event dispatch. No agent listener. */
export class HumanRequestChannels {
  constructor(
    private readonly store: HumanRequestStore,
    private readonly webBaseUrl?: string,
  ) {}

  private configuredWebBaseUrl(): string {
    const explicit = this.webBaseUrl?.trim();
    if (explicit) return explicit.replace(/\/+$/, "");
    try {
      return new NotificationDeliveryStore(this.store.db)
        .policy()
        .base_url.trim()
        .replace(/\/+$/, "");
    } catch {
      return "";
    }
  }

  async notify(adapters: ReadonlyMap<string, GatewayAdapter>, targets: Target[]): Promise<void> {
    for (const entry of this.store.list()) {
      const request = currentHumanRequest(this.store, entry.id);
      if (request.status !== "pending" || this.store.isSnoozed(request)) continue;
      for (const target of targets) {
        const source = request.input.origin.channel;
        if (
          source &&
          (target.platform !== `${source.connection}:${source.target}` ||
            target.chat_id !== source.chat_id ||
            (target.thread_id ?? null) !== (source.thread_id ?? null))
        )
          continue;
        if (
          !request.input.notify.includes(
            (target.provider ?? target.platform) as "telegram" | "slack" | "slack-user",
          ) ||
          target.project_id !== request.input.project_id
        )
          continue;
        const adapter = adapters.get(target.platform);
        if (!adapter) continue;
        const key = destination(target.chat_id, target.thread_id);

        if (request.input.kind === "secret") {
          if (!this.store.reserveNotification(request, target.platform, key, false)) continue;
          const webBase = this.configuredWebBaseUrl();
          const fieldLabels = (request.input.fields ?? []).map((field) => field.label).join(", ");
          const text = webBase
            ? [
                `Notifications · Secret request`,
                request.input.title ?? "Credentials requested",
                fieldLabels ? `Fields: ${fieldLabels}` : "",
                `Open ORC to enter securely: ${webBase}/notifications?request=${encodeURIComponent(request.id)}`,
                "Do not reply with secrets in chat.",
              ]
                .filter(Boolean)
                .join("\n")
            : "Open ORC to answer this secret request";
          try {
            await adapter.send(target.chat_id, text, {
              threadId: target.thread_id ?? undefined,
              projectId: request.input.project_id,
            });
            this.store.notificationSent(request.id, target.platform, key);
            if (!webBase && request.input.origin.channel) {
              try {
                const latest = currentHumanRequest(this.store, request.id);
                if (latest.status === "pending") {
                  this.store.unavailable(
                    latest.id,
                    latest.version,
                    "Open ORC to answer this secret request",
                  );
                }
              } catch {}
            }
          } catch {}
          continue;
        }

        const action = request.input.action;
        const sensitive = privateInput(request.input);
        const detail = sensitive
          ? "This request contains sensitive input. Review it in ORC."
          : [
              request.input.prompt,
              action
                ? `Host: ${action.host}\nFolder: ${action.cwd}\n${action.tool}\n${JSON.stringify(approvalInput(action), null, 2)}`
                : "",
              request.input.choices.length
                ? `Choices:\n${request.input.choices.map((choice) => `${choice}${Object.hasOwn(request.input.choice_descriptions, choice) && request.input.choice_descriptions[choice] ? `: ${request.input.choice_descriptions[choice]}` : ""}`).join("\n")}`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n");
        const canReply = !sensitive && detail.length <= 2400 && !request.input.multi_select;
        if (!this.store.reserveNotification(request, target.platform, key, canReply)) continue;
        const command = `/attention ${request.id} ${request.version}`;
        const instructions = !canReply
          ? "Open Notifications in ORC to review and respond."
          : request.input.kind === "approval"
            ? `${command} approve\n${command} deny`
            : `${command} answer Your answer here`;
        const text = `Notifications · ${sensitive ? "ORC" : request.input.origin.backend}\n${detail.slice(0, 2800)}${canReply ? "" : "\n[Full request in ORC]"}\n\n${instructions}`;
        try {
          const buttons = !canReply
            ? []
            : request.input.kind === "approval"
              ? [
                  [
                    { label: "Approve", value: `${command} approve` },
                    { label: "Deny", value: `${command} deny` },
                  ],
                ]
              : request.input.choices.map((choice) => [
                  { label: choice.slice(0, 60), value: `${command} answer ${choice}` },
                ]);
          if (buttons.length && "sendWithButtons" in adapter)
            await (adapter as GatewayAdapter & SupportsInlineButtons).sendWithButtons(
              target.chat_id,
              text,
              buttons,
              { threadId: target.thread_id ?? undefined, projectId: request.input.project_id },
            );
          else
            await adapter.send(target.chat_id, text, {
              threadId: target.thread_id ?? undefined,
              projectId: request.input.project_id,
            });
          this.store.notificationSent(request.id, target.platform, key);
        } catch {
          // The durable lease retries after reconnect; duplicate notifications cannot duplicate decisions.
        }
      }
    }
  }

  /** Must only be called after the gateway verifies the current authorized user. */
  replyToPendingQuestion(
    message: IncomingMessage,
    policy?: { attention: boolean; project_ids: string[]; sideSessions?: ReadonlySet<string> },
  ): string | null {
    if (!message.text.trim() || message.text.trim().startsWith("/")) return null;
    const pending = this.store.list().filter((request) => {
      const source = request.input.origin.channel;
      return (
        request.status === "pending" &&
        request.input.kind === "question" &&
        source &&
        `${source.connection}:${source.target}` === message.connectionId &&
        source.chat_id === message.chatId &&
        source.sender_id === message.userId &&
        (source.thread_id ?? null) === (message.threadId ?? null)
      );
    });
    if (!pending.length) return null;
    if (pending.length !== 1)
      return "More than one question is waiting. Use the response instructions on the question you want to answer, or open Notifications in ORC.";
    const request = pending[0];
    if (!request) return null;
    return this.reply(
      { ...message, text: `/attention ${request.id} ${request.version} answer ${message.text}` },
      policy,
    );
  }

  reply(
    message: IncomingMessage,
    policy?: { attention: boolean; project_ids: string[]; sideSessions?: ReadonlySet<string> },
  ): string | null {
    if (!/^\/attention(?:@\w+)?(?:\s|$)/.test(message.text.trim())) return null;
    if (policy && !policy.attention)
      return "Questions and approvals are disabled for this recipient. Review the request in ORC.";
    const match = message.text
      .trim()
      .match(
        /^\/attention(?:@\w+)?\s+(\S+)\s+(\d+)\s+(approve|deny|answer|snooze)(?:\s+([\s\S]+))?$/,
      );
    if (!match)
      return "Use /attention <request-id> <version> answer <text>, approve, deny, or snooze <duration>. Open Notifications in ORC for request details.";
    const [, id = "", rawVersion, operation, answer] = match;
    const version = Number(rawVersion);
    try {
      if (
        !this.store.canReply(
          id,
          version,
          message.connectionId ?? message.platform,
          destination(message.chatId, message.threadId),
        )
      )
        return "This request was not offered for replies in this chat/thread. Open Notifications in ORC.";
      const request: HumanRequest = currentHumanRequest(this.store, id);
      if (
        policy?.project_ids.length &&
        !(
          policy.sideSessions?.has(request.input.origin.session_id) &&
          request.input.origin.channel &&
          `${request.input.origin.channel.connection}:${request.input.origin.channel.target}` ===
            (message.connectionId ?? message.platform) &&
          request.input.origin.channel.chat_id === message.chatId &&
          (request.input.origin.channel.thread_id ?? null) === (message.threadId ?? null)
        ) &&
        (!request.input.project_id || !policy.project_ids.includes(request.input.project_id))
      )
        return "This recipient no longer has access to the request project. Review it in ORC.";
      if (request.input.origin.channel && request.input.origin.channel.sender_id !== message.userId)
        return "Only the originating sender may answer this request.";
      if (request.input.kind === "secret") {
        return "Secrets cannot be sent in chat. Open ORC to answer this secret request.";
      }
      if (operation === "snooze") {
        const seconds = answer ? parseSnoozeDurationSeconds(answer) : null;
        if (!seconds)
          return "Use /attention <request-id> <version> snooze <duration> (for example 15m, 1h, 3h).";
        this.store.snooze(id, version, this.store.currentTime() + seconds * 1000);
        changes.publish("human-requests", "notifications");
        return `Request snoozed for ${answer?.trim()}. You can still answer earlier here or in ORC.`;
      }
      if (request.input.kind === "question") {
        if (operation !== "answer" || !answer?.trim()) return "This question needs an answer.";
        this.store.respond(id, version, { kind: "question", answer });
      } else {
        if (operation === "answer") return "This action needs approve or deny.";
        this.store.respond(id, version, { kind: "approval", approved: operation === "approve" });
      }
      changes.publish("human-requests", "notifications");
      return "Response saved. ORC will deliver it to the originating agent; check Notifications for delivery status.";
    } catch {
      return "This request is stale, cancelled, expired, or already answered. Reload Notifications in ORC.";
    }
  }
}
