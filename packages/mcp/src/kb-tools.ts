import { ASSISTANT_ID } from "@orcai/core/chat";
import { ForbiddenError, ValidationError } from "@orcai/core/errors";
import {
  KB_COMMENT_STATUSES,
  KB_SCOPES,
  KB_SEARCH_MODES,
  type KbCallContext,
  type KbComment,
  KbCommentCloseSchema,
  KbCommentCreateSchema,
  type KbCommentStatus,
  KbCreateSchema,
  type KbDigest,
  type KbDigestSchedule,
  type KbDigestSet,
  KbDigestSetSchema,
  KbDocumentCreateSchema,
  type KbDocumentEdit,
  KbDocumentEditSchema,
  KbDocumentUpdateSchema,
  KbUpdateSchema,
} from "@orcai/core/kb";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { kbOwner } from "@orcai/db/kb";
import { KbDigestStore } from "@orcai/db/kb-digest";
import { AgentProjectAccess } from "@orcai/db/session-messages";
import { getKnowledgeService, parseCitation } from "@orcai/knowledge";
import { z } from "zod";
import { orcApi } from "./api-client.js";
import { callerEnv } from "./caller.js";
import { waitForInlineResponse } from "./elicit.js";
import { checkVariant } from "./tool-variant.js";

const projectParam = z
  .string()
  .optional()
  .describe(
    "Project name. Defaults to the MCP connection's selected projects, otherwise activeProject; global KBs are included.",
  );
const sessionParam = z
  .string()
  .optional()
  .describe("Your session ID, for read accounting (defaults to ORC_SESSION_ID)");
const filterParams = {
  project: projectParam,
  scope: z
    .enum(KB_SCOPES)
    .optional()
    .describe("default = project + global; project/global only; all = every project (read-only)"),
  kb_ids: z.array(z.string()).max(50).optional().describe("Restrict to these knowledge bases"),
  labels: z.array(z.string()).max(20).optional(),
  mode: z.enum(KB_SEARCH_MODES).optional().describe("auto uses vectors when embeddings are ready"),
  session_id: sessionParam,
};

const moveSchema = z
  .object({
    source_kb_id: z.string().trim().min(1),
    destination_kb_id: z.string().trim().min(1),
    document_ids: z
      .array(z.string().trim().min(1))
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate document"),
  })
  .strict();

const noteParam = z.string().trim().min(1).max(1000);
const documentFields = {
  title: KbDocumentCreateSchema.shape.title.optional(),
  path: KbDocumentCreateSchema.shape.path,
  description: KbDocumentCreateSchema.shape.description,
  labels: KbDocumentUpdateSchema.shape.labels,
};
const markdownSchema = z.object({
  ...documentFields,
  path: KbDocumentCreateSchema.shape.path
    .unwrap()
    .regex(/\.[mM](?:[dD]|[aA][rR][kK][dD][oO][wW][nN])$/, "Use a .md or .markdown path")
    .optional(),
  content: KbDocumentCreateSchema.shape.content,
  note: noteParam,
});
const urlParam = z.string().trim().min(1).max(2000);
const urlSchema = z
  .object({
    project: projectParam,
    kb_id: z.string(),
    url: urlParam,
    ...documentFields,
    note: noteParam.optional(),
    session_id: sessionParam,
  })
  .strict();
const digestCompleteSchema = z
  .object({
    action: z.literal("complete"),
    project: projectParam,
    token: z.string().uuid(),
    outcome: z.enum(["applied", "no_change"]),
    note: z.string().trim().min(1).max(2000),
  })
  .strict();

