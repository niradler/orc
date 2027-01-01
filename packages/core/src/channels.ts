import { z } from "zod";
import { AgentRunSchema, optionsExceedPermissions } from "./agent-run.js";
import { AgentInstanceIdSchema } from "./chat.js";
import { agentEffortValues } from "./chat-options.js";
import { NotificationFilterSchema } from "./notifications.js";

export const ChannelProviderSchema = z.enum(["telegram", "slack", "slack-user", "github"]);
export const GitHubChannelTransportSchema = z.enum(["webhook", "relay"]);
export const GitHubChannelRepositorySchema = z
  .string()
  .trim()
  .max(140)
  .regex(/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i, "Use owner/repository")
  .refine((value) => !/\/\.{1,2}$/.test(value), "Use owner/repository")
  .transform((value) => value.toLowerCase());
export const ChannelBuiltinCommands = [
  { command: "help", description: "Chat controls and custom shortcuts" },
  { command: "status", description: "Current project, agent, model and session" },
  { command: "projects", description: "Select a project and its working folder" },
  { command: "project", description: "Select a project (alias for /projects)" },
  { command: "agent", description: "Select an agent or restore the default" },
  { command: "model", description: "Select a model or restore the default" },
  { command: "session", description: "New, list, switch or stop a conversation" },
  { command: "session_new", description: "Start a new conversation" },
  { command: "session_list", description: "Choose a conversation" },
  { command: "send", description: "Send a message to another live session" },
  { command: "stop", description: "Stop the current turn and queued messages" },
] as const;
export const ChannelCommandsSchema = z
  .array(
    z
      .object({
        command: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
        description: z.string().trim().min(1).max(100),
        prompt: z.string().trim().min(1).max(10000),
      })
      .strict(),
  )
  .max(50)
  .superRefine((commands, ctx) => {
    const names = commands.map((c) => c.command);
    if (
      new Set(names).size !== names.length ||
      names.some(
        (name) =>
          ["start", "orc", "projects", "sessions"].includes(name) ||
          ChannelBuiltinCommands.some((c) => c.command === name),
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "Command names must be unique and cannot replace ORC controls",
      });
  });
