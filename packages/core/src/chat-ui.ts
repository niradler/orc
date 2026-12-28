import { defineCatalog, type Spec, validateSpec } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { z } from "zod";

/** Fence language for a json-render spec inside a chat message. */
export const CHAT_UI_FENCE = "orc-ui";
export const CHAT_UI_MAX_ELEMENTS = 200;
/** Inline sandboxed HTML is a snippet beside the answer, not a saved page. */
export const CHAT_UI_HTML_MAX_LENGTH = 20_000;
/** Per-type caps keep one answer from stacking dozens of heavy frames or charts. */
export const CHAT_UI_MAX_CHARTS = 8;
export const CHAT_UI_MAX_HTML = 4;
export const CHAT_UI_MAX_PRESS_ACTIONS = 10;

const TaskStatus = z.enum([
  "todo",
  "queued",
  "doing",
  "review",
  "changes_requested",
  "blocked",
  "done",
  "paused",
  "cancelled",
]);
const TaskPriority = z.enum(["low", "normal", "high", "critical"]);
const Limit = z.number().int().min(1).max(50).optional();
const EntityId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
const Text = (max: number) => z.string().trim().min(1).max(max);
const SeriesName = Text(40);

const TableProps = z
  .object({
    columns: z.array(Text(40)).min(1).max(6),
    rows: z.array(z.array(z.string().trim().min(1).max(200)).max(6)).max(50),
    caption: Text(120).optional(),
  })
  .refine((props) => props.rows.every((row) => row.length === props.columns.length), {
    message: "Every row needs one cell per column",
    path: ["rows"],
  });

const ChartProps = z
  .object({
    kind: z.enum(["line", "bar", "area"]).optional(),
    labels: z.array(z.string().max(24)).max(24),
    series: z
      .array(z.object({ name: SeriesName, values: z.array(z.number()).max(24) }))
      .min(1)
      .max(4),
    title: Text(80).optional(),
  })
  .refine(
    (props) =>
      new Set(props.series.map((series) => series.name)).size === props.series.length &&
      props.series.every((series) => series.values.length === props.labels.length),
    {
      message: "Series names must be unique and every series needs one value per label",
      path: ["series"],
    },
  );