export const kbToolDefinitions = [
  {
    name: "kb_list",
    description:
      "List knowledge bases visible from the project (its KBs + global) or, with kb_id, one KB's documents. " +
      "KBs: document counts, whether you may edit them, and IDs. Documents: title, path, labels, revision, state, reads.",
    inputSchema: z
      .object({
        project: projectParam,
        scope: z.enum(KB_SCOPES).optional(),
        kb_id: z.string().optional().describe("List the documents in this knowledge base"),
        folder: z.string().optional().describe("With kb_id"),
        label: z.string().optional().describe("With kb_id"),
      })
      .refine((v) => v.kb_id !== undefined || (v.folder ?? v.label) === undefined, {
        message: "folder and label need kb_id",
      })
      .refine((v) => v.kb_id === undefined || v.scope === undefined, {
        message: "Pass scope to list knowledge bases, or kb_id to list one's documents",
      }),
  },
  {
    name: "kb_search",
    description:
      "Search KB documents (exact title/path, full-text and vectors, fused) or pack cited evidence for a question with token_budget. Returns documents with short passages and " +
      "citation handles kb:<doc>@<rev>#<n>. Read more with kb_read. With " +
      "token_budget: returns a pack of full cited passages instead (agent-written summaries are flagged as derived, " +
      "not independent corroboration). Cite the handles in your answer.",
    inputSchema: z
      .object({
        query: z.string().min(1).max(2000),
        ...filterParams,
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Documents to return (default 8)"),
        token_budget: z
          .number()
          .int()
          .min(500)
          .max(16000)
          .optional()
          .describe("Return an evidence pack of about this size; 6000 suits most questions"),
      })
      .refine((v) => v.limit === undefined || v.token_budget === undefined, {
        message: "Pass limit for search results or token_budget for an evidence pack, not both",
      }),
  },
  {
    name: "kb_read",
    description:
      "Read a KB document by ID (whole, one heading's section, or a numbered line range), or one passage by " +
      "citation handle. Whole documents can be long: prefer heading, lines or citation when you know what you " +
      "need. Read numbered lines before a line edit (kb_document action edit).",
    inputSchema: z.object({
      project: projectParam,
      id: z.string().optional().describe("Document ID"),
      citation: z.string().optional().describe("Citation handle kb:<doc>@<rev>#<n>"),
      heading: z.string().max(300).optional().describe("Return only this section"),
      start_line: z.number().int().min(1).optional().describe("Numbered lines from here"),
      end_line: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Numbered lines up to here (inclusive)"),
      session_id: sessionParam,
    }),
  },
  {
    name: "kb_write",
    description:
      "Write Markdown or add a web page by url to a KB you may edit (kb_list shows which). Markdown: a new document (kb_id + title) or a full " +
      "replacement of one (document_id + expected_revision from your last read). For a few changes in a long " +
      "document use kb_document action edit instead. Give a note saying why, and derived_from with the " +
      "document IDs a summary was built from so it is flagged when they change. Web page: a cited " +
      "source; pass kb_id + url without content: it is fetched, parsed and stored with its URL, fetch date and " +
      "content hash, and a URL the KB already has is refetched, not duplicated. Private or failed fetches leave a KB comment.",
    inputSchema: z
      .object({
        project: projectParam,
        kb_id: z.string().optional().describe("Knowledge base for a new document or page"),
        document_id: z.string().optional().describe("Document to replace"),
        expected_revision: z.number().int().min(1).optional(),
        url: urlParam.optional().describe("Absolute http:// or https:// URL of a page to add"),
        ...documentFields,
        path: documentFields.path.describe(
          "Relative path; Markdown needs .md or .markdown. Omit to generate from title.",
        ),
        content: KbDocumentCreateSchema.shape.content.optional().describe("Required without url"),
        note: noteParam.optional().describe("Why; required without url"),
        derived_from: KbDocumentUpdateSchema.shape.derived_from,
        session_id: sessionParam,
      })
      .superRefine((input, ctx) =>
        input.url === undefined
          ? checkVariant(markdownSchema, input, ctx, "Write Markdown")
          : checkVariant(urlSchema, input, ctx, "Add a URL"),
      ),
  },
  {
    name: "kb_manage",
    description:
      "Create, update or delete a knowledge base, or read its maintenance queue. enable_learnings opts a project into a Learnings KB and enabled daily digest. create: name (+ description) in the project, or global:true. " +
      "update/delete need a KB that allows mcp (kb_list shows editable). delete removes every document and the " +
      "digest; pass confirm = the KB's exact name. maintenance: upkeep queue of any KB (stale derived documents, " +
      "failed files, links to missing documents).",
    inputSchema: z
      .object({
        action: z.enum(["create", "update", "delete", "enable_learnings", "maintenance"]),
        kb_id: z.string().optional().describe("For update, delete and maintenance"),
        name: KbCreateSchema.shape.name.optional(),
        description: KbUpdateSchema.shape.description,
        global: z
          .boolean()
          .optional()
          .describe("create: a KB for every project instead of this one"),
        confirm: z.string().optional().describe("delete: the KB's exact name"),
        project: projectParam,
      })
      .refine((v) => v.action !== "maintenance" || v.kb_id !== undefined, {
        message: "maintenance needs kb_id",
      }),
  },
  {
    name: "kb_document",
    projectDefault: (input: Record<string, unknown>) => input.action !== "move",
    description:
      "Change one KB document, read its history, or move documents between KBs. edit: partial edits of a long document, each {old, new[, replace_all]} for exact " +
      "text or {start_line, end_line, new} for whole lines (end_line = start_line - 1 inserts); all edits refer to " +
      "expected_revision as read (kb_read with start_line/end_line shows numbered lines), so later edits never " +
      "shift. update: title, path (move), description or labels. history: revisions. restore: bring back a past " +
      "revision. refetch: refresh a URL source. delete: move to Trash. undelete: restore from Trash with all revisions. Pass document_id (or its legacy alias id). " +
      "move (Assistant chat only): request a move of documents between two project KBs; shows a human approval preview " +
      "and waits. Only approval commits the batch, with revision history. Use kb_list for exact IDs; never copy as a fallback.",
    inputSchema: z
      .object({
        project: projectParam,
        action: z.enum([
          "edit",
          "update",
          "history",
          "restore",
          "refetch",
          "delete",
          "undelete",
          "move",
        ]),
        document_id: z
          .string()
          .min(1)
          .optional()
          .describe("Document ID; required unless id is supplied"),
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Legacy alias for document_id; must match if both are supplied"),
        expected_revision: z.number().int().min(1).optional().describe("edit, update, restore"),
        edits: KbDocumentEditSchema.shape.edits.optional(),
        title: KbDocumentUpdateSchema.shape.title,
        path: KbDocumentUpdateSchema.shape.path,
        description: KbDocumentUpdateSchema.shape.description,
        labels: KbDocumentUpdateSchema.shape.labels,
        revision: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("restore: the revision to bring back"),
        note: z.string().trim().min(1).max(1000).optional().describe("Why; required for edit"),
        source_kb_id: moveSchema.shape.source_kb_id.optional().describe("move"),
        destination_kb_id: moveSchema.shape.destination_kb_id.optional().describe("move"),
        document_ids: moveSchema.shape.document_ids.optional().describe("move: 1-50 documents"),
        session_id: sessionParam,
      })
      .superRefine(({ action, ...input }, ctx) => {
        if (action === "move") checkVariant(moveSchema, input, ctx, "Move documents");
        else if (input.source_kb_id ?? input.destination_kb_id ?? input.document_ids)
          ctx.addIssue({
            code: "custom",
            message: "source_kb_id, destination_kb_id and document_ids need action move",
          });
      }),
  },
  {
    name: "kb_comment",
    description:
      "Comments on a KB or one of its documents: requests, corrections, sources to digest. Anyone may add one; " +
      "the digest handles open comments first. resolve/dismiss close a comment with one reply saying what was " +
      "done or why not (needs a KB that allows mcp).",
    inputSchema: z.object({
      project: projectParam,
      action: z.enum(["add", "list", "resolve", "dismiss", "reopen"]),
      kb_id: z.string().optional().describe("add, list"),
      document_id: z
        .string()
        .optional()
        .describe("add: comment on this document; list: only its comments"),
      body: KbCommentCreateSchema.shape.body.optional(),
      comment_id: z.string().optional().describe("resolve, dismiss, reopen"),
      reply: KbCommentCloseSchema.shape.reply.optional(),
      status: z.enum(KB_COMMENT_STATUSES).optional().describe("list filter"),
      limit: z.number().int().min(1).max(200).optional(),
      session_id: sessionParam,
    }),
  },
  {
    name: "kb_digest",
    description:
      "Manage, run or complete a KB digest: an agent keeps the KB current by running its instructions on a schedule (an ORC job). get: settings and " +
      "last run. template: starter instructions. set: create or change instructions, backend " +
      "(any backend; one that cannot enforce a tool whitelist runs the digest without it), " +
      "schedule {type:cron, cron} or {type:manual}, enabled, min_items or max_age_minutes. Pending comments bypass batching. run: start now. runs: history. delete: remove the " +
      "digest and its job (confirm = the KB's exact name). complete: for the digest agent only, finish its run with " +
      "the supplied token, an outcome and a note, after processing the assigned inputs.",
    inputSchema: z
      .object({
        project: projectParam,
        action: z.enum(["get", "template", "set", "run", "runs", "delete", "complete"]),
        kb_id: z.string().optional().describe("Every action but template and complete"),
        instructions: KbDigestSetSchema.shape.instructions,
        backend: KbDigestSetSchema.shape.backend,
        schedule: KbDigestSetSchema.shape.schedule,
        min_items: KbDigestSetSchema.shape.min_items,
        max_age_minutes: KbDigestSetSchema.shape.max_age_minutes,
        enabled: KbDigestSetSchema.shape.enabled,
        timeout_secs: KbDigestSetSchema.shape.timeout_secs,
        confirm: z.string().optional().describe("delete: the KB's exact name"),
        limit: z.number().int().min(1).max(100).optional(),
        token: digestCompleteSchema.shape.token.optional().describe("complete"),
        outcome: digestCompleteSchema.shape.outcome.optional().describe("complete"),
        note: digestCompleteSchema.shape.note.optional().describe("complete"),
      })
      .superRefine((input, ctx) => {
        if (input.action === "complete")
          checkVariant(digestCompleteSchema, input, ctx, "Complete a digest");
      }),
  },
] as const;