export function channelCommands(config: Record<string, unknown>) {
  return ChannelCommandsSchema.parse(config.commands ?? []);
}
export function channelCommand(text: string): { name: string; args: string } | null {
  let source = text.trim();
  const slack = source.match(/^\/orc(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (slack) source = `/${(slack[1]?.trim() || "help").replace(/^\//, "")}`;
  const match = source.match(/^\/([a-z][a-z0-9_]*)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  if (!match || match[1]?.toLowerCase() === "orc") return null;
  const name = (match[1] ?? "").toLowerCase();
  const args = match[2]?.trim() ?? "";
  if (!args && (name === "session_new" || name === "session_list"))
    return { name: "session", args: name === "session_new" ? "new" : "list" };
  return { name, args };
}
export type ChannelProviderId = z.infer<typeof ChannelProviderSchema>;
export const ChannelCapabilities = [
  "markdown",
  "links",
  "buttons",
  "edit",
  "threads",
  "files",
  "native_overrides",
] as const;
const ChannelReadingSupportSchema = z.object({
  available: z.boolean(),
  note: z.string().describe("How to use it, or why this provider cannot do it."),
});
export const ChannelReadingInfoSchema = z.object({
  chat_label: z.string(),
  chat_placeholder: z.string(),
  chat_help: z.string(),
  everything: z.string().describe("What agents can read when everything is allowed."),
  read: ChannelReadingSupportSchema,
  search: ChannelReadingSupportSchema,
});
export type ChannelReadingInfo = z.infer<typeof ChannelReadingInfoSchema>;
export type ChannelProviderInfo = {
  id: ChannelProviderId;
  name: string;
  credentials: { key: string; label: string; env: string; env_set?: boolean }[];
  documentation: string;
  capabilities: Record<(typeof ChannelCapabilities)[number], boolean>;
  reading: ChannelReadingInfo;
  setup: string[];
};
export type ChannelPairingView = {
  id: string;
  connection: string;
  expires_at: number;
  candidate: { chat_id: string; user_id: string; name: string } | null;
  confirmed: boolean;
};
const key = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-zA-Z0-9_-]+$/);
function boundedJson(value: unknown, depth = 0, budget = { nodes: 0 }): boolean {
  if (depth > 20 || ++budget.nodes > 10000) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 100000;
  if (Array.isArray(value)) return value.every((item) => boundedJson(item, depth + 1, budget));
  if (typeof value === "object")
    return Object.entries(value).every(
      ([key, item]) =>
        !["__proto__", "prototype", "constructor"].includes(key) &&
        boundedJson(item, depth + 1, budget),
    );
  return false;
}
const native = z
  .record(z.string(), z.unknown())
  .refine(
    (value) => boundedJson(value) && JSON.stringify(value).length <= 262144,
    "Native payload must be bounded JSON (256 KB, depth 20)",
  );
export const ChannelFields = [
  "sender",
  "chat",
  "thread",
  "text",
  "command",
  "is_direct",
  "is_mention",
  "is_followup",
  "kind",
] as const;
export const ChannelOperators = ["is", "in", "contains", "contains_any", "starts_with"] as const;
export type ChannelTimeWindow = { days?: number[]; from: string; to: string; tz?: string };
export const ChannelSessionPolicies = ["continue", "thread", "message"] as const;
export type ChannelCondition =
  | { always: true }
  | {
      field: (typeof ChannelFields)[number];
      op: (typeof ChannelOperators)[number];
      value: string | boolean | string[];
    }
  | { time: ChannelTimeWindow }
  | { all: ChannelCondition[] }
  | { any: ChannelCondition[] }
  | { not: ChannelCondition };

export function isChannelCatchAll(input: unknown): input is { always: true } {
  return (
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.keys(input).length === 1 &&
    "always" in input &&
    input.always === true
  );
}

const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
function validTimeWindow(input: unknown): input is ChannelTimeWindow {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const w = input as Record<string, unknown>;
  if (Object.keys(w).some((k) => !["days", "from", "to", "tz"].includes(k))) return false;
  if (typeof w.from !== "string" || typeof w.to !== "string") return false;
  if (!clock.test(w.from) || !clock.test(w.to) || w.from === w.to) return false;
  if (
    w.days !== undefined &&
    !(
      Array.isArray(w.days) &&
      w.days.length > 0 &&
      w.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    )
  )
    return false;
  if (w.tz === undefined) return true;
  if (typeof w.tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: w.tz });
    return true;
  } catch {
    return false;
  }
}
export function validChannelCondition(
  input: unknown,
  depth = 0,
  budget = { nodes: 0 },
): input is ChannelCondition {
  if (
    depth > 5 ||
    ++budget.nodes > 100 ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  )
    return false;
  const item = input as Record<string, unknown>;
  const keys = Object.keys(item);
  if (keys.length === 1) {
    if ("always" in item) return depth === 0 && item.always === true;
    if ("not" in item) return validChannelCondition(item.not, depth + 1, budget);
    if ("time" in item) return validTimeWindow(item.time);
    const children = item.all ?? item.any;
    return (
      ("all" in item || "any" in item) &&
      Array.isArray(children) &&
      children.length > 0 &&
      children.every((child) => validChannelCondition(child, depth + 1, budget))
    );
  }
  if (keys.length !== 3 || !keys.every((k) => ["field", "op", "value"].includes(k))) return false;
  if (
    !(ChannelFields as readonly unknown[]).includes(item.field) ||
    !(ChannelOperators as readonly unknown[]).includes(item.op)
  )
    return false;
  if (item.op === "in" || item.op === "contains_any")
    return (
      Array.isArray(item.value) &&
      item.value.length > 0 &&
      item.value.length <= 100 &&
      item.value.every((v) => typeof v === "string" && v.length <= 1000)
    );
  if (item.op !== "is")
    return typeof item.value === "string" && item.value.length > 0 && item.value.length <= 1000;
  return (
    typeof item.value === "boolean" || (typeof item.value === "string" && item.value.length <= 1000)
  );
}