export const chatUiCatalog = defineCatalog(schema, {
  components: {
    Stack: {
      props: z.object({
        direction: z.enum(["vertical", "horizontal"]).optional(),
        gap: z.enum(["sm", "md", "lg"]).optional(),
      }),
      slots: ["default"],
      description: "Groups children vertically (default) or in a wrapping row.",
    },
    Button: {
      props: z.object({
        label: z.string(),
        variant: z.enum(["primary", "secondary", "destructive"]).optional(),
      }),
      description:
        'Runs an action on press: "on": {"press": {"action": "<name>", "params": {...}}}. Use one primary button per block.',
    },
    Task: {
      props: z.object({ id: EntityId }),
      description:
        "Live task with status control, progress and links; use when the user wants to follow or act on it.",
    },
    TaskList: {
      props: z.object({
        projectId: EntityId.optional(),
        status: TaskStatus.optional(),
        limit: Limit,
      }),
      description:
        "Live task rows, optionally filtered by project id and status (default limit 10).",
    },
    Job: {
      props: z.object({ id: EntityId }),
      description:
        "Live ORC job by id: trigger, schedule, last/next run, enabled state and Run now.",
    },
    SessionList: {
      props: z.object({ projectId: EntityId.optional(), limit: Limit }),
      description:
        "Live session activity, summaries and related task links; long content expands/fullscreens.",
    },
    Scratchpad: {
      props: z.object({ id: EntityId }),
      description:
        "Saved HTML dashboards, Excalidraw diagrams and documents by id; inline preview, expand/fullscreen and editor. HTML must be self-contained: embed data, inline chart code/SVG; window.orc.fetch works only when the human opts in, so fall back to the embedded data.",
    },
    Metric: {
      props: z.object({
        label: Text(80),
        value: z.union([z.number(), Text(24)]),
        unit: Text(12).optional(),
        hint: Text(60).optional(),
        trend: z.enum(["up", "down", "flat"]).optional(),
      }),
      description:
        "One headline number with a label, optional unit and trend hint; group several in a horizontal Stack.",
    },
    Progress: {
      props: z.object({ value: z.number().int().min(0).max(100), label: Text(80).optional() }),
      description: "Determinate progress from 0 to 100 with an optional label.",
    },
    Table: {
      props: TableProps,
      description:
        "Static columns and rows (max 6 columns, 50 rows); cells wrap and phones scroll the table sideways.",
    },
    Sparkline: {
      props: z.object({ values: z.array(z.number()).min(2).max(60), label: Text(60).optional() }),
      description: "Small trend series without axes; the latest value is shown beside the label.",
    },
    Chart: {
      props: ChartProps,
      description:
        "Line, bar or area chart with tooltip and legend (max 4 series, 24 points); labels.length must equal every series length, and no labels means an empty state.",
    },
    KeyValue: {
      props: z.object({
        items: z
          .array(z.object({ label: Text(40), value: z.string().max(200) }))
          .min(1)
          .max(8),
        title: Text(60).optional(),
      }),
      description: "Compact definition list for a handful of labelled values (max 8).",
    },
    Callout: {
      props: z.object({
        tone: z.enum(["info", "warn", "error", "done"]),
        text: Text(280),
        title: Text(60).optional(),
      }),
      description: "One short note in an info, warn, error or done tone; keep the text brief.",
    },
    Html: {
      props: z.object({
        html: z.string().min(1).max(CHAT_UI_HTML_MAX_LENGTH),
        title: Text(80).optional(),
        height: z.enum(["short", "tall"]).optional(),
      }),
      description:
        "Inline sandboxed HTML (max 20k characters) on an opaque origin: no ORC API, storage, credentials or parent access, and CSP blocks scripted requests, network images, fonts and forms. The frame can still navigate itself, so its content is untrusted; its scripts run on the page's main thread.",
    },
    SessionUsage: {
      props: z.object({ sessionId: EntityId }),
      description:
        "Live context usage for a session id: latest request input tokens and cached share; figures are omitted when the session records none.",
    },
    FlowPreview: {
      props: z
        .strictObject({
          draftId: EntityId.optional(),
          runId: EntityId.optional(),
          taskId: EntityId.optional(),
        })
        .refine((props) => Object.values(props).filter(Boolean).length === 1, {
          message: "Choose exactly one of draftId, runId or taskId",
        }),
      description:
        "Choose one: draftId for drafts, runId for Assistant factory runs only, taskId for the latest task run.",
    },
  },
  actions: {
    "task.update": {
      params: z.object({
        id: EntityId,
        status: TaskStatus.optional(),
        priority: TaskPriority.optional(),
        progress: z.number().int().min(0).max(100).optional(),
      }),
      description: "Update a task's status, priority or progress.",
    },
    "task.comment": {
      params: z.object({ id: EntityId, content: z.string().min(1).max(10000) }),
      description: "Add a comment to a task as the signed-in user.",
    },
    "task.delete": {
      params: z.object({ id: EntityId }),
      description: "Delete a task. The user always confirms first.",
    },
    "job.run": {
      params: z.object({ id: EntityId }),
      description: "Trigger a job run now. The user always confirms first.",
    },
    "job.setEnabled": {
      params: z.object({ id: EntityId, enabled: z.boolean() }),
      description: "Enable or disable a job.",
    },
  },
});

export type ChatUiActionName = keyof typeof chatUiCatalog.data.actions;
/** Actions the web client confirms with the user regardless of the spec. */
export const CHAT_UI_CONFIRMED_ACTIONS: ReadonlySet<ChatUiActionName> = new Set([
  "task.delete",
  "job.run",
]);

export const ChatUiActionOutcomeSchema = z.enum(["success", "error", "cancelled"]);
export type ChatUiActionOutcome = z.infer<typeof ChatUiActionOutcomeSchema>;