export type KbToolName = (typeof kbToolDefinitions)[number]["name"];

export const isKbTool = (name: string): name is KbToolName =>
  kbToolDefinitions.some((t) => t.name === name);

function context(projectId: string | null, sessionId?: string): KbCallContext {
  const { ORC_SESSION_ID, ORC_AGENT: backend, CLAUDE_MODEL } = callerEnv();
  const session = sessionId ?? ORC_SESSION_ID;
  const name = [backend, CLAUDE_MODEL].filter(Boolean).join("/");
  return {
    source: "mcp",
    actor: {
      ...(name ? { name } : {}),
      ...(backend ? { backend } : {}),
      ...(session ? { session_id: session } : {}),
    },
    project_id: projectId,
  };
}

function scopeOf(kb: { project_id: string | null }) {
  if (!kb.project_id) return "global";
  const project = getSqlite()
    .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
    .get(kb.project_id);
  return `project: ${project?.name ?? kb.project_id}`;
}

type Args = Record<string, unknown>;

function filters(a: Args) {
  return {
    ...(a.scope ? { scope: a.scope as (typeof KB_SCOPES)[number] } : {}),
    ...(a.kb_ids ? { kb_ids: a.kb_ids as string[] } : {}),
    ...(a.labels ? { labels: a.labels as string[] } : {}),
    ...(a.mode ? { mode: a.mode as (typeof KB_SEARCH_MODES)[number] } : {}),
  };
}