export const ChannelRouteSchema = z
  .object({
    id: key,
    name: z.string().trim().min(1).max(100),
    enabled: z.boolean().default(true),
    condition: z
      .unknown()
      .refine(
        (value): boolean => validChannelCondition(value),
        "Use field/op/value, a time window, nonempty all/any/not groups (maximum depth 5 and 100 conditions), or a top-level always:true fallback",
      ),
    action: z.discriminatedUnion("type", [
      z.object({ type: z.literal("ignore") }).strict(),
      z
        .object({
          type: z.literal("agent"),
          ...AgentRunSchema.shape,
          instance_id: AgentInstanceIdSchema.optional(),
          project_id: z.string().min(1).max(100),
          session: z.enum(ChannelSessionPolicies).default("continue"),
        })
        .strict()
        .refine((action) => !optionsExceedPermissions(action.options, action.permissions), {
          path: ["options"],
          message: "Launch options approve more than the chosen permissions allow",
        })
        .refine(
          (action) => {
            if (!action.effort || action.agent === "default") return true;
            const efforts = agentEffortValues(
              action.agent === "codex-cli" ? "codex" : action.agent,
            );
            return !efforts || efforts.includes(action.effort);
          },
          {
            path: ["effort"],
            message: "This agent does not support that reasoning effort.",
          },
        ),
      z.object({ type: z.literal("job"), job_id: z.string().min(1).max(100) }).strict(),
    ]),
  })
  .strict();

export const CHANNEL_ANY = "*";
export function targetAccepts(
  target: Pick<ChannelTarget, "chat_id" | "thread_id" | "user_ids">,
  chat: string,
  thread: string | undefined,
  sender: string,
  fromOrc = false,
): boolean {
  return (
    (target.chat_id === CHANNEL_ANY || target.chat_id === chat) &&
    (!target.thread_id || target.thread_id === thread) &&
    ((!fromOrc && target.user_ids.includes(CHANNEL_ANY)) || target.user_ids.includes(sender))
  );
}

export const ChannelTargetSchema = z
  .object({
    id: key,
    name: z.string().trim().min(1).max(100),
    chat_id: z.string().trim().min(1).max(200),
    thread_id: z.string().trim().min(1).max(200).optional(),
    user_ids: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
    project_ids: z.array(z.string().min(1).max(100)).max(100).default([]),
    inbound: z.boolean().default(false),
    outbound: z.boolean().default(true),
    attention: z.boolean().default(false),
    notifications: NotificationFilterSchema.optional(),
  })
  .strict();

export const ChannelReadChatsSchema = z.array(z.string().trim().min(1).max(200)).max(100);
export function channelReadChats(config: Record<string, unknown>): string[] {
  return ChannelReadChatsSchema.parse(config.read_chats ?? []);
}