const ChatUiActionResultSchema = z
  .object({
    action: z.enum(
      Object.keys(chatUiCatalog.data.actions) as [ChatUiActionName, ...ChatUiActionName[]],
    ),
    params: z.record(z.string(), z.unknown()),
    outcome: ChatUiActionOutcomeSchema,
    error: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .superRefine((result, context) => {
    const params = chatUiCatalog.data.actions[result.action]?.params.safeParse(result.params);
    if (params && !params.success)
      context.addIssue({
        code: "custom",
        path: ["params"],
        message: `Invalid ${result.action} parameters`,
      });
    if ((result.outcome === "error") !== (result.error !== undefined))
      context.addIssue({
        code: "custom",
        path: ["error"],
        message: "Send error exactly when the outcome is error",
      });
  });
export type ChatUiActionResult = z.infer<typeof ChatUiActionResultSchema>;

/** What a pressed Button did, reported by the browser that ran it. */
export const ChatUiActionReportSchema = z
  .object({
    /** One id per press, so a retried report is recorded once. */
    press_id: z.string().uuid(),
    /** One entry per action the Button ran, in order. */
    results: z.array(ChatUiActionResultSchema).min(1).max(CHAT_UI_MAX_PRESS_ACTIONS),
  })
  .strict();
export type ChatUiActionReport = z.infer<typeof ChatUiActionReportSchema>;

export function chatUiActionSuccessText(
  name: ChatUiActionName,
  params: Record<string, unknown>,
): string {
  switch (name) {
    case "task.update":
      return "Task updated";
    case "task.comment":
      return "Comment added";
    case "task.delete":
      return "Task deleted";
    case "job.run":
      return "Job run started";
    case "job.setEnabled":
      return params.enabled ? "Job enabled" : "Job disabled";
  }
}

export type ChatUiParseResult =
  | { ok: true; spec: Spec }
  | { ok: false; error: string; padId?: string };

const BindingSchema = z
  .object({
    action: z.string(),
    params: z.record(z.string(), z.unknown()).default({}),
    confirm: z.unknown().optional(),
  })
  .strict();
const ElementSchema = z
  .object({
    type: z.string(),
    props: z.record(z.string(), z.unknown()).default({}),
    children: z.array(z.string()).max(CHAT_UI_MAX_ELEMENTS).default([]),
    on: z
      .record(
        z.string(),
        z.union([BindingSchema, z.array(BindingSchema).max(CHAT_UI_MAX_PRESS_ACTIONS)]),
      )
      .optional(),
  })
  .strict();
const SpecSchema = z
  .object({
    root: z.string(),
    elements: z.record(z.string(), ElementSchema),
    state: z.record(z.string(), z.unknown()).optional(),
    source: z.strictObject({ padId: EntityId }).optional(),
  })
  .strict();

function actionBinding(binding: z.infer<typeof BindingSchema>) {
  return { action: binding.action, params: binding.params };
}

/** Parses a fenced spec and checks structure, component props and action names. */
export function parseChatUiSpec(source: string, data?: Record<string, unknown>): ChatUiParseResult {
  if (source.length > 1_000_000) return { ok: false, error: "Spec exceeds 1 MB" };
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    return { ok: false, error: `Invalid JSON: ${(error as Error).message}` };
  }
  const input = SpecSchema.safeParse(raw);
  if (!input.success) return { ok: false, error: issueText("spec", input.error) };
  const padId = input.data.source?.padId;
  if (padId && input.data.state) return { ok: false, error: "Choose source or state" };
  if (padId && !data) return { ok: false, error: "Scratchpad data required", padId };
  const normalized: Spec = {
    root: input.data.root,
    ...(input.data.state ? { state: input.data.state } : {}),
    elements: Object.fromEntries(
      Object.entries(input.data.elements).map(([key, element]) => [
        key,
        {
          type: element.type,
          props: element.props,
          children: element.children,
          ...(element.on
            ? {
                on: Object.fromEntries(
                  Object.entries(element.on).map(([event, bindings]) => [
                    event,
                    Array.isArray(bindings) ? bindings.map(actionBinding) : actionBinding(bindings),
                  ]),
                ),
              }
            : {}),
        },
      ]),
    ),
  };
  const spec = normalized;
  const elements = Object.values(spec.elements);
  if (elements.length > CHAT_UI_MAX_ELEMENTS)
    return { ok: false, error: `Spec exceeds ${CHAT_UI_MAX_ELEMENTS} elements` };
  // Bound rendered nodes as well as definitions: a tiny cyclic/shared graph can
  // otherwise recurse forever or expand exponentially in React.
  let rendered = 0;
  const typeCounts = new Map<string, number>();
  function visit(key: string, ancestors: Set<string>): boolean {
    if (!Object.keys(spec.elements).includes(key) || ancestors.has(key)) return false;
    if (++rendered > CHAT_UI_MAX_ELEMENTS) return false;
    const type = spec.elements[key]?.type;
    if (type) typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
    const next = new Set(ancestors).add(key);
    return (spec.elements[key]?.children ?? []).every((child) => visit(child, next));
  }
  if (!visit(spec.root, new Set()))
    return {
      ok: false,
      error: "Invalid layout: missing element, cycle, or too many rendered nodes",
    };
  // Count rendered occurrences, not definitions: one shared Chart referenced many times
  // still mounts many charts.
  const charts = typeCounts.get("Chart") ?? 0;
  if (charts > CHAT_UI_MAX_CHARTS)
    return { ok: false, error: `Spec exceeds ${CHAT_UI_MAX_CHARTS} Chart components` };
  const frames = typeCounts.get("Html") ?? 0;
  if (frames > CHAT_UI_MAX_HTML)
    return { ok: false, error: `Spec exceeds ${CHAT_UI_MAX_HTML} Html components` };
  const issues = validateSpec(spec).issues.filter((issue) => issue.severity === "error");
  if (issues.length) return { ok: false, error: issues.map((issue) => issue.message).join("; ") };
  const checked = chatUiCatalog.validate(spec);
  if (!checked.success) return { ok: false, error: issueText("spec", checked.error) };
  // The catalog schema checks element shape; props and action params are checked here.
  const { components, actions } = chatUiCatalog.data;
  for (const [key, element] of Object.entries(spec.elements)) {
    if (!Object.keys(components).includes(element.type))
      return { ok: false, error: `Unknown component: ${element.type}` };
    if (padId && data) {
      // Only presentation props may read data. Never interpret it as markup, actions or entity IDs.
      if (
        ![
          "Metric",
          "Progress",
          "Chart",
          "Sparkline",
          "Table",
          "KeyValue",
          "Callout",
          "Stack",
          "Html",
        ].includes(element.type)
      )
        return { ok: false, error: "Scratchpad sources support presentation components only" };
      if (element.type !== "Html" && element.type !== "Stack") {
        for (const [name, value] of Object.entries(element.props)) {
          if (!isRecord(value) || !Object.prototype.propertyIsEnumerable.call(value, "$state"))
            continue;
          const path = value.$state;
          if (typeof path !== "string" || !path || Object.keys(value).length !== 1)
            return { ok: false, error: "Expected a $state path such as /progress" };
          let field: unknown = data;
          const parts = path.startsWith("/")
            ? path
                .slice(1)
                .split("/")
                .map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"))
            : [path];
          for (const part of parts) {
            if (
              !field ||
              typeof field !== "object" ||
              !Object.prototype.propertyIsEnumerable.call(field, part)
            )
              return { ok: false, error: `Missing data for ${key}.${name}` };
            field = (field as Record<string, unknown>)[part];
          }
          element.props[name] = field;
        }
      }
    }
    const props = components[element.type as keyof typeof components].props.safeParse(
      element.props,
    );
    if (!props.success) return { ok: false, error: issueText(`${key}.props`, props.error) };
    element.props = props.data;
    if (element.children?.length && element.type !== "Stack")
      return { ok: false, error: `${element.type} does not accept children` };
    if (
      Object.keys(element.on ?? {}).some((event) => element.type !== "Button" || event !== "press")
    )
      return { ok: false, error: "Actions require a Button press" };
    for (const bindings of Object.values(element.on ?? {}))
      for (const binding of [bindings].flat()) {
        const action = actions[binding.action as ChatUiActionName];
        if (!Object.keys(actions).includes(binding.action))
          return { ok: false, error: `Unknown action: ${binding.action}` };
        // Dynamic params ($state etc.) are resolved at press time and re-checked by the API.
        if (!hasDynamic(binding.params)) {
          const params = action.params.safeParse(binding.params ?? {});
          if (!params.success)
            return { ok: false, error: issueText(`${key}.on.${binding.action}`, params.error) };
        }
      }
  }
  return { ok: true, spec };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasDynamic(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasDynamic);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, item]) => key.startsWith("$") || hasDynamic(item));
}