/** Compact KB search lines for the general `search` tool. */
export async function kbSearchLines(
  query: string,
  projectId: string | null,
  limit: number,
  projectIds?: readonly string[],
) {
  const svc = await getKnowledgeService();
  const result = await svc.search(
    { ...context(projectId), ...(projectIds ? { project_ids: projectIds } : {}) },
    { query, limit },
  );
  return result.hits.map(
    (h) =>
      `  [kb] ${h.document_id} [${h.kb_name}] ${h.title}: ${h.passages[0]?.snippet.replace(/\s+/g, " ").slice(0, 160) ?? ""}`,
  );
}

// Resolve ownership from the stored object. The optional session_id in a KB
// request is usage attribution, never the authority for a private agent home.
function checkKnowledgeTargets(
  args: Args,
  access: AgentProjectAccess | undefined,
  selectedProject: string | null,
) {
  const db = getSqlite();
  const check = (kind: string, id: unknown, match = true) => {
    if (typeof id !== "string") return;
    const owner = kbOwner(db, kind, id);
    access?.require(owner);
    if (match && owner && selectedProject && selectedProject !== owner)
      throw new ForbiddenError("Target does not belong to the selected project");
  };
  check("bases", args.kb_id);
  for (const id of (args.kb_ids as string[] | undefined) ?? [])
    check("bases", id, args.scope !== "all");
  const citation = typeof args.citation === "string" ? parseCitation(args.citation) : null;
  for (const id of [args.id, args.document_id, citation?.document_id]) check("documents", id);
  for (const id of (args.derived_from as string[] | undefined) ?? []) check("documents", id, false);
  check("comments", args.comment_id);
}

export function completeKbDigest(args: Args): string {
  const { token, outcome, note } = digestCompleteSchema.parse(args);
  const actor =
    [callerEnv().ORC_AGENT, callerEnv().CLAUDE_MODEL].filter(Boolean).join("/") || "agent";
  new KbDigestStore(getSqlite()).complete(token, outcome, note, actor);
  return "Digest completed";
}