export const ChannelConnectionSchema = z
  .object({
    id: key,
    name: z.string().trim().min(1).max(100),
    provider: ChannelProviderSchema,
    enabled: z.boolean().default(false),
    revision: z.number().int().min(0).default(0),
    config: native.default({}),
    credentials: z.record(z.string(), z.string().max(10000)).default({}),
    targets: z.array(ChannelTargetSchema).max(100).default([]),
    routes: z.array(ChannelRouteSchema).max(100).default([]),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.provider === "github") {
      if (
        v.config.transport !== undefined &&
        !GitHubChannelTransportSchema.safeParse(v.config.transport).success
      )
        ctx.addIssue({
          code: "custom",
          path: ["config", "transport"],
          message: "Choose signed webhook or development relay",
        });
      const repository = GitHubChannelRepositorySchema.safeParse(v.config.repository);
      if ((v.enabled || v.config.repository || v.targets.length) && !repository.success)
        ctx.addIssue({
          code: "custom",
          path: ["config", "repository"],
          message: "Use owner/repository",
        });
      for (const [index, target] of v.targets.entries()) {
        if (repository.success && target.chat_id !== repository.data)
          ctx.addIssue({
            code: "custom",
            path: ["targets", index, "chat_id"],
            message: "Use the connected GitHub repository as the recipient",
          });
        if (target.thread_id && !/^[1-9][0-9]{0,15}$/.test(target.thread_id))
          ctx.addIssue({
            code: "custom",
            path: ["targets", index, "thread_id"],
            message: "Use a GitHub issue or PR number",
          });
        if (target.notifications?.enabled && !target.thread_id)
          ctx.addIssue({
            code: "custom",
            path: ["targets", index, "notifications"],
            message: "Notifications need a GitHub issue or PR number",
          });
        if (target.attention)
          ctx.addIssue({
            code: "custom",
            path: ["targets", index],
            message: "GitHub comments cannot receive approvals or questions",
          });
      }
    }
    const commands = ChannelCommandsSchema.safeParse(v.config.commands ?? []);
    if (!commands.success)
      ctx.addIssue({
        code: "custom",
        message: commands.error.message,
        path: ["config", "commands"],
      });
    if (!ChannelReadChatsSchema.safeParse(v.config.read_chats ?? []).success)
      ctx.addIssue({
        code: "custom",
        message: "config.read_chats must list up to 100 conversation IDs, or * for all",
        path: ["config", "read_chats"],
      });
    for (const [index, target] of v.targets.entries()) {
      if (target.attention && target.user_ids.includes(CHANNEL_ANY))
        ctx.addIssue({
          code: "custom",
          message: "Approvals and questions need named senders, not any sender",
          path: ["targets", index],
        });
      if (
        target.chat_id === CHANNEL_ANY &&
        (target.attention || target.notifications?.enabled || target.thread_id)
      )
        ctx.addIssue({
          code: "custom",
          message:
            "A destination for any chat receives replies only; notifications and threads need a fixed chat",
          path: ["targets", index],
        });
    }
    for (const field of ["targets", "routes"] as const) {
      if (new Set(v[field].map((x) => x.id)).size !== v[field].length)
        ctx.addIssue({ code: "custom", message: `Duplicate ${field} IDs`, path: [field] });
    }
    if (
      v.routes.some(
        (route, index) => isChannelCatchAll(route.condition) && index !== v.routes.length - 1,
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "The Otherwise rule must be last; only one is allowed",
        path: ["routes"],
      });
  });