function issueText(where: string, error: z.ZodError | undefined): string {
  return (error?.issues ?? [])
    .slice(0, 5)
    .map((issue) => `${[where, ...issue.path].join(".")}: ${issue.message}`)
    .join("; ");
}

type JsonNode = {
  type?: string | string[];
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonNode[];
  items?: JsonNode;
  properties?: Record<string, JsonNode>;
  required?: string[];
};

function describe(type: z.ZodType): string {
  return typeLabel(z.toJSONSchema(type, { unrepresentable: "any" }) as JsonNode);
}

function typeLabel(node: JsonNode): string {
  if (node.enum) return node.enum.map((item) => JSON.stringify(item)).join("|");
  if (node.const !== undefined) return JSON.stringify(node.const);
  if (node.anyOf) return node.anyOf.map(typeLabel).join("|");
  if (node.type === "array") return `${node.items ? typeLabel(node.items) : "any"}[]`;
  if (node.type === "object" && node.properties) {
    const required = new Set(node.required ?? []);
    const fields = Object.entries(node.properties).map(
      ([key, item]) => `${key}${required.has(key) ? "" : "?"}: ${typeLabel(item)}`,
    );
    return fields.length ? `{ ${fields.join(", ")} }` : "{}";
  }
  if (node.type === "object") return "object";
  return [node.type ?? "any"].flat().join("|");
}

