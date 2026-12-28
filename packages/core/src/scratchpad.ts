import { z } from "zod";
import { ValidationError } from "./errors.js";

// A scratchpad is working material a human or agent keeps and revisits: a markdown doc, an
// Excalidraw diagram or a standalone HTML page. Content is the file itself, so agents round-trip
// it with ordinary file tools (`.md`, `.excalidraw`, `.html`).

export const SCRATCHPAD_KINDS = ["doc", "diagram", "html"] as const;
export const ScratchpadKindSchema = z.enum(SCRATCHPAD_KINDS);
export type ScratchpadKind = z.infer<typeof ScratchpadKindSchema>;

// Only explicitly shared JSON is eligible for display in generated chat visuals.
export const ChatDataSchema = z.record(z.string(), z.unknown()).refine((value) => {
  function valid(item: unknown, depth: number): boolean {
    if (depth > 24) return false;
    if (typeof item === "number") return Number.isFinite(item);
    if (!item || typeof item !== "object") return true;
    return Object.entries(item).every(
      ([key, child]) =>
        !["__proto__", "prototype", "constructor"].includes(key) && valid(child, depth + 1),
    );
  }
  return valid(value, 0);
}, "Invalid chat data keys, numbers or nesting");

export function readChatData(
  pad: Pick<Scratchpad, "kind" | "tags" | "content">,
): Record<string, unknown> {
  if (pad.kind !== "doc" || !pad.tags.includes("chat-data"))
    throw new ValidationError("Use a doc scratchpad tagged chat-data");
  try {
    const parsed: unknown = JSON.parse(pad.content);
    if (
      parsed &&
      typeof parsed === "object" &&
      Object.prototype.propertyIsEnumerable.call(parsed, "__proto__")
    )
      throw new Error();
    return ChatDataSchema.parse(parsed);
  } catch {
    throw new ValidationError("Chat data must be a valid JSON object with safe keys and nesting");
  }
}

export const HTML_PAD_GUIDANCE =
  "ORC injects the HTML kit and follows the app's light/dark theme. Prefer native tags without a stylesheet. " +
  "Use var(--orc-fg) (rgb(var(--foreground))), var(--orc-bg) and var(--orc-progress). " +
  "Avoid fixed page, card and text colors or prefers-color-scheme unless explicitly requested. " +
  "For templates, tables, tabs and charts use skill_read with name orc-platform and ref references/html-kit.md.";

export const HTML_PAD_STARTER =
  'New HTML example: <!doctype html><meta name="orc-kit" content="3"><orc-page><h1>Status</h1>' +
  '<orc-grid><orc-card><orc-stat label="Open" value="12"></orc-stat></orc-card></orc-grid></orc-page>';

export const SCRATCHPAD_TITLE_MAX = 200;
export const SCRATCHPAD_TAGS_MAX = 20;
/** `.excalidraw` files embed pasted images as data URLs, so the cap is generous. */
export const SCRATCHPAD_CONTENT_MAX_BYTES = 5 * 1024 * 1024;
export const SCRATCHPAD_CONTENT_URL_TTL_MS = 10 * 60_000;
export const MAX_SCRATCHPAD_TOKEN_CHARS = 1024;
export const SCRATCHPAD_CONTENT_PATH_PATTERN =
  /^\/api\/scratchpads\/content\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/;

export const SCRATCHPAD_FILES: Record<ScratchpadKind, { extension: string; mime: string }> = {
  doc: { extension: ".md", mime: "text/markdown; charset=utf-8" },
  diagram: { extension: ".excalidraw", mime: "application/json; charset=utf-8" },
  html: { extension: ".html", mime: "text/html; charset=utf-8" },
};

export function emptyScratchpadContent(kind: ScratchpadKind): string {
  if (kind !== "diagram") return "";
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "orc",
    elements: [],
    appState: {},
    files: {},
  });
}

const ExcalidrawSceneSchema = z.looseObject({
  type: z.literal("excalidraw"),
  elements: z.array(z.record(z.string(), z.unknown())),
  appState: z.record(z.string(), z.unknown()).optional(),
  files: z.record(z.string(), z.unknown()).optional(),
});

/** Rejects content a kind's editor could not open; size is checked for every kind. */
export function validateScratchpadContent(kind: ScratchpadKind, content: string): void {
  // The dashboard imports this module, so it sticks to web APIs.
  const bytes = new TextEncoder().encode(content).length;
  if (bytes > SCRATCHPAD_CONTENT_MAX_BYTES)
    throw new ValidationError(
      `Scratchpad content is ${bytes} bytes; the limit is ${SCRATCHPAD_CONTENT_MAX_BYTES}`,
    );
  if (kind !== "diagram") return;
  let scene: unknown;
  try {
    scene = JSON.parse(content);
  } catch {
    throw new ValidationError("Diagram content must be an .excalidraw JSON file");
  }
  if (!ExcalidrawSceneSchema.safeParse(scene).success)
    throw new ValidationError(
      'Diagram content must be an .excalidraw file: { "type": "excalidraw", "elements": [...] }',
    );
}