export const ChannelSaveSchema = ChannelConnectionSchema;
export const ChannelMessageSchema = z
  .object({
    text: z.string().min(1).max(100000),
    format: z.enum(["markdown", "plain"]).default("markdown"),
    links: z
      .array(
        z
          .object({ label: z.string().min(1).max(100), url: z.url().regex(/^https?:\/\//) })
          .strict(),
      )
      .max(20)
      .default([]),
  })
  .strict();
export const ChannelSendSchema = z
  .object({
    connection: key,
    target: key,
    message: ChannelMessageSchema,
    overrides: native
      .optional()
      .describe(
        "Native provider message payload. All message fields pass through; explicit fields replace generated fields. Credentials and destination are controlled by ORC.",
      ),
    project_id: z.string().min(1).max(100).nullable().optional(),
    idempotency_key: z.string().min(1).max(200).optional(),
    chat_id: z.string().trim().min(1).max(200).optional(),
    thread_id: z.string().min(1).max(200).optional(),
  })
  .strict();
export const ChannelUpdateSchema = ChannelSendSchema.omit({
  connection: true,
  target: true,
  idempotency_key: true,
  chat_id: true,
});
export const ChannelReadSchema = z
  .object({
    link: z.url().max(2000).optional().describe("Provider message, thread or channel link."),
    chat_id: z.string().trim().min(1).max(200).optional().describe("Conversation to read."),
    thread_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Thread to read inside chat_id."),
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe("Search instead of reading. channel_list shows each provider's search syntax."),
    limit: z.number().int().min(1).max(100).default(30),
    cursor: z.string().min(1).max(500).optional().describe("next_cursor from the previous page."),
  })
  .strict()
  .superRefine((input, ctx) => {
    if ([input.link, input.chat_id, input.query].filter(Boolean).length !== 1)
      ctx.addIssue({ code: "custom", message: "Supply exactly one of link, chat_id or query" });
    if (input.thread_id && !input.chat_id)
      ctx.addIssue({ code: "custom", message: "thread_id needs chat_id", path: ["thread_id"] });
  });
export const ChannelHistorySchema = z.object({
  messages: z.array(
    z.object({
      id: z.string(),
      kind: z.string().optional().describe("What the message is, such as issue or review."),
      title: z.string().optional(),
      state: z.string().optional(),
      chat_id: z.string(),
      chat_name: z.string().optional(),
      thread_id: z.string().optional(),
      sender: z.string(),
      sender_name: z.string().optional(),
      time: z.string(),
      text: z.string(),
      files: z.array(z.string()).optional(),
      reply_count: z.number().int().optional(),
      link: z.string().optional(),
    }),
  ),
  next_cursor: z.string().nullable(),
  skipped: z
    .array(z.object({ chat_id: z.string(), reason: z.string() }))
    .optional()
    .describe("Chosen conversations this search could not reach. Their messages are missing."),
});
export type ChannelRead = z.infer<typeof ChannelReadSchema>;
export type ChannelReadInput = z.input<typeof ChannelReadSchema>;
export type ChannelHistory = z.infer<typeof ChannelHistorySchema>;
export const ChannelViewSchema = z.object({
  id: key,
  name: z.string(),
  provider: ChannelProviderSchema,
  enabled: z.boolean(),
  revision: z.number().int(),
  config: native,
  targets: z.array(ChannelTargetSchema),
  routes: z.array(ChannelRouteSchema),
  credentials: z.record(
    z.string(),
    z.object({ configured: z.boolean(), source: z.enum(["environment", "stored", "missing"]) }),
  ),
  identity: z.object({ id: z.string(), name: z.string() }).nullable(),
  status: z.enum(["disabled", "setup", "ready", "error"]),
  error: z.string().nullable(),
});
export type ChannelView = z.infer<typeof ChannelViewSchema>;
export const ChannelReceiptSchema = z.object({
  id: z.string(),
  connection: z.string(),
  target: z.string(),
  project_id: z.string().nullable(),
  status: z.enum(["sending", "accepted", "failed", "unknown", "partial"]),
  provider_ids: z.array(z.string()),
  destination: z.object({ chat_id: z.string(), thread_id: z.string().optional() }).optional(),
  error: z.string().nullable(),
  created_at: z.number(),
});
export type ChannelConnection = z.infer<typeof ChannelConnectionSchema>;
export type ChannelTarget = z.infer<typeof ChannelTargetSchema>;
export type ChannelRoute = z.infer<typeof ChannelRouteSchema>;
export type ChannelMessage = z.infer<typeof ChannelMessageSchema>;
export type ChannelSend = z.infer<typeof ChannelSendSchema>;
export type ChannelReceipt = z.infer<typeof ChannelReceiptSchema>;
export const ChannelRetryViewSchema = z.object({
  id: z.string(),
  comment_url: z.url(),
  preview: z.string(),
  created_at: z.number(),
});
export type ChannelRetryView = z.infer<typeof ChannelRetryViewSchema>;

export type ChannelInbound = {
  origin?: { url: string };
  retry?: { route_id: string; target_id: string; project_id: string; revision: number };
  attachments?: {
    fileId: string;
    name: string;
    mimeType: string;
    size?: number;
    description?: string;
    customEmojiId?: string;
  }[];
  context?: string;
  initial_context?: string;
  reply_context?: string;
  slack?: {
    workspace?: string | undefined;
    channelType?: string | undefined;
    name?: string | undefined;
  };
  event?: "reaction" | "edit" | "system";
  connection: string;
  sender: string;
  /** Provider display name, for agent context only; `sender` stays the identity. */
  sender_name?: string | undefined;
  chat: string;
  thread?: string | undefined;
  root?: string | undefined;
  text: string;
  message_id: string;
  kind: "message" | "action";
  is_direct: boolean;
  is_mention: boolean;
  is_followup?: boolean;
  /** Another ORC wrote it: answered only when this ORC is named, never trusted like a person. */
  from_orc?: boolean;
};