const renderingGuidance = `Markdown prose, Mermaid for diagrams. Prefer native ORC components. Html only if needed: responsive, var(--orc-fg), var(--orc-bg).
Live visuals: reuse JSON doc tagged chat-data, pad_update patch on milestones. Html listens to orc-data (event.detail).`;

/**
 * Agent-facing component reference. "lean" rides in every webchat system prompt; "full" adds
 * composition examples for the render-ui MCP prompt.
 */
export function chatUiCatalogText(detail: "lean" | "full" = "full"): string {
  const { components, actions } = chatUiCatalog.data;
  const componentLines = Object.entries(components).map(([name, def]) =>
    detail === "lean"
      ? `- ${name} ${describe(def.props)}${"slots" in def ? " (children)" : ""}`
      : `- ${name} ${describe(def.props)}${"slots" in def ? " (children)" : ""} — ${def.description}`,
  );
  const actionLines = Object.entries(actions).map(([name, def]) =>
    detail === "lean"
      ? `- ${name} ${describe(def.params)}`
      : `- ${name} ${describe(def.params)} — ${def.description}`,
  );
  const example = `\`\`\`${CHAT_UI_FENCE}
{"root":"p","source":{"padId":"<id>"},"elements":{"p":{"type":"Progress","props":{"value":{"$state":"/progress"}}}}}
\`\`\``;
  if (detail === "lean")
    return `# ORC chat UI components (webchat only)

${renderingGuidance}
Resolve ids. Only Stack has children. Actions need Button press. Html sandboxed.
FlowPreview runId is for Assistant factory runs only. Use taskId for task flows.
${example}

Components:
${componentLines.join("\n")}

Actions:
${actionLines.join("\n")}
`;
  return `# ORC chat UI components

Only for source: webchat in <orc-context>.
${renderingGuidance}
Resolve ids first. Live data uses the signed-in user's access.

Live example (omit source for literal props):
${example}

Rules:
- root and every child key must exist; only Stack accepts children. Max ${CHAT_UI_MAX_ELEMENTS} rendered elements.
- Button actions: "on":{"press":{"action":"task.update","params":{"id":"<id>","status":"done"}}}.
- Actions run only on press, as the signed-in user; delete/run require confirmation.
- source is for presentation only. Bind whole props. Never put secrets in chat-data.
- Every table row needs one cell per column; every chart series needs one value per label.
- Keep replies small. Channels use Markdown.

## Components
${componentLines.join("\n")}

## Actions
${actionLines.join("\n")}

## Examples
A task with a one-press completion:
\`\`\`${CHAT_UI_FENCE}
{"root":"s","elements":{"s":{"type":"Stack","children":["t","b"]},"t":{"type":"Task","props":{"id":"<task-id>"}},"b":{"type":"Button","props":{"label":"Mark done","variant":"primary"},"on":{"press":{"action":"task.update","params":{"id":"<task-id>","status":"done"}}}}}}
\`\`\`
Tasks and sessions:
\`\`\`${CHAT_UI_FENCE}
{"root":"s","elements":{"s":{"type":"Stack","props":{"direction":"horizontal"},"children":["tasks","sessions"]},"tasks":{"type":"TaskList","props":{"projectId":"<project-id>","status":"doing","limit":5}},"sessions":{"type":"SessionList","props":{"projectId":"<project-id>","limit":5}}}}
\`\`\`
A saved HTML dashboard: create or update it with pad_create/pad_update, then render
{"type":"Scratchpad","props":{"id":"<pad-id>"}}.
`;
}