export function scratchpadFilename(title: string, kind: ScratchpadKind): string {
  const base =
    title
      .normalize("NFKD")
      .replace(/[^\w\s.-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .toLowerCase()
      .slice(0, 80) || "scratchpad";
  return `${base}${SCRATCHPAD_FILES[kind].extension}`;
}

const TitleSchema = z.string().trim().min(1).max(SCRATCHPAD_TITLE_MAX);
const TagsSchema = z.array(z.string().min(1).max(64)).max(SCRATCHPAD_TAGS_MAX);
const SessionIdSchema = z.string().min(1).max(200);

/** Furthest accepted absolute deadline (2100-01-01); keeps dates printable and sweeps bounded. */
export const MAX_EXPIRES_AT = 4_102_444_800;

/** `ttl` is a duration (`1h`, `7d`) and `expires_at` an absolute epoch-seconds deadline. */
const ExpiryFields = {
  ttl: z.string().trim().min(1).max(16).nullable().optional(),
  expires_at: z.number().int().positive().max(MAX_EXPIRES_AT).nullable().optional(),
  pinned: z.boolean().optional(),
  keep_alive: z.boolean().optional(),
};
function hasOneExpiry(value: {
  ttl?: string | null | undefined;
  expires_at?: number | null | undefined;
}): boolean {
  return !(typeof value.ttl === "string" && typeof value.expires_at === "number");
}
export const ScratchpadExpiryFilterSchema = z.enum(["expiring", "expired"]);
export type ScratchpadExpiryFilter = z.infer<typeof ScratchpadExpiryFilterSchema>;

export const ScratchpadSchema = z.object({
  id: z.string(),
  kind: ScratchpadKindSchema,
  title: z.string(),
  content: z.string(),
  project_id: z.string().nullable(),
  /** Native session id of the agent session the pad came from; the pad outlives it. */
  session_id: z.string().nullable(),
  tags: z.array(z.string()),
  author: z.string(),
  revision: z.number().int(),
  created_at: z.number().int(),
  updated_at: z.number().int(),
  /** When a recoverable delete archived the pad; null while active. */
  archived_at: z.number().int().nullable(),
  /** Epoch seconds after which the maintenance sweep purges the pad; null when active. */
  delete_after: z.number().int().nullable(),
  /** Epoch seconds when the pad expires; null means it never expires. */
  expires_at: z.number().int().nullable(),
  /** The original TTL window used to slide `expires_at` on edit; null without a TTL. */
  ttl_seconds: z.number().int().nullable(),
  /** A pinned pad is never archived by its expiry. */
  pinned: z.boolean(),
  /** Extend the expiry from now on every edit. */
  keep_alive: z.boolean(),
  /** Why an expiry did not archive the pad (for example, a task references it). */
  expiry_skipped_reason: z.string().nullable(),
});
export type Scratchpad = z.infer<typeof ScratchpadSchema>;

export const ScratchpadListItemSchema = ScratchpadSchema.omit({ content: true }).extend({
  size_bytes: z.number().int(),
});
export type ScratchpadListItem = z.infer<typeof ScratchpadListItemSchema>;

export const ScratchpadCreateSchema = z
  .object({
    kind: ScratchpadKindSchema,
    title: TitleSchema,
    content: z.string().optional(),
    project_id: z.string().min(1).nullable().optional(),
    session_id: SessionIdSchema.nullable().optional(),
    tags: TagsSchema.optional(),
    author: z.string().min(1).max(200).optional(),
    ...ExpiryFields,
  })
  .strict()
  .refine(hasOneExpiry, { message: "Supply either ttl or expires_at, not both", path: ["ttl"] });
export type ScratchpadCreate = z.infer<typeof ScratchpadCreateSchema>;

export const ScratchpadUpdateSchema = z
  .object({
    title: TitleSchema.optional(),
    content: z.string().optional(),
    project_id: z.string().min(1).nullable().optional(),
    session_id: SessionIdSchema.nullable().optional(),
    tags: TagsSchema.optional(),
    author: z.string().min(1).max(200).optional(),
    /** Optimistic concurrency: the write fails with 409 unless the pad is still at this revision. */
    if_revision: z.number().int().min(1).optional(),
    ...ExpiryFields,
  })
  .strict()
  .refine(hasOneExpiry, { message: "Supply either ttl or expires_at, not both", path: ["ttl"] });
export type ScratchpadUpdate = z.infer<typeof ScratchpadUpdateSchema>;

export type ScratchpadListQuery = {
  kind?: ScratchpadKind | undefined;
  /** A project id, or null for pads without a project; omitted lists every pad. */
  project_id?: string | null | undefined;
  /** Include shared pads alongside a named project; other filters still apply. */
  include_global?: boolean | undefined;
  session_id?: string | undefined;
  tag?: string | undefined;
  /** Case-insensitive match on title and content. */
  q?: string | undefined;
  /** `expiring` = due within two days and not archived; `expired` = archived pads. */
  expiry?: ScratchpadExpiryFilter | undefined;
  pinned?: boolean | undefined;
};

export const ScratchpadContentUrlSchema = z.object({
  /** GET returns the raw file. */
  download_url: z.string().url().optional(),
  /** PUT the raw file as the request body; rejected once the pad moves past `revision`. */
  upload_url: z.string().url().optional(),
  filename: z.string(),
  revision: z.number().int(),
  expires_at: z.string().datetime(),
});
export type ScratchpadContentUrl = z.infer<typeof ScratchpadContentUrlSchema>;