export async function executeKbTool(
  name: KbToolName,
  args: Args,
  projectId: string | null,
  projectIds?: readonly string[],
  access?: AgentProjectAccess,
  caller?: string,
  signal?: AbortSignal,
): Promise<string> {
  const svc = await getKnowledgeService();
  if (name === "kb_document" && args.action === "move") {
    const { action: _, ...move } = args;
    const input = moveSchema.parse(move);
    const db = getSqlite();
    const chats = new ChatStore(db);
    const thread = caller ? chats.get(caller) : null;
    const turn = thread?.turn;
    if (!thread || thread.assistant?.id !== ASSISTANT_ID || turn?.status !== "running")
      throw new ForbiddenError("Request a move from an active Assistant chat");
    const authorize = () => {
      const current = new AgentProjectAccess(db, thread.id);
      for (const id of [input.source_kb_id, input.destination_kb_id]) {
        const owner = kbOwner(db, "bases", id);
        if (!owner || !current.allows(owner))
          throw new ForbiddenError("Both project KBs must be accessible");
      }
    };
    authorize();
    const ctx = context(null, thread.id);
    const preview = svc.previewMove(
      ctx,
      input.source_kb_id,
      input.destination_kb_id,
      input.document_ids,
    );
    const { source, destination, documents } = preview;
    const label = (kb: typeof source) =>
      `${JSON.stringify(kb.project)} / ${JSON.stringify(kb.name)} (${kb.id})`;
    const count = `${documents.length} document${documents.length === 1 ? "" : "s"}`;
    const prompt = [
      `Move ${count} with all revisions and originals?\nFrom ${label(source)}\nTo ${label(destination)}\nThe selection will leave the source KB.`,
      ...documents.map(
        (d) => `• ${JSON.stringify(d.title)} · ${JSON.stringify(d.path)} (${d.id}, r${d.revision})`,
      ),
    ].join("\n");
    if (prompt.length > 16000)
      throw new ValidationError("Preview too long. Select fewer documents.");
    signal?.throwIfAborted();
    const store = new HumanRequestStore(db);
    const request = store.create({
      origin: {
        session_id: thread.id,
        chat_thread_id: thread.id,
        backend: thread.backend,
        request_id: crypto.randomUUID(),
      },
      project_id: source.project_id,
      kind: "approval",
      title: "Move knowledge documents?",
      prompt,
      action: { tool: name, input: { action: "move", ...input }, cwd: thread.cwd, host: "local" },
      deliver_to_session: false,
      expires_in_seconds: 120,
      notify: [],
      choices: [],
      multi_select: false,
    });
    const answer = await waitForInlineResponse(store, request.id, 120000, signal);
    const current = chats.get(thread.id);
    if (
      answer?.kind !== "approval" ||
      !answer.approved ||
      signal?.aborted ||
      current?.assistant?.id !== ASSISTANT_ID ||
      current.turn?.runId !== turn.runId ||
      current.turn.status !== "running" ||
      current.config.permissionMode !== thread.config.permissionMode
    )
      throw new ForbiddenError("Move denied, expired or no longer current");
    authorize();
    svc.moveDocuments(ctx, preview);
    return `The user approved the preview in chat. Moved ${count} into ${label(destination)}.`;
  }
  // Multi-project list defaults do not restrict direct IDs. An explicit target must match.
  checkKnowledgeTargets(args, access, args.project ? projectId : null);
  if (access?.excludedProjectIds.length) {
    // Narrow candidate KBs before ranking, evidence construction and usage recording.
    if (
      args.scope === "all" &&
      name === "kb_search" &&
      !(args.kb_ids as string[] | undefined)?.length
    ) {
      const ids = svc
        .listKbs(context(projectId), "all")
        .filter((kb) => access.allows(kb.project_id))
        .map((kb) => kb.id);
      if (!ids.length) return "No knowledge bases in scope.";
      args = { ...args, kb_ids: ids };
    }
  }
  // Connection defaults may be widened only within the permitted projects.
  const defaults = projectIds && args.scope !== "all" && args.scope !== "global";
  const ctx = {
    ...context(projectId, args.session_id as string | undefined),
    ...(defaults ? { project_ids: projectIds } : {}),
  };
  switch (name) {
    case "kb_list": {
      if (args.kb_id !== undefined) {
        const list = svc.listDocuments(
          args.kb_id as string,
          {
            ...(args.folder ? { folder: args.folder as string } : {}),
            ...(args.label ? { label: args.label as string } : {}),
          },
          ctx,
        );
        if (!list.documents.length) return "No documents.";
        return list.documents
          .map(
            (d) =>
              `${d.id}  ${d.path}  "${d.title}" rev:${d.revision} ${d.index_state}${d.stale ? " STALE" : ""}` +
              (d.labels.length ? ` [${d.labels.join(", ")}]` : "") +
              ` reads:${d.reads}`,
          )
          .join("\n");
      }
      const kbs = svc
        .listKbs(ctx, (args.scope as (typeof KB_SCOPES)[number]) ?? "default")
        .filter((kb) => !access || access.allows(kb.project_id));
      if (!kbs.length) return "No knowledge bases. Create one with kb_manage action create.";
      return kbs
        .map(
          (kb) =>
            `${kb.id}  ${kb.name} [${scopeOf(kb)}] ${kb.document_count} docs` +
            (kb.editable_by.includes("mcp") ? " editable" : " read-only") +
            (kb.description ? ` - ${kb.description}` : ""),
        )
        .join("\n");
    }
    case "kb_search": {
      if (args.token_budget !== undefined) {
        const pack = await svc.evidence(ctx, {
          query: args.query as string,
          token_budget: args.token_budget as number,
          ...filters(args),
        });
        if (!pack.items.length) return pack.note ?? "No evidence found in the knowledge bases.";
        const out = [
          `Evidence for "${pack.query}" (${pack.mode}, ~${pack.token_estimate} tokens)${pack.degraded ? ` - ${pack.degraded}` : ""}`,
        ];
        for (const i of pack.items) {
          const where = [i.heading_path.join(" > "), i.locator?.page ? `p.${i.locator.page}` : ""]
            .filter(Boolean)
            .join(" ");
          out.push(
            "",
            `[${i.citation}] ${i.title} rev ${i.revision}${where ? ` - ${where}` : ""}${i.derived ? " (agent-derived summary)" : ""}`,
            i.text,
          );
        }
        if (pack.omitted.length)
          out.push(
            "",
            `Also matched (not included): ${pack.omitted.map((o) => `${o.title} ${o.document_id}`).join("; ")}`,
          );
        if (pack.note) out.push("", pack.note);
        return out.join("\n");
      }
      const r = await svc.search(ctx, {
        query: args.query as string,
        limit: (args.limit as number) ?? 8,
        ...filters(args),
      });
      if (!r.hits.length) return `No KB documents matched (${r.mode}).`;
      const lines = [
        `${r.hits.length} documents (${r.mode})${r.degraded ? ` - ${r.degraded}` : ""}:`,
      ];
      for (const h of r.hits) {
        lines.push(
          `- ${h.title} (${h.path}) id:${h.document_id} rev:${h.revision} kb:${h.kb_name} via ${h.matched_by.join("+")}`,
        );
        for (const p of h.passages.slice(0, 2)) {
          const where = [p.heading_path.join(" > "), p.locator?.page ? `p.${p.locator.page}` : ""]
            .filter(Boolean)
            .join(" ");
          lines.push(
            `    ${p.citation}${where ? ` (${where})` : ""}: ${p.snippet.replace(/\s+/g, " ")}`,
          );
        }
      }
      return lines.join("\n");
    }
    case "kb_read": {
      if (args.citation) {
        const cite = parseCitation(args.citation as string);
        if (!cite) return "Citation must look like kb:<document>@<revision>#<n>";
        const d = svc.readCitation(ctx, cite.document_id, cite.revision, cite.ordinal);
        return `${args.citation} - ${d.title} rev ${d.revision}\n\n${d.content}`;
      }
      if (!args.id) return "Pass id or citation.";
      if (args.start_line || args.end_line) {
        const r = svc.readLines(
          ctx,
          args.id as string,
          (args.start_line as number | undefined) ?? 1,
          args.end_line as number | undefined,
        );
        const range =
          r.end_line < r.start_line
            ? `no lines (the document has ${r.total_lines})`
            : `lines ${r.start_line}-${r.end_line} of ${r.total_lines}`;
        return `${r.title} (${r.path}) id:${r.id} rev:${r.revision} - ${range}\n\n${r.text}`;
      }
      const d = svc.getDocument(ctx, args.id as string, {
        ...(args.heading ? { heading: args.heading as string } : {}),
      });
      const head = [
        `${d.title} (${d.path}) id:${d.id} rev:${d.revision} kb:${d.kb_id}`,
        d.labels.length ? `labels: ${d.labels.join(", ")}` : "",
        d.source_url
          ? `source: ${d.source_url} (fetched ${new Date(d.fetched_at ?? 0).toISOString()})`
          : "",
        d.stale ? "STALE: a source this was derived from has changed" : "",
        d.warnings.length ? `warnings: ${d.warnings.join("; ")}` : "",
        !args.heading && d.outline.length > 3
          ? `outline: ${d.outline.map((o) => `${"#".repeat(o.level)} ${o.text}`).join(" | ")}`
          : "",
        d.backlinks.length ? `linked from: ${d.backlinks.map((b) => b.title).join(", ")}` : "",
      ].filter(Boolean);
      return `${head.join("\n")}\n\n${d.content}`;
    }
    case "kb_write": {
      if (args.url !== undefined) {
        const d = await svc.addUrl(ctx, need(args, "kb_id", "Adding a URL"), {
          url: need(args, "url", "Adding a URL"),
          ...(args.title ? { title: args.title as string } : {}),
          ...(args.path ? { path: args.path as string } : {}),
          ...(args.description !== undefined ? { description: args.description as string } : {}),
          ...(args.labels ? { labels: args.labels as string[] } : {}),
          ...(args.note ? { note: args.note as string } : {}),
        });
        return `Stored ${d.id} "${d.title}" at ${d.path} (revision ${d.revision}) from ${d.source_url}.`;
      }
      const optional = {
        ...(args.path ? { path: args.path as string } : {}),
        ...(args.labels ? { labels: args.labels as string[] } : {}),
        ...(args.description !== undefined ? { description: args.description as string } : {}),
        ...(args.derived_from ? { derived_from: args.derived_from as string[] } : {}),
      };
      const fields = { content: args.content as string, note: args.note as string, ...optional };
      if (args.document_id) {
        if (!args.expected_revision)
          throw new ValidationError("expected_revision is required to replace a document");
        const d = svc.updateDocument(ctx, args.document_id as string, {
          expected_revision: args.expected_revision as number,
          ...(args.title ? { title: args.title as string } : {}),
          ...fields,
        });
        return `Updated ${d.id} "${d.title}" to revision ${d.revision}.`;
      }
      if (!args.kb_id || !args.title)
        throw new ValidationError("A new document needs kb_id and title");
      const d = svc.createDocument(ctx, args.kb_id as string, {
        title: args.title as string,
        ...fields,
      });
      return `Created ${d.id} "${d.title}" at ${d.path} (revision 1).`;
    }
    case "kb_manage": {
      if (args.action === "maintenance") {
        const q = svc.maintenanceQueue(args.kb_id as string);
        const lines: string[] = [];
        if (q.stale.length)
          lines.push(
            "Stale (refresh from sources):",
            ...q.stale.map(
              (d) => `  ${d.id} ${d.title} rev:${d.revision} from:${d.derived_from.join(",")}`,
            ),
          );
        if (q.failed.length)
          lines.push(
            "Failed:",
            ...q.failed.map((d) => `  ${d.id} ${d.title}: ${d.warnings.join("; ")}`),
          );
        if (q.unresolved_links.length)
          lines.push(
            "Links to missing documents:",
            ...q.unresolved_links.map((l) => `  [[${l.target}]] in ${l.title} (${l.document_id})`),
          );
        return lines.length ? lines.join("\n") : "Nothing to maintain.";
      }
      if (args.action === "enable_learnings") {
        if (!projectId || args.global) throw new ValidationError("Select a project for Learnings");
        if (svc.jobHooks) {
          const kb = svc.enableLearnings(ctx, projectId);
          return `Enabled knowledge base ${kb.id} "${kb.name}" and its digest.`;
        }
        const project = await orcApi<{ name: string }>("PATCH", `/projects/${enc(projectId)}`, {
          body: { learnings_enabled: true },
          headers: apiHeaders(ctx),
        });
        return `Enabled Learnings and its digest for ${project.name}.`;
      }
      const action = args.action as "create" | "update" | "delete";
      if (action === "create") {
        if (!args.name) throw new ValidationError("create needs name");
        if (!args.global && !projectId)
          throw new ValidationError(
            "Pass project, or global:true for a KB shared by every project",
          );
        const kb = svc.createKb(ctx, {
          name: args.name as string,
          project_id: args.global ? null : projectId,
          ...(args.description !== undefined ? { description: args.description as string } : {}),
        });
        return `Created knowledge base ${kb.id} "${kb.name}" [${scopeOf(kb)}].`;
      }
      const kbId = need(args, "kb_id", action);
      if (action === "update") {
        const kb = svc.updateKb(ctx, kbId, {
          ...(args.name ? { name: args.name as string } : {}),
          ...(args.description !== undefined ? { description: args.description as string } : {}),
        });
        return `Updated knowledge base ${kb.id} "${kb.name}".`;
      }
      const kb = svc.getKb(kbId);
      svc.deleteKb(ctx, kbId, confirmOf(args));
      return `Deleted knowledge base ${kbId} "${kb.name}".`;
    }
    case "kb_document": {
      if (args.document_id !== undefined && args.id !== undefined && args.document_id !== args.id)
        throw new ValidationError("document_id and id must match when both are supplied");
      const id = need({ document_id: args.document_id ?? args.id }, "document_id", "kb_document");
      switch (
        args.action as "edit" | "update" | "history" | "restore" | "refetch" | "delete" | "undelete"
      ) {
        case "edit": {
          const { document: d, changed } = svc.editDocument(ctx, id, {
            expected_revision: needRevision(args),
            edits: (args.edits as KbDocumentEdit["edits"] | undefined) ?? [],
            note: (args.note as string | undefined) ?? "",
          });
          const ranges = changed.map((r, i) =>
            r.end_line < r.start_line
              ? `${i + 1}: removed at line ${r.start_line}`
              : `${i + 1}: lines ${r.start_line}-${r.end_line}`,
          );
          return `Edited ${d.id} "${d.title}" to revision ${d.revision}. New text per edit: ${ranges.join("; ")}.`;
        }
        case "update": {
          const d = svc.updateDocument(ctx, id, {
            expected_revision: needRevision(args),
            ...(args.title ? { title: args.title as string } : {}),
            ...(args.path ? { path: args.path as string } : {}),
            ...(args.description !== undefined ? { description: args.description as string } : {}),
            ...(args.labels ? { labels: args.labels as string[] } : {}),
            ...(args.note ? { note: args.note as string } : {}),
          });
          return `Updated ${d.id} "${d.title}" at ${d.path} (revision ${d.revision}).`;
        }
        case "undelete": {
          const d = svc.undeleteDocument(ctx, id);
          return `Restored ${id} from Trash at revision ${d.revision}.`;
        }
        case "history": {
          const revs = svc.revisions(id, ctx);
          return revs
            .map(
              (r) =>
                `rev ${r.revision}  ${new Date(r.created_at).toISOString()}  ${r.actor} (${r.source})` +
                `  "${r.title}"${r.note ? ` - ${r.note}` : ""}`,
            )
            .join("\n");
        }
        case "restore": {
          if (!args.revision) throw new ValidationError("restore needs revision");
          const d = svc.restoreRevision(
            ctx,
            id,
            args.revision as number,
            needRevision(args),
            args.note as string | undefined,
          );
          return `Restored ${d.id} to the content of revision ${args.revision} as revision ${d.revision}.`;
        }
        case "refetch": {
          const d = await svc.refetchUrl(ctx, id);
          return `Refetched ${d.id} "${d.title}" (revision ${d.revision}) from ${d.source_url}.`;
        }
        case "delete": {
          const d = svc.getDocument(ctx, id, { record: false });
          svc.deleteDocument(ctx, id);
          return `Deleted ${id} "${d.title}" to Trash. Use kb_document action undelete to restore.`;
        }
      }
      break;
    }
    case "kb_comment": {
      const action = args.action as "add" | "list" | "resolve" | "dismiss" | "reopen";
      if (action === "add") {
        const c = svc.addComment(ctx, need(args, "kb_id", action), {
          body: (args.body as string | undefined) ?? "",
          ...(args.document_id ? { document_id: args.document_id as string } : {}),
        });
        return `Added comment ${c.id}${c.document_title ? ` on "${c.document_title}"` : ""}.`;
      }
      if (action === "list") {
        const kbId = need(args, "kb_id", action);
        const documentId = args.document_id as string | undefined;
        const list = svc.listComments(kbId, {
          document_id: documentId,
          status: args.status as KbCommentStatus | undefined,
          limit: args.limit as number | undefined,
        });
        const n = svc.commentCounts(kbId, documentId);
        const counts = `${n.open} open · ${n.resolved} resolved · ${n.dismissed} dismissed`;
        if (!list.length) return `No matching comments (${counts}).`;
        return `${counts}\n\n${list.map(commentText).join("\n\n")}`;
      }
      const id = need(args, "comment_id", action);
      const c =
        action === "reopen"
          ? svc.reopenComment(ctx, id)
          : svc.closeComment(ctx, id, {
              status: action === "resolve" ? "resolved" : "dismissed",
              reply: (args.reply as string | undefined) ?? "",
            });
      return `Comment ${c.id} is ${c.status}.`;
    }
    case "kb_digest": {
      const action = args.action as "get" | "template" | "set" | "run" | "runs" | "delete";
      if (action === "template") return svc.digestTemplate();
      const kbId = need(args, "kb_id", action);
      // Scheduling and starting runs belong to the daemon. Inside it (MCP over HTTP) the service
      // has job hooks; a stdio MCP process asks the daemon's API instead.
      const daemon = svc.jobHooks !== null;
      switch (action) {
        case "get": {
          const d = svc.getDigest(kbId);
          return d ? digestText(d) : "No digest. Create one with action set.";
        }
        case "runs": {
          const runs = svc.digestRuns(kbId, (args.limit as number | undefined) ?? 20);
          if (!runs.length) return "No runs yet.";
          return runs
            .map(
              (r) =>
                `${r.run_id}  ${r.status}  ${r.started_at ? new Date(r.started_at * 1000).toISOString() : "-"}` +
                `  by:${r.trigger_by ?? "-"}${r.session_id ? ` session:${r.session_id}` : ""}` +
                (r.summary || r.error ? `\n    ${(r.error ?? r.summary ?? "").slice(0, 300)}` : ""),
            )
            .join("\n");
        }
        case "set": {
          const input: KbDigestSet = {
            ...(args.instructions ? { instructions: args.instructions as string } : {}),
            ...(args.backend ? { backend: args.backend as string } : {}),
            ...(args.schedule ? { schedule: args.schedule as KbDigestSchedule } : {}),
            ...(args.min_items !== undefined ? { min_items: args.min_items as number } : {}),
            ...(args.max_age_minutes !== undefined
              ? { max_age_minutes: args.max_age_minutes as number }
              : {}),
            ...(args.enabled !== undefined ? { enabled: args.enabled as boolean } : {}),
            ...(args.timeout_secs ? { timeout_secs: args.timeout_secs as number } : {}),
          };
          const d = daemon
            ? svc.setDigest(ctx, kbId, input)
            : await orcApi<KbDigest>("PUT", `/kb/bases/${enc(kbId)}/digest`, {
                body: input,
                headers: apiHeaders(ctx),
              });
          return `Digest saved.\n${digestText(d)}`;
        }
        case "run": {
          const { run_id } = daemon
            ? await svc.runDigest(ctx, kbId)
            : await orcApi<{ run_id: string }>("POST", `/kb/bases/${enc(kbId)}/digest/run`, {
                headers: apiHeaders(ctx),
              });
          return `Digest run ${run_id} started. Follow it with action runs.`;
        }
        case "delete": {
          if (daemon) svc.deleteDigest(ctx, kbId, confirmOf(args));
          else
            await orcApi("DELETE", `/kb/bases/${enc(kbId)}/digest${confirmQuery(args)}`, {
              headers: apiHeaders(ctx),
            });
          return "Digest and its job deleted.";
        }
      }
      break;
    }
  }
  throw new ValidationError(`Unknown action for ${name}`);
}

function need(a: Args, key: string, action: string): string {
  const v = a[key];
  if (typeof v !== "string" || !v) throw new ValidationError(`${action} needs ${key}`);
  return v;
}

function needRevision(a: Args): number {
  if (!a.expected_revision)
    throw new ValidationError("expected_revision is required (the revision you last read)");
  return a.expected_revision as number;
}

const confirmOf = (a: Args) => (a.confirm ? { confirm: a.confirm as string } : {});
const confirmQuery = (a: Args) =>
  a.confirm ? `?confirm=${encodeURIComponent(a.confirm as string)}` : "";
const enc = encodeURIComponent;

/** Identifies this MCP caller to the API, so it applies the same rules and attribution. */
function apiHeaders(ctx: KbCallContext): Record<string, string> {
  return {
    "X-Orc-Source": "mcp",
    ...(ctx.actor.name ? { "X-Orc-Actor-Name": ctx.actor.name } : {}),
    ...(ctx.actor.backend ? { "X-Orc-Actor-Backend": ctx.actor.backend } : {}),
    ...(ctx.actor.session_id ? { "X-Orc-Session-Id": ctx.actor.session_id } : {}),
    ...(ctx.project_id ? { "X-Orc-Project-Id": ctx.project_id } : {}),
  };
}

function commentText(c: KbComment): string {
  const on = c.document_id ? ` on "${c.document_title ?? c.document_id}" (${c.document_id})` : "";
  const head = `${c.id} [${c.status}] ${c.author} via ${c.source}${on} ${new Date(c.created_at).toISOString()}`;
  const reply = c.reply ? `\n  -> ${c.resolved_by ?? "?"}: ${c.reply}` : "";
  return `${head}\n  ${c.body.replace(/\n/g, "\n  ")}${reply}`;
}

function digestText(d: KbDigest): string {
  const when = d.schedule.type === "cron" ? `cron "${d.schedule.cron}"` : "manual";
  const last = d.last_run
    ? `${d.last_run.status} ${new Date(d.last_run.at).toISOString()}${d.last_run.note ? ` - ${d.last_run.note}` : ""}`
    : "never";
  return [
    `backend: ${d.backend}  schedule: ${when}  ${d.enabled ? "enabled" : "disabled"}  timeout: ${d.timeout_secs}s  job: ${d.job_id}`,
    `min_items: ${d.min_items}  max_age_minutes: ${d.max_age_minutes}`,
    `last run: ${last}`,
    `last success: ${d.last_success_at ? new Date(d.last_success_at).toISOString() : "never"}`,
    `open comments: ${d.open_comments}`,
    "",
    "Instructions:",
    d.instructions,
  ].join("\n");
}
