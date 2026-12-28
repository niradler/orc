import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { basename, extname, sep } from "node:path";
import { backendSupportsToolAllowlist } from "@orcai/agent-runtime";
import { changes } from "@orcai/core/changes";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import {
  KB_DIGEST_DEFAULT_CRON,
  KB_DIGEST_TEMPLATE,
  KB_TRASH_RETENTION_MS,
  type KbBulkAction,
  KbBulkActionSchema,
  type KbBulkResult,
  type KbCallContext,
  type KbComment,
  type KbCommentClose,
  KbCommentCloseSchema,
  type KbCommentCounts,
  type KbCommentCreate,
  KbCommentCreateSchema,
  type KbCommentStatus,
  type KbCreate,
  KbCreateSchema,
  type KbDigest,
  type KbDigestRun,
  type KbDigestRunStatus,
  type KbDigestSchedule,
  type KbDigestSet,
  KbDigestSetSchema,
  type KbDoclingState,
  type KbDocument,
  type KbDocumentCreate,
  KbDocumentCreateSchema,
  type KbDocumentEdit,
  type KbDocumentEditResult,
  KbDocumentEditSchema,
  type KbDocumentListing,
  type KbDocumentUpdate,
  KbDocumentUpdateSchema,
  type KbDocumentWithContent,
  type KbEvidencePack,
  type KbEvidenceRequest,
  type KbLabelIndex,
  type KbLabelManage,
  KbLabelManageSchema,
  type KbMaintenanceQueue,
  KbPurgeSchema,
  type KbRevision,
  type KbScope,
  type KbSearchRequest,
  type KbSearchResult,
  type KbSource,
  type KbSourceScan,
  type KbStatus,
  type KbTrashItem,
  type KbUpdate,
  KbUpdateSchema,
  type KbUrlAdd,
  KbUrlAddSchema,
  type KbUsageStats,
  type KnowledgeBase,
  LEARNINGS_DESCRIPTION,
  learningsName,
} from "@orcai/core/kb";
import { PathValidationError, validateCollectionPath } from "@orcai/core/validate";
import { AuditLog } from "@orcai/db/audit";
import { projectLearnings } from "@orcai/db/kb";
import { KbDigestStore, kbDigestCommand, kbDigestJobName } from "@orcai/db/kb-digest";
import { currentLesson } from "@orcai/db/task-audit";
import { deleteJob } from "@orcai/db/tx";
import { Cron } from "croner";
import { strToU8, zipSync } from "fflate";
import {
  Catalog,
  DOC_COLUMNS,
  type DocRow,
  isEditable,
  type KbRow,
  type RevisionRow,
  type SourceRow,
  toDoc,
  toKb,
  toRevision,
} from "./catalog.js";
import { decodeUtf8, documentText, externalFile, isMarkdownName, sourceOf } from "./content.js";
import { applyEdits, numberedLines } from "./edit.js";
import { createEmbeddingProvider, type EmbeddingProvider } from "./embeddings.js";
import type { Engine, KnowledgeConfig } from "./engine.js";
import { IndexDb } from "./index-db.js";
import { JobRunner } from "./jobs.js";
import { resolveKbLinks } from "./links.js";
import { firstHeading, type markdownToBlocks, outline, stripFrontmatter } from "./markdown.js";
import {
  buildOkfBundle,
  isOkfReserved,
  type OkfDocument,
  okfFields,
  withOkfDefaults,
} from "./okf.js";
import { BASIC_FORMATS, htmlTitle } from "./parsers/basic.js";
import {
  DOCLING_FORMATS,
  installDocling,
  readDoclingManifest,
  uninstallDocling,
} from "./parsers/docling.js";
import { listParsers, PARSER_IDS } from "./parsers/registry.js";
import { Searcher, scopeKbs } from "./search.js";
import { KnowledgeStorage } from "./storage.js";
import { fetchUrlBytes, normalizeUrl, urlExtension, urlFileName } from "./url.js";
import { Usage, type UsageTarget } from "./usage.js";

const MAINTENANCE_INTERVAL_MS = 60_000;
const MAX_SOURCE_FILES = 5000;
const SOURCE_MISSING = "Source file is missing";
const SOURCE_SELECT = `SELECT s.*,
  (SELECT count(*) FROM kb_documents d WHERE d.source_id = s.id) AS document_count,
  (SELECT count(*) FROM kb_documents d WHERE d.source_id = s.id AND d.folder_detached = 1) AS edited_count
  FROM kb_sources s`;
const SCANNER = "folder scan";
const DIGEST_TIMEOUT_SECS = 1800;
const MAX_COMMENTS = 500;
export const DEFAULT_SOURCE_PATTERN = "**/*.{md,markdown,txt,pdf,docx,pptx,xlsx,csv,html,htm}";

const MEDIA_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
  webp: "image/webp",
};
export const KB_UPLOAD_FORMATS = [...new Set([...BASIC_FORMATS, ...DOCLING_FORMATS])];
export const mediaTypeOf = (name: string) =>
  MEDIA_TYPES[extname(name).slice(1).toLowerCase()] ?? "application/octet-stream";

export const sha256 = KnowledgeStorage.sha256;

export function slugify(title: string): string {
  const slug = title
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase()
    .slice(0, 80);
  return slug || "untitled";
}

const actorName = (ctx: KbCallContext) => ctx.actor.name ?? ctx.actor.backend ?? ctx.source;

export type DocumentReadOptions = {
  /** Return only one chunk (from a citation) or one heading's section instead of everything. */
  ordinal?: number;
  heading?: string;
  /** false for UI refreshes that should not count as a read. */
  record?: boolean;
};

const UploadMetaSchema = KbDocumentUpdateSchema.pick({
  title: true,
  path: true,
  description: true,
  labels: true,
  note: true,
});

export type UploadInput = {
  name: string;
  bytes: Uint8Array;
  title?: string | undefined;
  path?: string | undefined;
  labels?: string[] | undefined;
  description?: string | undefined;
  /** Replace the original of an existing upload; requires expected_revision. */
  document_id?: string;
  expected_revision?: number;
  note?: string | undefined;
};

export type KnowledgeServiceOptions = {
  db: Database;
  config: () => KnowledgeConfig;
  /** Overrides config().root (tests). */
  root?: string;
  /** Overrides the provider built from config (tests). */
  embedder?: EmbeddingProvider | null;
  /** Backend a new digest uses when none is given. */
  defaultBackend?: () => string;
};

/**
 * Digest jobs are scheduled and run by the process that owns the job scheduler (the daemon). It
 * installs these hooks; elsewhere digest changes are only stored, and runs are refused.
 */
export type KbJobHooks = {
  /** The job row was created, changed or deleted. */
  sync(jobId: string): void;
  /** Starts a run now; resolves to the job run id. */
  run(jobId: string, triggerBy: string): Promise<string>;
};

export type KbDeleteOptions = {
  /** Required over MCP: the knowledge base's name, so a wrong id never deletes anything. */
  confirm?: string | undefined;
};

type CommentRow = Omit<KbComment, "source" | "status"> & { source: string; status: string };
type DigestJoin = {
  min_items: number;
  max_age_minutes: number;
  kb_id: string;
  instructions: string;
  backend: string;
  job_id: string;
  last_success_at: number | null;
  last_status: string | null;
  last_note: string | null;
  last_run_at: number | null;
  last_session_id: string | null;
  created_at: number;
  updated_at: number;
  trigger_type: string;
  cron_expr: string | null;
  enabled: number;
  timeout_secs: number;
};

/**
 * A digest asks its backend to restrict the agent to an explicit tool whitelist. Not every
 * backend can enforce one; those still run the digest, just with their own tool set. Choosing
 * one is valid, so this is a warning for display (settings, jobs page, run output), never a
 * rejection. Null means the backend enforces the whitelist.
 */
export function digestBackendWarning(backend: string): string | null {
  if (backendSupportsToolAllowlist(backend)) return null;
  return `Backend "${backend}" cannot enforce a digest's tool whitelist; the digest runs without the whitelist.`;
}

/**
 * Single knowledge-base service. REST, MCP, CLI and the web UI are transports over it; each call
 * carries a KbCallContext (actor + transport) used for authorization and read accounting.
 */
export class KnowledgeService {
  readonly engine: Engine;
  readonly jobs: JobRunner;
  readonly searcher: Searcher;
  readonly usage: Usage;
  readonly docling: KbDoclingState = { state: "idle", log: [] };
  /** Set by the process that runs the job scheduler; see KbJobHooks. */
  jobHooks: KbJobHooks | null = null;
  private maintenance: ReturnType<typeof setInterval> | null = null;
  private embedderCache: { key: string; provider: EmbeddingProvider | null } | null = null;

  private constructor(
    readonly db: Database,
    idx: IndexDb,
    storage: KnowledgeStorage,
    private readonly cfg: () => KnowledgeConfig,
    embedderOverride: EmbeddingProvider | null | undefined,
    private readonly defaultBackend: () => string,
  ) {
    const embedder =
      embedderOverride !== undefined
        ? () => embedderOverride
        : () => {
            const key = JSON.stringify(this.cfg().embedding);
            if (this.embedderCache?.key !== key)
              this.embedderCache = { key, provider: createEmbeddingProvider(this.cfg().embedding) };
            return this.embedderCache.provider;
          };
    this.engine = {
      db,
      catalog: new Catalog(db),
      idx,
      storage,
      config: cfg,
      embedder,
      kick: () => this.jobs.kick(),
    };
    this.jobs = new JobRunner(this.engine);
    this.searcher = new Searcher(this.engine);
    this.usage = new Usage(db);
  }

  static async open(opts: KnowledgeServiceOptions): Promise<KnowledgeService> {
    const root = opts.root ?? opts.config().root;
    if (!root) throw new Error("Knowledge root is not configured");
    const storage = new KnowledgeStorage(root);
    const idx = await IndexDb.open(storage.indexPath);
    return new KnowledgeService(
      opts.db,
      idx,
      storage,
      opts.config,
      opts.embedder,
      opts.defaultBackend ?? (() => "claude"),
    );
  }

  /** Recover interrupted work, repair derived state, then process jobs in the background. */
  start(opts: { maintenance?: boolean } = {}) {
    this.reconcile();
    this.jobs.start();
    // Folder rescans and pruning belong to one long-lived process (the daemon); other processes
    // (stdio MCP) only process the jobs they enqueue.
    if (opts.maintenance !== false && !this.maintenance) {
      this.maintenance = setInterval(() => this.maintain(), MAINTENANCE_INTERVAL_MS);
      this.maintenance.unref?.();
    }
  }

  async stop() {
    if (this.maintenance) clearInterval(this.maintenance);
    this.maintenance = null;
    await this.jobs.stop();
  }

  close() {
    this.engine.idx.close();
  }

  private get catalog() {
    return this.engine.catalog;
  }

  private get digests() {
    return new KbDigestStore(this.db);
  }

  // --- Authorization -------------------------------------------------------------------------

  /**
   * Folders and parsers act on the daemon host's file system and installed software, so they are
   * not offered over MCP (which may be served to remote agents).
   */
  private requireManager(ctx: KbCallContext, what: string) {
    if (ctx.source === "mcp") throw new ForbiddenError(`Cannot ${what} over MCP`);
  }

  /** Deleting over MCP names the KB as well as its id, so a wrong id never deletes anything. */
  private requireConfirm(ctx: KbCallContext, kb: KbRow, opts: KbDeleteOptions) {
    if (ctx.source === "mcp" && opts.confirm !== kb.name)
      throw new ValidationError(`Set confirm to the knowledge base name ("${kb.name}") to delete`);
  }

  private audit(
    ctx: KbCallContext,
    action: string,
    subjectIds: string[],
    projectId: string | null,
    note?: string,
  ) {
    new AuditLog(this.db).record({
      action,
      subject_ids: subjectIds,
      project_id: projectId,
      actor: actorName(ctx),
      session_id: ctx.actor.session_id ?? null,
      note: note ?? null,
    });
  }

  /** Document changes are allowed only from the call sources listed in the KB's `editable_by`. */
  private requireEditable(ctx: KbCallContext, kb: KbRow) {
    if (!toKb(kb).editable_by.includes(ctx.source))
      throw new ForbiddenError(
        `Knowledge base "${kb.name}" cannot be edited from ${ctx.source}; allowed: ${toKb(kb).editable_by.join(", ") || "none"}`,
      );
  }

  private kbOrThrow(id: string): KbRow {
    const kb = this.catalog.kb(id);
    if (!kb) throw new NotFoundError("Knowledge base", id);
    return kb;
  }

  private docOrThrow(id: string): DocRow {
    const doc = this.catalog.doc(id);
    if (!doc) throw new NotFoundError("Document", id);
    return doc;
  }

  // --- Knowledge bases -----------------------------------------------------------------------

  listKbs(ctx: KbCallContext, scope: KbScope = "default"): KnowledgeBase[] {
    const rows = scopeKbs(this.engine, { scope }, ctx.project_ids ?? ctx.project_id);
    const counts = new Map(
      (
        this.db
          .query(
            "SELECT kb_id, count(*) AS n FROM kb_documents WHERE deleted_at IS NULL GROUP BY kb_id",
          )
          .all() as {
          kb_id: string;
          n: number;
        }[]
      ).map((r) => [r.kb_id, r.n]),
    );
    return rows
      .map((r) => toKb({ ...r, document_count: counts.get(r.id) ?? 0 }))
      .sort(
        (a, b) =>
          Number(a.project_id === null) - Number(b.project_id === null) ||
          a.name.localeCompare(b.name),
      );
  }

  getKb(id: string): KnowledgeBase {
    return toKb(this.kbOrThrow(id));
  }

  createKb(ctx: KbCallContext, raw: KbCreate): KnowledgeBase {
    const input = KbCreateSchema.parse(raw);
    if (input.project_id && !this.catalog.projectExists(input.project_id))
      throw new NotFoundError("Project", input.project_id);
    if (
      input.parser &&
      input.parser !== "auto" &&
      !(PARSER_IDS as readonly string[]).includes(input.parser)
    )
      throw new ValidationError(`Unknown parser: ${input.parser}`);
    this.assertNameFree(input.name, input.project_id);
    const id = ulid();
    const now = Date.now();
    this.db.run(
      `INSERT INTO knowledge_bases (id, name, description, project_id, editable_by, parser, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name,
        input.description,
        input.project_id,
        JSON.stringify(input.editable_by),
        input.parser,
        now,
        now,
      ],
    );
    this.audit(ctx, "kb.created", [id], input.project_id, input.name);
    return this.getKb(id);
  }

  private assertNameFree(name: string, projectId: string | null, exceptId?: string) {
    const clash = this.db
      .query(
        "SELECT id FROM knowledge_bases WHERE coalesce(project_id, '') = ? AND name = ? COLLATE NOCASE AND id != ?",
      )
      .get(projectId ?? "", name, exceptId ?? "");
    if (clash)
      throw new ConflictError(`A knowledge base named "${name}" already exists in this scope`);
  }

  /** Over MCP only a KB whose `editable_by` includes mcp can be changed. */
  updateKb(ctx: KbCallContext, id: string, raw: KbUpdate): KnowledgeBase {
    const input = KbUpdateSchema.parse(raw);
    const kb = this.kbOrThrow(id);
    if (ctx.source === "mcp") this.requireEditable(ctx, kb);
    if (input.parser !== undefined && input.parser !== kb.parser)
      this.requireManager(ctx, "change the parser");
    if (input.name !== undefined) this.assertNameFree(input.name, kb.project_id, id);
    if (
      input.parser &&
      input.parser !== "auto" &&
      !(PARSER_IDS as readonly string[]).includes(input.parser)
    )
      throw new ValidationError(`Unknown parser: ${input.parser}`);
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    const set = (col: string, v: string | number | null) => {
      sets.push(`${col} = ?`);
      params.push(v);
    };
    if (input.name !== undefined) set("name", input.name);
    if (input.description !== undefined) set("description", input.description);
    if (input.editable_by !== undefined) set("editable_by", JSON.stringify(input.editable_by));
    if (input.parser !== undefined) set("parser", input.parser);
    if (sets.length) {
      set("updated_at", Date.now());
      this.db.run(`UPDATE knowledge_bases SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
      this.audit(ctx, "kb.updated", [id], kb.project_id, Object.keys(input).join(", "));
    }
    return this.getKb(id);
  }

  /**
   * Deletes the KB, its documents, revisions, comments, digest (and its job) and stored files.
   * Registered folders are untouched.
   */
  deleteKb(ctx: KbCallContext, id: string, opts: KbDeleteOptions = {}) {
    const kb = this.kbOrThrow(id);
    if (ctx.source === "mcp") this.requireEditable(ctx, kb);
    this.requireConfirm(ctx, kb, opts);
    const docIds = (
      this.db.query("SELECT id FROM kb_documents WHERE kb_id = ?").all(id) as { id: string }[]
    ).map((r) => r.id);
    const jobId = this.digests.row(id)?.job_id ?? null;
    this.db.transaction(() => {
      this.db.run("DELETE FROM kb_jobs WHERE kb_id = ?", [id]);
      this.db.run("DELETE FROM kb_links WHERE kb_id = ?", [id]);
      this.db.run("DELETE FROM kb_digests WHERE kb_id = ?", [id]);
      if (jobId) deleteJob(jobId, this.db);
      this.db.run("DELETE FROM knowledge_bases WHERE id = ?", [id]);
      this.audit(ctx, "kb.deleted", [id], kb.project_id, kb.name);
    })();
    if (jobId) this.jobHooks?.sync(jobId);
    this.usage.forgetKb(id);
    this.engine.idx.deleteKb(id);
    this.engine.storage.removeKb(id, docIds);
  }

  // --- Documents: reads ----------------------------------------------------------------------

  private visible(ctx: KbCallContext | undefined, document: string, revision: number) {
    return currentLesson(this.db, {
      document,
      revision,
      agent: ctx?.source === "mcp" || !!ctx?.actor.session_id,
      project: ctx?.project_id,
      projects: ctx?.project_ids,
    });
  }

  private readableRows(kbId: string, ctx?: KbCallContext) {
    return this.db
      .query<DocRow, [string]>(
        `SELECT ${DOC_COLUMNS} FROM kb_documents WHERE deleted_at IS NULL AND kb_id = ? ORDER BY path COLLATE NOCASE`,
      )
      .all(kbId)
      .filter((d) => this.visible(ctx, d.id, d.revision));
  }

  listDocuments(
    kbId: string,
    filter: { folder?: string; label?: string } = {},
    ctx?: KbCallContext,
  ): KbDocumentListing {
    this.kbOrThrow(kbId);
    const rows = this.readableRows(kbId, ctx);
    const folders = new Set<string>();
    const reads = this.usage.documentReads(kbId);
    const labels = new Map<string, KbLabelIndex>();
    for (const r of rows) {
      const parts = r.path.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
      const docReads = reads.get(r.id)?.reads ?? 0;
      for (const l of JSON.parse(r.labels) as string[]) {
        const entry = labels.get(l) ?? { label: l, count: 0, reads: 0, updated_at: 0 };
        labels.set(l, {
          label: l,
          count: entry.count + 1,
          reads: entry.reads + docReads,
          updated_at: Math.max(entry.updated_at, r.updated_at),
        });
      }
    }
    const folder = filter.folder?.replace(/\/+$/, "");
    const documents = rows
      .filter((r) => !folder || r.path.toLowerCase().startsWith(`${folder.toLowerCase()}/`))
      .filter((r) => !filter.label || (JSON.parse(r.labels) as string[]).includes(filter.label))
      .map((r) => {
        const u = reads.get(r.id);
        return { ...toDoc(r), reads: u?.reads ?? 0, reads_by_source: u?.by_source ?? {} };
      });
    return {
      documents,
      folders: [...folders].sort((a, b) => a.localeCompare(b)),
      labels: [...labels.values()].sort((a, b) => a.label.localeCompare(b.label)),
    };
  }

  getDocument(
    ctx: KbCallContext,
    id: string,
    opts: DocumentReadOptions = {},
  ): KbDocumentWithContent {
    const doc = this.docOrThrow(id);
    if (!this.visible(ctx, id, doc.revision)) throw new NotFoundError("Document", id);
    const text = documentText(this.engine, doc);
    let content = text?.markdown ?? "";
    const blocks = text?.blocks ?? [];
    if (opts.ordinal !== undefined) {
      const chunk = this.engine.idx.documentChunks(id).find((c) => c.ordinal === opts.ordinal);
      if (!chunk || chunk.revision !== doc.revision)
        throw new NotFoundError("Passage", `kb:${id}@${doc.revision}#${opts.ordinal}`);
      content = chunk.text;
    } else if (opts.heading) {
      content = sectionOf(blocks, opts.heading) ?? "";
      if (!content) throw new NotFoundError("Section", opts.heading);
    }
    const links = this.db
      .query(
        `SELECT l.target, d.id AS document_id, d.title FROM kb_links l LEFT JOIN kb_documents d ON d.id = l.to_id AND d.deleted_at IS NULL
         WHERE l.from_id = ? ORDER BY coalesce(d.title, l.target)`,
      )
      .all(id) as KbDocumentWithContent["links"];
    const backlinks = this.db
      .query(
        `SELECT DISTINCT d.id AS document_id, d.title, d.kb_id FROM kb_links l JOIN kb_documents d ON d.id = l.from_id AND d.deleted_at IS NULL
         WHERE l.to_id = ? AND l.from_id != ? ORDER BY d.title`,
      )
      .all(id, id) as KbDocumentWithContent["backlinks"];
    if (opts.record !== false) this.usage.record(ctx, "fetch", [target(doc)]);
    const fields = okfFields(text?.markdown ?? doc.content ?? "");
    return {
      ...toDoc(doc),
      content,
      outline: outline(blocks),
      backlinks,
      links,
      properties: {
        tags: fields.tags,
        extra: fields.extra,
        ...(fields.type ? { type: fields.type } : {}),
        ...(fields.timestamp ? { timestamp: fields.timestamp } : {}),
        ...(fields.verified ? { verified: true } : {}),
        ...(fields.generated ? { generated: fields.generated } : {}),
        ...(fields.status ? { status: fields.status } : {}),
        ...(fields.stale_after ? { stale_after: fields.stale_after } : {}),
      },
    };
  }

  /** Resolves a citation handle (kb:<doc>@<rev>#<n>) to its passage; stale revisions are refused. */
  readCitation(ctx: KbCallContext, documentId: string, revision: number, ordinal: number) {
    const doc = this.docOrThrow(documentId);
    if (doc.revision !== revision)
      throw new ConflictError(
        `Citation is for revision ${revision}; the document is now at revision ${doc.revision}. Search again.`,
      );
    return this.getDocument(ctx, documentId, { ordinal });
  }

  revisions(documentId: string, ctx?: KbCallContext): KbRevision[] {
    const doc = this.docOrThrow(documentId);
    if (!this.visible(ctx, documentId, doc.revision))
      throw new NotFoundError("Document", documentId);
    return (
      this.db
        .query("SELECT * FROM kb_document_revisions WHERE document_id = ? ORDER BY revision DESC")
        .all(documentId) as RevisionRow[]
    )
      .filter((r) => this.visible(ctx, documentId, r.revision))
      .map(toRevision);
  }

  revisionContent(
    documentId: string,
    revision: number,
    ctx?: KbCallContext,
  ): KbRevision & { content: string | null } {
    this.docOrThrow(documentId);
    if (!this.visible(ctx, documentId, revision)) throw new NotFoundError("Revision", documentId);
    const row = this.catalog.revision(documentId, revision);
    if (!row) throw new NotFoundError("Revision", `${documentId}@${revision}`);
    return { ...toRevision(row), content: row.content };
  }

  /** Original bytes of an upload or folder copy (current or a past revision) for download. */
  original(ctx: KbCallContext, documentId: string, revision?: number) {
    const doc = this.docOrThrow(documentId);
    const rev = this.catalog.revision(documentId, revision ?? doc.revision);
    if (doc.origin === "authored" || !rev?.original_rel)
      throw new NotFoundError("Original file", documentId);
    this.usage.record(ctx, "fetch", [target(doc)]);
    return {
      path: this.engine.storage.resolveRel(rev.original_rel),
      name: doc.original_name ?? doc.path.split("/").pop() ?? "document",
      media_type: doc.media_type,
    };
  }

  // --- Documents: writes ---------------------------------------------------------------------

  private freePath(kbId: string, wanted: string, exceptId?: string): string {
    const taken = (p: string) => {
      const d = this.catalog.docByPath(kbId, p);
      return !!d && d.id !== exceptId;
    };
    if (!taken(wanted)) return wanted;
    const dot = wanted.lastIndexOf(".");
    const [stem, ext] =
      dot > wanted.lastIndexOf("/") ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ""];
    for (let n = 2; n < 1000; n++) if (!taken(`${stem}-${n}${ext}`)) return `${stem}-${n}${ext}`;
    throw new ConflictError(`No free path near ${wanted}`);
  }

  private assertPathFree(kbId: string, path: string, exceptId?: string) {
    const d = this.catalog.docByPath(kbId, path);
    if (d && d.id !== exceptId) throw new ConflictError(`A document already exists at ${path}`);
  }

  private insertRevision(
    doc: DocRow,
    ctx: KbCallContext,
    note: string,
    originalRel: string | null,
  ) {
    this.db.run(
      `INSERT INTO kb_document_revisions (document_id, revision, title, path, labels, content, content_hash, original_rel, note, actor, source, session_id, created_at, chunk_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)`,
      [
        doc.id,
        doc.revision,
        doc.title,
        doc.path,
        doc.labels,
        doc.content,
        doc.content_hash,
        originalRel,
        note,
        actorName(ctx),
        ctx.source,
        ctx.actor.session_id ?? null,
        doc.updated_at,
      ],
    );
    // Folder scans mirror files; only changes made by people and agents are audited.
    if (ctx.actor.name !== SCANNER)
      this.audit(
        ctx,
        doc.revision === 1 ? "kb.document.created" : "kb.document.updated",
        [doc.id, doc.kb_id],
        this.catalog.kb(doc.kb_id)?.project_id ?? null,
        `${doc.path}@${doc.revision}${note ? `: ${note}` : ""}`,
      );
  }

  private insertDocument(doc: DocRow) {
    const cols = DOC_COLUMNS.split(",").map((c) => c.trim());
    this.db.run(
      `INSERT INTO kb_documents (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      cols.map((c) => doc[c as keyof DocRow]),
    );
  }

  /** Documents derived from a changed source are flagged so maintainers refresh them. */
  private markDependentsStale(sourceId: string) {
    this.db.run(
      "UPDATE kb_documents SET stale = 1 WHERE id != ? AND EXISTS (SELECT 1 FROM json_each(kb_documents.derived_from) WHERE value = ?)",
      [sourceId, sourceId],
    );
  }

  createDocument(
    ctx: KbCallContext,
    kbId: string,
    raw: KbDocumentCreate,
    note?: string,
  ): KbDocument {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    const input = KbDocumentCreateSchema.parse(raw);
    const path = input.path ?? this.freePath(kbId, `${slugify(input.title)}.md`);
    if (input.path) this.assertPathFree(kbId, path);
    if (!isMarkdownName(path)) throw new ValidationError("Authored documents need a .md path");
    const okf = withOkfDefaults(
      input.content,
      { title: input.title, description: input.description, labels: input.labels },
      input.title,
    );
    const now = Date.now();
    const doc: DocRow = {
      id: ulid(),
      kb_id: kbId,
      title: okf.title,
      description: okf.description,
      path,
      labels: JSON.stringify(normalizeLabels(okf.labels)),
      origin: "authored",
      media_type: "text/markdown",
      original_name: null,
      size_bytes: Buffer.byteLength(input.content),
      content_hash: sha256(input.content),
      revision: 1,
      content: input.content,
      source_id: null,
      external_path: null,
      folder_detached: 0,
      source_url: null,
      fetched_at: null,
      parse_state: "ok",
      index_state: "pending",
      parser_id: null,
      parser_version: null,
      parser_options_hash: null,
      warnings: "[]",
      derived_from: JSON.stringify(this.validDerivedFrom(input.derived_from)),
      stale: 0,
      created_at: now,
      updated_at: now,
      updated_by: actorName(ctx),
    };
    this.db.transaction(() => {
      this.insertDocument(doc);
      this.insertRevision(doc, ctx, note ?? input.note ?? "Created", null);
      this.catalog.enqueue(kbId, doc.id, 1, "index", ulid());
    })();
    this.afterWrite(doc);
    return toDoc(doc);
  }

  previewMove(ctx: KbCallContext, from: string, to: string, ids: string[]) {
    if (!ids.length || ids.length > 50 || new Set(ids).size !== ids.length)
      throw new ValidationError("Select 1-50 distinct documents");
    const endpoint = (id: string) => {
      const kb = this.kbOrThrow(id);
      const project =
        kb.project_id &&
        this.db
          .query<{ name: string }, [string]>(
            "SELECT name FROM projects WHERE id=? AND status='active'",
          )
          .get(kb.project_id);
      if (!project || !kb.project_id) throw new ValidationError("Select two active project KBs");
      this.requireEditable(ctx, kb);
      return {
        id,
        name: kb.name,
        project: project.name,
        project_id: kb.project_id,
        updated_at: kb.updated_at,
      };
    };
    const source = endpoint(from);
    const destination = endpoint(to);
    if (source.project_id === destination.project_id)
      throw new ValidationError("Select different projects");
    const selected = new Set(ids);
    const documents = ids.map((id) => {
      const doc = this.catalog.doc(id);
      if (!doc || doc.kb_id !== from)
        throw new ValidationError("Selection does not belong to the source KB");
      // A publication is bound to its project's evidence and authorization, even after an edit.
      if (
        this.db
          .query("SELECT 1 FROM learning_runs WHERE document_id=? AND decision='published'")
          .get(id)
      )
        throw new ValidationError(
          "Reviewed lessons cannot cross projects. Review the evidence in the destination project.",
        );
      this.assertPathFree(to, doc.path);
      if (doc.origin === "external" || doc.source_id || doc.external_path)
        throw new ValidationError("Folder sources cannot move across projects");
      if (
        this.db
          .query("SELECT 1 FROM kb_jobs WHERE document_id=? AND status IN ('queued','running')")
          .get(id)
      )
        throw new ConflictError("Wait for document processing to finish");
      if (this.db.query("SELECT 1 FROM kb_comments WHERE document_id=?").get(id))
        throw new ValidationError("Document comments cannot cross projects");
      for (const revision of this.db
        .query<{ content: string | null; note: string }, [string]>(
          "SELECT content,note FROM kb_document_revisions WHERE document_id=?",
        )
        .iterate(id)) {
        const text = `${revision.content ?? ""}\n${revision.note}`;
        if (text.includes("/kb/assets/"))
          throw new ValidationError("KB assets cannot cross projects");
        for (const match of text.matchAll(/kb:([A-Za-z0-9_-]+)@\d+#\d+/g)) {
          if (!selected.has(match[1] ?? ""))
            throw new ValidationError(
              "Include cited documents in the selection or keep this document in its current project",
            );
        }
      }
      const dependencies = JSON.parse(doc.derived_from) as string[];
      if (
        dependencies.some((d) => !selected.has(d)) ||
        this.db
          .query(
            "SELECT 1 FROM kb_documents d,json_each(d.derived_from) j WHERE j.value=? AND d.id NOT IN (SELECT value FROM json_each(?))",
          )
          .get(id, JSON.stringify(ids))
      )
        throw new ValidationError(
          "Move dependent documents and their sources together. Out-of-scope dependencies cannot move.",
        );
      return {
        id,
        title: doc.title,
        path: doc.path,
        revision: doc.revision,
        updated_at: doc.updated_at,
        hash: doc.content_hash,
      };
    });
    return { source, destination, documents };
  }

  moveDocuments(ctx: KbCallContext, preview: ReturnType<KnowledgeService["previewMove"]>) {
    const { source, destination, documents } = preview;
    const undo: Array<() => void> = [];
    try {
      this.db
        .transaction(() => {
          const ids = documents.map((d) => d.id);
          const current = this.previewMove(ctx, source.id, destination.id, ids);
          if (JSON.stringify(current) !== JSON.stringify(preview))
            throw new ConflictError("Move preview changed. Review again.");
          for (const id of ids) {
            undo.push(this.engine.storage.relocate(source.id, destination.id, id));
            for (const rev of this.db
              .query<{ original_rel: string }, [string]>(
                "SELECT original_rel FROM kb_document_revisions WHERE document_id=? AND original_rel IS NOT NULL",
              )
              .all(id)) {
              const prefix = `originals/${source.id}/${id}/`;
              if (!rev.original_rel.startsWith(prefix))
                throw new ConflictError("Unexpected original location");
              const rel = `originals/${destination.id}/${id}/${rev.original_rel.slice(prefix.length)}`;
              if (!statSync(this.engine.storage.resolveRel(rel)).isFile())
                throw new ConflictError("Missing original");
              this.db.run(
                "UPDATE kb_document_revisions SET original_rel=? WHERE document_id=? AND original_rel=?",
                [rel, id, rev.original_rel],
              );
            }
            this.db.run(
              "UPDATE kb_documents SET kb_id=?,index_state='pending',updated_at=? WHERE id=?",
              [destination.id, Date.now(), id],
            );
            this.db.run("UPDATE kb_jobs SET kb_id=? WHERE document_id=?", [destination.id, id]);
            this.db.run("UPDATE kb_links SET kb_id=? WHERE from_id=?", [destination.id, id]);
            this.db.run("UPDATE kb_usage_totals SET kb_id=? WHERE document_id=?", [
              destination.id,
              id,
            ]);
            this.catalog.enqueue(destination.id, id, this.docOrThrow(id).revision, "index", ulid());
          }
          resolveKbLinks(this.db, source.id);
          resolveKbLinks(this.db, destination.id);
          this.audit(ctx, "kb.documents.moved_out", [source.id, ...ids], source.project_id);
          this.audit(
            ctx,
            "kb.documents.moved_in",
            [destination.id, ...ids],
            destination.project_id,
          );
        })
        .immediate();
    } catch (error) {
      for (const restore of undo.reverse()) restore();
      throw error;
    }
    this.engine.kick();
    changes.publish("knowledge");
  }

  private validDerivedFrom(ids: string[]): string[] {
    if (!ids.length) return [];
    const found = new Set(
      (
        this.db
          .query(
            `SELECT id FROM kb_documents WHERE deleted_at IS NULL AND id IN (${ids.map(() => "?").join(",")})`,
          )
          .all(...ids) as { id: string }[]
      ).map((r) => r.id),
    );
    const missing = ids.filter((i) => !found.has(i));
    if (missing.length)
      throw new ValidationError(`derived_from references unknown documents: ${missing.join(", ")}`);
    return [...new Set(ids)];
  }

  private afterWrite(doc: DocRow) {
    if (this.db.inTransaction) {
      // The index outbox survives a crash between outer commit and worker wakeup.
      resolveKbLinks(this.db, doc.kb_id);
      queueMicrotask(() => this.engine.kick());
      return;
    }
    if (doc.content !== null) this.engine.storage.putProjection(doc.kb_id, doc.id, doc.content);
    resolveKbLinks(this.db, doc.kb_id);
    this.engine.kick();
  }

  updateDocument(
    ctx: KbCallContext,
    id: string,
    raw: KbDocumentUpdate,
    extra: { note?: string } = {},
  ): KbDocument {
    const input = KbDocumentUpdateSchema.parse(raw);
    const cur = this.docOrThrow(id);
    const kb = this.kbOrThrow(cur.kb_id);
    this.requireEditable(ctx, kb);
    if (input.expected_revision !== cur.revision)
      throw new ConflictError(
        `Document changed: you edited revision ${input.expected_revision}, current is ${cur.revision}. Reload and reapply.`,
      );
    const next: DocRow = { ...cur };
    let contentChanged = false;
    if (input.content !== undefined && input.content !== (cur.content ?? null)) {
      if (!isEditable(cur))
        throw new ValidationError(
          "This document's content comes from a file; replace the file instead",
        );
      next.content = input.content;
      // The folder file is never written: an edited copy stops following it.
      if (cur.origin === "external") next.folder_detached = 1;
      next.content_hash = sha256(input.content);
      next.size_bytes = Buffer.byteLength(input.content);
      contentChanged = next.content_hash !== cur.content_hash;
    }
    if (input.path !== undefined && input.path !== cur.path) {
      if (isEditable(cur) && !isMarkdownName(input.path))
        throw new ValidationError("Authored documents need a .md path");
      this.assertPathFree(cur.kb_id, input.path, id);
      next.path = input.path;
    }
    if (input.title !== undefined) next.title = input.title;
    if (input.description !== undefined) next.description = input.description;
    if (input.labels !== undefined) next.labels = JSON.stringify(normalizeLabels(input.labels));
    if (input.derived_from !== undefined)
      next.derived_from = JSON.stringify(
        this.validDerivedFrom(input.derived_from.filter((d) => d !== id)),
      );
    const changed =
      contentChanged ||
      (["title", "description", "path", "labels", "derived_from"] as const).some(
        (k) => next[k] !== cur[k],
      );
    if (!changed) return toDoc(cur);
    next.revision = cur.revision + 1;
    next.updated_at = Date.now();
    next.updated_by = actorName(ctx);
    next.index_state = "pending";
    // A content update by the maintainer refreshes the derived document.
    if (contentChanged || input.derived_from !== undefined) next.stale = 0;
    // Detaching is a content change, so it is recorded with the revision below.
    const prevRev = this.catalog.revision(id, cur.revision);
    this.db.transaction(() => {
      const res = this.db.run(
        `UPDATE kb_documents SET title = ?, description = ?, path = ?, labels = ?, content = ?, content_hash = ?,
           size_bytes = ?, revision = ?, index_state = ?, derived_from = ?, stale = ?, folder_detached = ?, updated_at = ?, updated_by = ?
         WHERE id = ? AND revision = ?`,
        [
          next.title,
          next.description,
          next.path,
          next.labels,
          next.content,
          next.content_hash,
          next.size_bytes,
          next.revision,
          next.index_state,
          next.derived_from,
          next.stale,
          next.folder_detached,
          next.updated_at,
          next.updated_by,
          id,
          cur.revision,
        ],
      );
      if (!res.changes)
        throw new ConflictError("Document changed concurrently. Reload and reapply.");
      this.insertRevision(next, ctx, extra.note ?? input.note ?? "", prevRev?.original_rel ?? null);
      // Metadata-only changes reuse the parsed artifact (keyed by content hash), so index only.
      this.catalog.enqueue(cur.kb_id, id, next.revision, "index", ulid());
      if (contentChanged) this.markDependentsStale(id);
    })();
    this.afterWrite(next);
    return toDoc(next);
  }

  deleteDocument(ctx: KbCallContext, id: string) {
    const doc = this.docOrThrow(id);
    this.requireEditable(ctx, this.kbOrThrow(doc.kb_id));
    if (doc.origin === "external")
      throw new ValidationError(
        "This document is a copy from a registered folder; remove the folder from the knowledge base instead",
      );
    this.db
      .transaction(() => {
        const now = Date.now();
        if (
          !this.db
            .query(
              "UPDATE kb_documents SET deleted_at=?, deleted_by=? WHERE id=? AND revision=? AND deleted_at IS NULL",
            )
            .run(now, actorName(ctx), id, doc.revision).changes
        )
          throw new ConflictError("Document changed. Refresh before deleting.");
        this.db.run("DELETE FROM kb_jobs WHERE document_id=?", [id]);
        this.audit(
          ctx,
          "kb.document.deleted",
          [doc.id, doc.kb_id],
          this.catalog.kb(doc.kb_id)?.project_id ?? null,
          doc.path,
        );
      })
      .immediate();
    this.engine.idx.hideDocument(id);
  }

  listTrash(ctx: KbCallContext, kbId: string): KbTrashItem[] {
    this.requireEditable(ctx, this.kbOrThrow(kbId));
    return this.db
      .query<
        KbTrashItem,
        [number, string]
      >(`SELECT id,path,title,revision,deleted_at,deleted_by,purge_started_at,
      deleted_at + ? AS purge_after FROM kb_documents WHERE kb_id=? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC,id`)
      .all(KB_TRASH_RETENTION_MS, kbId);
  }

  private trashed(ctx: KbCallContext, id: string) {
    const row = this.db
      .query<
        { kb_id: string; path: string; deleted_at: number; purge_started_at: number | null },
        [string]
      >(
        "SELECT kb_id,path,deleted_at,purge_started_at FROM kb_documents WHERE id=? AND deleted_at IS NOT NULL",
      )
      .get(id);
    if (!row) throw new NotFoundError("Trashed document", id);
    const kb = this.kbOrThrow(row.kb_id);
    this.requireEditable(ctx, kb);
    return { ...row, project_id: kb.project_id };
  }

  undeleteDocument(ctx: KbCallContext, id: string) {
    this.db
      .transaction(() => {
        const row = this.trashed(ctx, id);
        if (row.purge_started_at !== null) throw new ConflictError("Purge has already started");
        this.db.run(
          "UPDATE kb_documents SET deleted_at=NULL, deleted_by=NULL,index_state='pending' WHERE id=?",
          [id],
        );
        const doc = this.docOrThrow(id);
        const parse =
          doc.origin !== "authored" &&
          (doc.parse_state === "pending" || doc.parse_state === "failed");
        this.catalog.enqueue(doc.kb_id, id, doc.revision, parse ? "parse" : "index", ulid());
        this.audit(ctx, "kb.document.undeleted", [id, row.kb_id], row.project_id, row.path);
      })
      .immediate();
    this.engine.kick();
    return toDoc(this.docOrThrow(id));
  }

  purgeDocument(ctx: KbCallContext, id: string, raw: unknown) {
    if (ctx.source !== "ui" || ctx.actor.session_id || ctx.actor.backend)
      throw new ForbiddenError("Purge requires the signed-in dashboard");
    const input = KbPurgeSchema.parse(raw);
    // Commit intent before touching either external store. A retry can safely
    // finish a partial purge, while restore must never expose a partial file set.
    const row = this.db
      .transaction(() => {
        const doc = this.trashed(ctx, id);
        if (input.confirm !== doc.path || input.deleted_at !== doc.deleted_at)
          throw new ConflictError("Confirm the current deleted path and deletion time");
        if (Date.now() < doc.deleted_at + KB_TRASH_RETENTION_MS)
          throw new ConflictError("Documents must remain in Trash for 30 days");
        if (doc.purge_started_at === null) {
          this.db.run("UPDATE kb_documents SET purge_started_at=? WHERE id=?", [Date.now(), id]);
          this.audit(ctx, "kb.document.purge_started", [id, doc.kb_id], doc.project_id);
        }
        return doc;
      })
      .immediate();
    this.engine.storage.removeDocument(row.kb_id, id);
    this.engine.idx.hideDocument(id);
    this.engine.idx.deleteDocument(id);
    this.db
      .transaction(() => {
        this.db.run("DELETE FROM kb_comments WHERE document_id=?", [id]);
        this.db.run("DELETE FROM kb_jobs WHERE document_id=?", [id]);
        this.usage.forgetDocument(id);
        this.db.run("DELETE FROM kb_documents WHERE id=? AND purge_started_at IS NOT NULL", [id]);
        resolveKbLinks(this.db, row.kb_id);
        this.audit(ctx, "kb.document.purged", [id, row.kb_id], row.project_id);
      })
      .immediate();
  }

  /** Applies one action to the displayed selection, keeping per-document revisions and errors. */
  bulk(ctx: KbCallContext, kbId: string, raw: KbBulkAction): KbBulkResult {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    const input = KbBulkActionSchema.parse(raw);
    const ids = [...new Set(input.ids)];
    const result: KbBulkResult = { updated: 0, removed: 0, failures: [] };
    for (const id of ids) {
      const doc = this.catalog.doc(id);
      if (!doc || doc.kb_id !== kbId) {
        result.failures.push({ id, error: "Document is not in this knowledge base" });
        continue;
      }
      try {
        if (input.action === "delete") {
          if (doc.origin === "external")
            throw new ValidationError(
              "This document is a copy from a registered folder; remove the folder instead",
            );
          this.deleteDocument(ctx, id);
          result.removed++;
          continue;
        }
        const labels = JSON.parse(doc.labels) as string[];
        if (input.action === "label") {
          if (!input.labels?.length) throw new ValidationError("Choose at least one label");
          this.updateDocument(ctx, id, {
            expected_revision: doc.revision,
            labels: [...labels, ...input.labels],
            note: "Labels added in bulk",
          });
        } else if (input.action === "unlabel") {
          if (!input.labels?.length) throw new ValidationError("Choose at least one label");
          const remove = new Set(input.labels);
          this.updateDocument(ctx, id, {
            expected_revision: doc.revision,
            labels: labels.filter((label) => !remove.has(label)),
            note: "Labels removed in bulk",
          });
        } else {
          const folder = (input.folder ?? "").replace(/^\/+|\/+$/g, "");
          if (folder.split("/").some((part) => !part || part === "." || part === ".."))
            throw new ValidationError("Use a relative folder path without . or .. segments");
          const name = doc.path.split("/").pop() ?? doc.path;
          const path = folder ? `${folder}/${name}` : name;
          this.updateDocument(ctx, id, {
            expected_revision: doc.revision,
            path,
            note: `Moved in bulk to ${folder || "the root"}`,
          });
        }
        result.updated++;
      } catch (err) {
        result.failures.push({ id, error: (err as Error).message });
      }
    }
    if (result.updated || result.removed)
      this.audit(
        ctx,
        `kb.documents.bulk.${input.action}`,
        [kbId, ...ids],
        kb.project_id,
        `${result.updated} updated, ${result.removed} removed`,
      );
    return result;
  }

  /** Rename, merge or delete one label across every document in the knowledge base. */
  manageLabel(ctx: KbCallContext, kbId: string, raw: KbLabelManage) {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    const input = KbLabelManageSchema.parse(raw);
    if (input.action !== "delete" && !input.to)
      throw new ValidationError("Rename and merge need a target label");
    const target = input.to ? normalizeLabels([input.to])[0] : undefined;
    const rows = (
      this.db
        .query(`SELECT ${DOC_COLUMNS} FROM kb_documents WHERE deleted_at IS NULL AND kb_id = ?`)
        .all(kbId) as DocRow[]
    ).filter((row) => (JSON.parse(row.labels) as string[]).includes(input.label));
    const result = { updated: 0, failures: [] as { id: string; error: string }[] };
    for (const row of rows) {
      try {
        const labels = (JSON.parse(row.labels) as string[]).filter((l) => l !== input.label);
        this.updateDocument(ctx, row.id, {
          expected_revision: row.revision,
          labels: target ? [...labels, target] : labels,
          note:
            input.action === "delete"
              ? `Label ${input.label} removed`
              : `Label ${input.label} → ${target}`,
        });
        result.updated++;
      } catch (err) {
        result.failures.push({ id: row.id, error: (err as Error).message });
      }
    }
    if (result.updated)
      this.audit(
        ctx,
        `kb.label.${input.action}`,
        [kbId],
        kb.project_id,
        `${input.label}${target ? ` → ${target}` : ""} on ${result.updated} documents`,
      );
    return result;
  }

  /** A same-origin image asset referenced by document Markdown; not a document of its own. */
  putAsset(ctx: KbCallContext, kbId: string, name: string, bytes: Uint8Array) {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    const ext = extname(name).slice(1).toLowerCase();
    if (!["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"].includes(ext))
      throw new ValidationError("Images must be PNG, JPEG, GIF, WebP, AVIF or SVG");
    if (!bytes.byteLength) throw new ValidationError("Image is empty");
    if (bytes.byteLength > 10 * 1024 * 1024)
      throw new ValidationError("Images are limited to 10 MB");
    const asset = this.engine.storage.putAsset(kbId, name, bytes);
    return { ...asset, name, size_bytes: bytes.byteLength };
  }

  readAsset(kbId: string, file: string): { bytes: Buffer; media_type: string } {
    this.kbOrThrow(kbId);
    const bytes = this.engine.storage.readAsset(kbId, file);
    const ext = extname(file).slice(1).toLowerCase();
    const media =
      ext === "svg"
        ? "image/svg+xml"
        : ext === "jpg" || ext === "jpeg"
          ? "image/jpeg"
          : ext === "avif"
            ? "image/avif"
            : ext === "webp"
              ? "image/webp"
              : ext === "gif"
                ? "image/gif"
                : "image/png";
    return { bytes, media_type: media };
  }

  /** A conformant OKF v0.3 bundle: concepts, folder indexes, root index and log. */
  exportOkf(kbId: string, ctx?: KbCallContext) {
    const kb = this.kbOrThrow(kbId);
    const rows = this.readableRows(kbId, ctx);
    const visibleIds = new Set(rows.map((d) => d.id));
    const docs: OkfDocument[] = rows.map((row) => ({
      path: row.path,
      title: row.title,
      description: row.description,
      labels: JSON.parse(row.labels) as string[],
      content: documentText(this.engine, row)?.markdown ?? row.content ?? "",
    }));
    const log = (
      this.db
        .query(
          `SELECT d.id,d.title, r.revision, r.created_at, r.actor FROM kb_document_revisions r
           JOIN kb_documents d ON d.id = r.document_id WHERE d.kb_id = ? AND d.deleted_at IS NULL
           ORDER BY r.created_at DESC LIMIT 200`,
        )
        .all(kbId) as {
        id: string;
        title: string;
        revision: number;
        created_at: number;
        actor: string;
      }[]
    )
      .filter((r) => visibleIds.has(r.id))
      .map(
        (r) =>
          `${new Date(r.created_at).toISOString().slice(0, 10)} · ${r.title} · revision ${r.revision} · ${r.actor}`,
      );
    const files = buildOkfBundle(docs, log, kb.name);
    const zip = zipSync(
      Object.fromEntries(files.map((file) => [file.path, strToU8(file.content)])),
      { level: 6 },
    );
    const filename = `${slugify(kb.name) || "knowledge"}-okf.zip`;
    return { filename, bytes: zip, files: files.length };
  }

  /** Open comments on a removed document move to the KB, so the digest still sees them. */
  private removeDocumentRecord(doc: DocRow, relink = true) {
    this.db.transaction(() => {
      this.db.run("DELETE FROM kb_jobs WHERE document_id = ?", [doc.id]);
      this.db.run("DELETE FROM kb_documents WHERE id = ?", [doc.id]);
      this.db.run(
        `UPDATE kb_comments SET document_id = NULL, updated_at = ?,
           body = body || char(10) || char(10) || '(Was on the deleted document "' || ? || '".)'
         WHERE document_id = ? AND status = 'open'`,
        [Date.now(), doc.title, doc.id],
      );
    })();
    this.usage.forgetDocument(doc.id);
    this.engine.idx.deleteDocument(doc.id);
    this.engine.storage.removeDocument(doc.kb_id, doc.id);
    if (relink) resolveKbLinks(this.db, doc.kb_id);
  }

  /**
   * Changes part of an authored document: exact text replacements and line-range replacements,
   * all against `expected_revision`, saved as one new revision.
   */
  editDocument(ctx: KbCallContext, id: string, raw: KbDocumentEdit): KbDocumentEditResult {
    const input = KbDocumentEditSchema.parse(raw);
    const cur = this.docOrThrow(id);
    this.requireEditable(ctx, this.kbOrThrow(cur.kb_id));
    if (!isEditable(cur))
      throw new ValidationError(
        "This document's content comes from a file; replace the file instead",
      );
    if (input.expected_revision !== cur.revision)
      throw new ConflictError(
        `Document changed: you read revision ${input.expected_revision}, current is ${cur.revision}. Read it again and redo the edit.`,
      );
    const { text, changed } = applyEdits(cur.content ?? "", input.edits);
    const document = this.updateDocument(ctx, id, {
      expected_revision: cur.revision,
      content: text,
      note: input.note,
    });
    return { document, changed: document.revision === cur.revision ? [] : changed };
  }

  /** Lines of a document's text with their numbers, so a long document can be read in parts. */
  readLines(ctx: KbCallContext, id: string, startLine = 1, endLine?: number) {
    const doc = this.docOrThrow(id);
    const text = isEditable(doc)
      ? (doc.content ?? "")
      : (documentText(this.engine, doc)?.markdown ?? "");
    this.usage.record(ctx, "fetch", [target(doc)]);
    return { ...toDoc(doc), ...numberedLines(text, startLine, endLine) };
  }

  /** Brings back a past revision's title, labels and content as a new revision. */
  restoreRevision(
    ctx: KbCallContext,
    id: string,
    revision: number,
    expectedRevision: number,
    note?: string,
  ): KbDocument {
    const cur = this.docOrThrow(id);
    if (!isEditable(cur))
      throw new ValidationError("Only authored documents can be restored to a past revision");
    const rev = this.catalog.revision(id, revision);
    if (!rev) throw new NotFoundError("Revision", `${id}@${revision}`);
    return this.updateDocument(ctx, id, {
      expected_revision: expectedRevision,
      title: rev.title,
      labels: JSON.parse(rev.labels) as string[],
      content: rev.content ?? "",
      note: note ?? `Restored revision ${revision}`,
    });
  }

  // --- Comments ------------------------------------------------------------------------------

  private commentOrThrow(id: string): CommentRow {
    const row = this.db
      .query(
        `SELECT c.*, d.title AS document_title FROM kb_comments c
         LEFT JOIN kb_documents d ON d.id = c.document_id WHERE c.id = ? AND d.deleted_at IS NULL`,
      )
      .get(id) as CommentRow | null;
    if (!row) throw new NotFoundError("Comment", id);
    return row;
  }

  /** Anyone who can read a KB may comment on it; the digest (or a person) closes comments. */
  addComment(ctx: KbCallContext, kbId: string, raw: KbCommentCreate): KbComment {
    const kb = this.kbOrThrow(kbId);
    const input = KbCommentCreateSchema.parse(raw);
    const documentId = input.document_id ?? null;
    if (documentId && this.docOrThrow(documentId).kb_id !== kbId)
      throw new ValidationError("The document is in a different knowledge base");
    const id = ulid();
    const now = Date.now();
    this.db.run(
      `INSERT INTO kb_comments (id, kb_id, document_id, body, author, source, session_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      [
        id,
        kbId,
        documentId,
        input.body,
        actorName(ctx),
        ctx.source,
        ctx.actor.session_id ?? null,
        now,
        now,
      ],
    );
    this.audit(ctx, "kb.comment.added", [id, kbId], kb.project_id, input.body.slice(0, 200));
    return this.comment(id);
  }

  comment(id: string): KbComment {
    return toComment(this.commentOrThrow(id));
  }

  listComments(
    kbId: string,
    filter: {
      document_id?: string | undefined;
      status?: KbCommentStatus | undefined;
      limit?: number | undefined;
    } = {},
  ): KbComment[] {
    this.kbOrThrow(kbId);
    const where = ["c.kb_id = ?", "d.deleted_at IS NULL"];
    const params: (string | number)[] = [kbId];
    if (filter.document_id) {
      where.push("c.document_id = ?");
      params.push(filter.document_id);
    }
    if (filter.status) {
      where.push("c.status = ?");
      params.push(filter.status);
    }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), MAX_COMMENTS);
    return (
      this.db
        .query(
          `SELECT c.*, d.title AS document_title FROM kb_comments c
           LEFT JOIN kb_documents d ON d.id = c.document_id
           WHERE ${where.join(" AND ")} ORDER BY c.status = 'open' DESC, c.created_at DESC, c.rowid DESC LIMIT ?`,
        )
        .all(...params, limit) as CommentRow[]
    ).map(toComment);
  }

  commentCounts(kbId: string, documentId?: string): KbCommentCounts {
    this.kbOrThrow(kbId);
    const rows = this.db
      .query(
        `SELECT status, COUNT(*) AS n FROM kb_comments
         WHERE kb_id = ? AND NOT EXISTS (SELECT 1 FROM kb_documents d WHERE d.id = kb_comments.document_id AND d.deleted_at IS NOT NULL)${documentId ? " AND document_id = ?" : ""} GROUP BY status`,
      )
      .all(...(documentId ? [kbId, documentId] : [kbId])) as {
      status: KbCommentStatus;
      n: number;
    }[];
    const counts: KbCommentCounts = { open: 0, resolved: 0, dismissed: 0 };
    for (const r of rows) counts[r.status] = r.n;
    return counts;
  }

  /** Resolving or dismissing is a maintainer action, so it follows `editable_by`. */
  closeComment(ctx: KbCallContext, id: string, raw: KbCommentClose): KbComment {
    const input = KbCommentCloseSchema.parse(raw);
    const row = this.commentOrThrow(id);
    const kb = this.kbOrThrow(row.kb_id);
    this.requireEditable(ctx, kb);
    if (row.status !== "open")
      throw new ConflictError(`Comment is already ${row.status}; reopen it first`);
    const now = Date.now();
    this.db.run(
      "UPDATE kb_comments SET status = ?, reply = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE id = ?",
      [input.status, input.reply, actorName(ctx), now, now, id],
    );
    this.audit(ctx, `kb.comment.${input.status}`, [id, row.kb_id], kb.project_id, input.reply);
    return this.comment(id);
  }

  reopenComment(ctx: KbCallContext, id: string): KbComment {
    const row = this.commentOrThrow(id);
    const kb = this.kbOrThrow(row.kb_id);
    this.requireEditable(ctx, kb);
    if (row.status === "open") return toComment(row);
    this.db.run(
      "UPDATE kb_comments SET status = 'open', reply = NULL, resolved_by = NULL, resolved_at = NULL, updated_at = ? WHERE id = ?",
      [Date.now(), id],
    );
    this.audit(ctx, "kb.comment.reopened", [id, row.kb_id], kb.project_id);
    return this.comment(id);
  }

  // --- Digests -------------------------------------------------------------------------------

  digestTemplate(): string {
    return KB_DIGEST_TEMPLATE;
  }

  getDigest(kbId: string): KbDigest | null {
    this.kbOrThrow(kbId);
    const row = this.db
      .query(
        `SELECT d.*, j.trigger_type, j.cron_expr, j.enabled, j.timeout_secs
         FROM kb_digests d JOIN jobs j ON j.id = d.job_id WHERE d.kb_id = ?`,
      )
      .get(kbId) as DigestJoin | null;
    if (!row) return null;
    const cron = row.trigger_type === "cron" ? row.cron_expr : null;
    return {
      kb_id: row.kb_id,
      instructions: row.instructions,
      backend: row.backend,
      job_id: row.job_id,
      schedule: cron ? { type: "cron", cron } : { type: "manual" },
      min_items: row.min_items,
      max_age_minutes: row.max_age_minutes,
      enabled: Boolean(row.enabled),
      timeout_secs: row.timeout_secs,
      last_success_at: row.last_success_at,
      last_run:
        row.last_status && row.last_run_at
          ? {
              status: row.last_status as KbDigestRunStatus,
              at: row.last_run_at,
              note: row.last_note,
              session_id: row.last_session_id,
            }
          : null,
      next_run_at: cron && row.enabled ? nextCronRun(cron) : null,
      open_comments: this.digests.openCommentCount(kbId),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /**
   * Creates or changes a KB's digest and its job. The digest agent writes through MCP, so the KB's
   * `editable_by` must include mcp.
   */
  setDigest(ctx: KbCallContext, kbId: string, raw: KbDigestSet): KbDigest {
    const input = KbDigestSetSchema.parse(raw);
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    if (!toKb(kb).editable_by.includes("mcp"))
      throw new ValidationError(
        `A digest writes through MCP; allow mcp in "${kb.name}" editable_by first`,
      );
    if (input.schedule?.type === "cron") assertCron(input.schedule.cron);
    const existing = this.getDigest(kbId);
    const schedule: KbDigestSchedule = input.schedule ??
      existing?.schedule ?? { type: "cron", cron: KB_DIGEST_DEFAULT_CRON };
    const enabled = input.enabled ?? existing?.enabled ?? false;
    const backend = input.backend ?? existing?.backend ?? this.defaultBackend();
    const timeout = input.timeout_secs ?? existing?.timeout_secs ?? DIGEST_TIMEOUT_SECS;
    const cron = schedule.type === "cron" ? schedule.cron : null;
    const now = Date.now();
    const nowSecs = Math.floor(now / 1000);
    const jobId = existing?.job_id ?? ulid();
    const project = kb.project_id
      ? this.db
          .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=?")
          .get(kb.project_id)?.name
      : undefined;
    this.db.transaction(() => {
      if (existing) {
        this.db.run(
          "UPDATE jobs SET trigger_type = ?, cron_expr = ?, enabled = ?, timeout_secs = ?, project_id = ?, updated_at = ? WHERE id = ?",
          [schedule.type, cron, enabled ? 1 : 0, timeout, kb.project_id, nowSecs, jobId],
        );
        this.db.run(
          "UPDATE kb_digests SET instructions = ?, backend = ?, min_items = ?, max_age_minutes = ?, updated_at = ? WHERE kb_id = ?",
          [
            input.instructions ?? existing.instructions,
            backend,
            input.min_items ?? existing.min_items,
            input.max_age_minutes ?? existing.max_age_minutes,
            now,
            kbId,
          ],
        );
      } else {
        this.db.run(
          `INSERT INTO jobs (id, name, description, command, inject_context, trigger_type, cron_expr, timeout_secs, overlap, enabled, project_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'skip', ?, ?, ?, ?)`,
          [
            jobId,
            kbDigestJobName(kbId, project),
            `Digest for knowledge base "${kb.name}"${project ? ` in ${project}` : ""}`,
            kbDigestCommand(kbId),
            schedule.type,
            cron,
            timeout,
            enabled ? 1 : 0,
            kb.project_id,
            nowSecs,
            nowSecs,
          ],
        );
        this.db.run(
          `INSERT INTO kb_digests (kb_id, instructions, backend, job_id, min_items, max_age_minutes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            kbId,
            input.instructions ?? KB_DIGEST_TEMPLATE,
            backend,
            jobId,
            input.min_items ?? 1,
            input.max_age_minutes ?? 1440,
            now,
            now,
          ],
        );
      }
      this.audit(
        ctx,
        "kb.digest.set",
        [kbId, jobId],
        kb.project_id,
        Object.keys(input).join(", ") || "defaults",
      );
    })();
    this.jobHooks?.sync(jobId);
    return this.getDigest(kbId) as KbDigest;
  }

  deleteDigest(ctx: KbCallContext, kbId: string, opts: KbDeleteOptions = {}) {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    this.requireConfirm(ctx, kb, opts);
    const row = this.digests.row(kbId);
    if (!row) throw new NotFoundError("Digest", kbId);
    this.db.transaction(() => {
      this.db.run("DELETE FROM kb_digests WHERE kb_id = ?", [kbId]);
      deleteJob(row.job_id, this.db);
      this.audit(ctx, "kb.digest.deleted", [kbId, row.job_id], kb.project_id);
    })();
    this.jobHooks?.sync(row.job_id);
  }

  /** Starts the digest now, even when nothing new happened since the last run. */
  async runDigest(ctx: KbCallContext, kbId: string): Promise<{ run_id: string }> {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    const row = this.digests.row(kbId);
    if (!row) throw new NotFoundError("Digest", kbId);
    if (!this.jobHooks)
      throw new ValidationError("Digest runs start in the ORC daemon; call the ORC API");
    const runId = await this.jobHooks.run(row.job_id, ctx.source);
    this.audit(ctx, "kb.digest.started", [kbId, runId], kb.project_id);
    return { run_id: runId };
  }

  digestRuns(kbId: string, limit = 20): KbDigestRun[] {
    this.kbOrThrow(kbId);
    const row = this.digests.row(kbId);
    if (!row) throw new NotFoundError("Digest", kbId);
    return this.db
      .query(
        `SELECT r.id AS run_id, r.status, r.trigger_by, r.started_at * 1000 AS started_at, r.ended_at * 1000 AS ended_at,
           r.stdout AS summary, r.error_msg AS error,
           (SELECT s.id FROM sessions s WHERE s.job_run_id = r.id ORDER BY s.created_at DESC LIMIT 1) AS session_id
         FROM job_runs r WHERE r.job_id = ? ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
      )
      .all(row.job_id, Math.min(Math.max(limit, 1), 100)) as KbDigestRun[];
  }

  setProjectLearnings(ctx: KbCallContext, projectId: string, enabled: boolean) {
    if (enabled) return this.enableLearnings(ctx, projectId);
    const current = projectLearnings(this.db, projectId);
    if (current?.enabled) this.setDigest(ctx, current.id, { enabled: false });
  }

  enableLearnings(ctx: KbCallContext, projectId: string): KnowledgeBase {
    const project = this.db
      .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id=? AND status='active'")
      .get(projectId);
    if (!project) throw new NotFoundError("Active project", projectId);
    return this.db
      .transaction(() => {
        const row = projectLearnings(this.db, projectId);
        const kb = row
          ? this.getKb(row.id)
          : this.createKb(ctx, {
              name: learningsName(project.name),
              description: LEARNINGS_DESCRIPTION,
              project_id: projectId,
            });
        this.requireEditable(ctx, this.kbOrThrow(kb.id));
        const now = Date.now();
        this.db.run(
          `INSERT INTO kb_starters (scope_key,kb_id,created_at,opted_in_at) VALUES (?,?,?,?)
        ON CONFLICT(scope_key) DO UPDATE SET kb_id=excluded.kb_id, opted_in_at=excluded.opted_in_at`,
          [projectId, kb.id, now, now],
        );
        if (!this.getDigest(kb.id)?.enabled) this.setDigest(ctx, kb.id, { enabled: true });
        return kb;
      })
      .immediate();
  }

  /**
   * Intake for a file. Markdown/text becomes an authored (editable) document; other formats keep
   * their immutable original and are parsed in the background.
   */
  upload(ctx: KbCallContext, kbId: string, raw: UploadInput): KbDocument {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    // Same bounds as typed documents for the metadata that arrives beside the file.
    const meta = UploadMetaSchema.parse({
      title: raw.title,
      path: raw.path,
      description: raw.description,
      labels: raw.labels,
      note: raw.note,
    });
    const input: UploadInput = { ...raw, ...meta };
    // Only the base name, without characters that are invalid in a KB path.
    const name =
      input.name
        .split(/[\\/]/)
        .pop()
        // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters
        ?.replace(/[:\u0000-\u001f]/g, "-")
        .trim() ?? "";
    const ext = extname(name).slice(1).toLowerCase();
    if (!name || !ext) throw new ValidationError("File name needs an extension");
    if (!KB_UPLOAD_FORMATS.includes(ext))
      throw new ValidationError(
        `.${ext} files are not supported. Supported: ${KB_UPLOAD_FORMATS.join(", ")}`,
      );
    const limit = this.cfg().max_upload_bytes;
    if (input.bytes.byteLength > limit)
      throw new ValidationError(
        `File is larger than the ${Math.round(limit / 1048576)} MB upload limit`,
      );
    if (!input.bytes.byteLength) throw new ValidationError("File is empty");
    const labels = normalizeLabels(input.labels ?? []);

    if (ext === "md" || ext === "markdown" || ext === "txt") {
      const text = decodeUtf8(input.bytes);
      if (text === null) throw new ValidationError("Text files must be UTF-8");
      const stem = name.replace(/\.[^.]+$/, "");
      const content = text;
      if (input.document_id) {
        const cur = this.docOrThrow(input.document_id);
        return this.updateDocument(ctx, cur.id, {
          expected_revision: input.expected_revision ?? 0,
          content,
          ...(input.title ? { title: input.title } : {}),
          ...(input.labels ? { labels } : {}),
          note: input.note ?? `Replaced from ${name}`,
        });
      }
      const path = input.path ?? this.freePath(kbId, `${ext === "txt" ? slugify(stem) : stem}.md`);
      const okf = withOkfDefaults(
        text,
        { title: input.title, description: input.description, labels },
        firstHeading(stripFrontmatter(text)) ?? stem,
      );
      return this.createDocument(
        ctx,
        kbId,
        {
          title: okf.title,
          path,
          labels: okf.labels,
          content,
          ...(okf.description ? { description: okf.description } : {}),
        },
        input.note ?? `Uploaded ${name}`,
      );
    }

    const hash = sha256(input.bytes);
    const now = Date.now();
    if (input.document_id) {
      const cur = this.docOrThrow(input.document_id);
      if (cur.kb_id !== kbId || cur.origin !== "upload")
        throw new ValidationError("Only uploaded files can be replaced");
      if (cur.source_url)
        throw new ValidationError(
          "This document follows a URL; refetch it instead of replacing the file",
        );
      if (input.expected_revision !== cur.revision)
        throw new ConflictError(
          `Document is at revision ${cur.revision}; reload before replacing the file`,
        );
      if (cur.content_hash === hash) return toDoc(cur);
      const revision = cur.revision + 1;
      const rel = this.engine.storage.putOriginal(kbId, cur.id, revision, ext, input.bytes);
      const next: DocRow = {
        ...cur,
        revision,
        content_hash: hash,
        size_bytes: input.bytes.byteLength,
        original_name: name,
        media_type: mediaTypeOf(name),
        title: input.title ?? cur.title,
        labels: input.labels ? JSON.stringify(labels) : cur.labels,
        parse_state: "pending",
        index_state: "pending",
        warnings: "[]",
        updated_at: now,
        updated_by: actorName(ctx),
      };
      this.db.transaction(() => {
        const res = this.db.run(
          `UPDATE kb_documents SET revision = ?, content_hash = ?, size_bytes = ?, original_name = ?, media_type = ?,
             title = ?, labels = ?, parse_state = 'pending', index_state = 'pending', warnings = '[]', updated_at = ?, updated_by = ?
           WHERE id = ? AND revision = ?`,
          [
            revision,
            hash,
            next.size_bytes,
            name,
            next.media_type,
            next.title,
            next.labels,
            now,
            next.updated_by,
            cur.id,
            cur.revision,
          ],
        );
        if (!res.changes)
          throw new ConflictError("Document changed concurrently. Reload and retry.");
        this.insertRevision(next, ctx, input.note ?? `Replaced with ${name}`, rel);
        this.catalog.enqueue(kbId, cur.id, revision, "parse", ulid());
        this.markDependentsStale(cur.id);
      })();
      this.afterWrite(next);
      return toDoc(next);
    }

    const id = ulid();
    const path = input.path ?? this.freePath(kbId, name);
    if (input.path) this.assertPathFree(kbId, path);
    // Immutable bytes are published before the catalog references them.
    const rel = this.engine.storage.putOriginal(kbId, id, 1, ext, input.bytes);
    const doc: DocRow = {
      id,
      kb_id: kbId,
      title: input.title ?? uploadTitle(name, ext, input.bytes),
      description: input.description ?? "",
      path,
      labels: JSON.stringify(labels),
      origin: "upload",
      media_type: mediaTypeOf(name),
      original_name: name,
      size_bytes: input.bytes.byteLength,
      content_hash: hash,
      revision: 1,
      content: null,
      source_id: null,
      external_path: null,
      folder_detached: 0,
      source_url: null,
      fetched_at: null,
      parse_state: "pending",
      index_state: "pending",
      parser_id: null,
      parser_version: null,
      parser_options_hash: null,
      warnings: "[]",
      derived_from: "[]",
      stale: 0,
      created_at: now,
      updated_at: now,
      updated_by: actorName(ctx),
    };
    this.db.transaction(() => {
      this.insertDocument(doc);
      this.insertRevision(doc, ctx, input.note ?? `Uploaded ${name}`, rel);
      this.catalog.enqueue(kbId, id, 1, "parse", ulid());
    })();
    this.afterWrite(doc);
    return toDoc(doc);
  }

  /** Re-extracts a file with the currently selected parser (after installing Docling, say). */
  reparse(ctx: KbCallContext, id: string): KbDocument {
    const doc = this.docOrThrow(id);
    this.requireEditable(ctx, this.kbOrThrow(doc.kb_id));
    if (
      doc.origin === "authored" ||
      (doc.origin === "external" && doc.media_type === "text/markdown")
    ) {
      this.catalog.enqueue(doc.kb_id, id, doc.revision, "index", ulid());
    } else {
      this.db.run(
        "UPDATE kb_documents SET parse_state = 'pending', index_state = 'pending', warnings = '[]' WHERE id = ?",
        [id],
      );
      this.catalog.enqueue(doc.kb_id, id, doc.revision, "parse", ulid());
    }
    this.engine.kick();
    return toDoc(this.docOrThrow(id));
  }

  // --- URL sources -------------------------------------------------------------------------------

  /** Fetches a web page into the KB as an immutable cited source; a known URL is refetched instead. */
  async addUrl(ctx: KbCallContext, kbId: string, raw: KbUrlAdd): Promise<KbDocument> {
    const kb = this.kbOrThrow(kbId);
    this.requireEditable(ctx, kb);
    const input = KbUrlAddSchema.parse(raw);
    const url = normalizeUrl(input.url);
    const findSource = () =>
      this.db
        .query(`SELECT ${DOC_COLUMNS} FROM kb_documents WHERE kb_id = ? AND source_url = ?`)
        .get(kbId, url) as DocRow | null;
    const existing = findSource();
    if (existing) return this.refetchUrl(ctx, existing.id);
    const meta = UploadMetaSchema.parse({
      title: input.title,
      path: input.path,
      description: input.description,
      labels: input.labels,
      note: input.note,
    });
    const { bytes, ext, name, finalUrl } = await this.fetchUrlSource(ctx, kbId, url, null);
    this.requireEditable(ctx, this.kbOrThrow(kbId));
    const hash = sha256(bytes);
    const concurrent = findSource();
    if (concurrent) {
      if (concurrent.content_hash === hash) return toDoc(this.docOrThrow(concurrent.id));
      throw new ConflictError(
        "URL added concurrently with different content. Refetch to update it.",
      );
    }
    const labels = normalizeLabels(meta.labels ?? []);
    const title = meta.title ?? uploadTitle(name, ext, bytes);
    const path = meta.path ?? this.freePath(kbId, name);
    if (meta.path) this.assertPathFree(kbId, path);
    const now = Date.now();
    const id = ulid();
    const rel = this.engine.storage.putOriginal(kbId, id, 1, ext, bytes);
    const doc: DocRow = {
      id,
      kb_id: kbId,
      title,
      description: meta.description ?? "",
      path,
      labels: JSON.stringify(labels),
      origin: "upload",
      media_type: mediaTypeOf(name),
      original_name: name,
      size_bytes: bytes.byteLength,
      content_hash: hash,
      revision: 1,
      content: null,
      source_id: null,
      external_path: null,
      folder_detached: 0,
      source_url: url,
      fetched_at: now,
      parse_state: "pending",
      index_state: "pending",
      parser_id: null,
      parser_version: null,
      parser_options_hash: null,
      warnings: "[]",
      derived_from: "[]",
      stale: 0,
      created_at: now,
      updated_at: now,
      updated_by: actorName(ctx),
    };
    const note = finalUrl !== url ? `Fetched ${url} (redirected to ${finalUrl})` : `Fetched ${url}`;
    this.db.transaction(() => {
      this.insertDocument(doc);
      this.insertRevision(doc, ctx, meta.note ?? note, rel);
      this.catalog.enqueue(kbId, id, 1, "parse", ulid());
    })();
    this.afterWrite(doc);
    return toDoc(doc);
  }

  /** Fetches a URL source again: a changed page becomes a new revision; failures leave a comment. */
  async refetchUrl(ctx: KbCallContext, id: string): Promise<KbDocument> {
    const initial = this.docOrThrow(id);
    this.requireEditable(ctx, this.kbOrThrow(initial.kb_id));
    if (!initial.source_url)
      throw new ValidationError(
        "This document was not added from a URL; there is nothing to refetch",
      );
    const url = initial.source_url;
    const { bytes, ext, name, finalUrl } = await this.fetchUrlSource(ctx, initial.kb_id, url, id);
    const cur = this.docOrThrow(id);
    this.requireEditable(ctx, this.kbOrThrow(cur.kb_id));
    if (cur.kb_id !== initial.kb_id) throw new ConflictError("URL source moved. Reload and retry.");
    const hash = sha256(bytes);
    const now = Date.now();
    if (hash === cur.content_hash) {
      this.db.run("UPDATE kb_documents SET fetched_at = ? WHERE id = ?", [now, id]);
      return toDoc({ ...cur, fetched_at: now });
    }
    if (cur.revision !== initial.revision)
      throw new ConflictError("Document changed concurrently. Reload and retry.");
    const revision = cur.revision + 1;
    const rel = this.engine.storage.putOriginal(cur.kb_id, id, revision, ext, bytes);
    const next: DocRow = {
      ...cur,
      revision,
      content_hash: hash,
      size_bytes: bytes.byteLength,
      original_name: name,
      media_type: mediaTypeOf(name),
      fetched_at: now,
      parse_state: "pending",
      index_state: "pending",
      warnings: "[]",
      updated_at: now,
      updated_by: actorName(ctx),
    };
    const note =
      finalUrl !== url ? `Refetched ${url} (redirected to ${finalUrl})` : `Refetched ${url}`;
    this.db.transaction(() => {
      const res = this.db.run(
        `UPDATE kb_documents SET revision = ?, content_hash = ?, size_bytes = ?, original_name = ?, media_type = ?,
           fetched_at = ?, parse_state = 'pending', index_state = 'pending', warnings = '[]', updated_at = ?, updated_by = ?
         WHERE id = ? AND revision = ?`,
        [
          revision,
          hash,
          next.size_bytes,
          name,
          next.media_type,
          now,
          now,
          next.updated_by,
          id,
          cur.revision,
        ],
      );
      if (!res.changes) throw new ConflictError("Document changed concurrently. Reload and retry.");
      this.insertRevision(next, ctx, note, rel);
      this.catalog.enqueue(cur.kb_id, id, revision, "parse", ulid());
      this.markDependentsStale(id);
    })();
    this.afterWrite(next);
    return toDoc(next);
  }

  /** Fetch plus format/size validation shared by add and refetch; failures leave a KB comment. */
  private async fetchUrlSource(
    ctx: KbCallContext,
    kbId: string,
    url: string,
    documentId: string | null,
  ): Promise<{ bytes: Uint8Array; ext: string; name: string; finalUrl: string }> {
    try {
      const fetched = await fetchUrlBytes(url, { maxBytes: this.cfg().max_upload_bytes });
      const ext = urlExtension(url, fetched.contentType);
      if (!ext || !KB_UPLOAD_FORMATS.includes(ext))
        throw new ValidationError(
          `Unsupported content type "${fetched.contentType || "unknown"}" at ${url}; supported formats: ${KB_UPLOAD_FORMATS.join(", ")}`,
        );
      if (!fetched.bytes.byteLength) throw new ValidationError(`The page is empty: ${url}`);
      return {
        bytes: fetched.bytes,
        ext,
        name: urlFileName(url, ext),
        finalUrl: fetched.finalUrl,
      };
    } catch (e) {
      this.addComment(ctx, kbId, {
        ...(documentId ? { document_id: documentId } : {}),
        body: `Could not fetch the URL source ${url}: ${(e as Error).message}`,
      });
      throw e;
    }
  }

  // --- Search --------------------------------------------------------------------------------

  async search(ctx: KbCallContext, req: KbSearchRequest): Promise<KbSearchResult> {
    const result = await this.searcher.search(req, ctx.project_ids ?? ctx.project_id, (id, rev) =>
      this.visible(ctx, id, rev),
    );
    this.usage.record(
      ctx,
      "search_hit",
      result.hits.map((h) => ({
        document_id: h.document_id,
        kb_id: h.kb_id,
        revision: h.revision,
      })),
    );
    return result;
  }

  async evidence(ctx: KbCallContext, req: KbEvidenceRequest): Promise<KbEvidencePack> {
    const pack = await this.searcher.evidence(req, ctx.project_ids ?? ctx.project_id, (id, rev) =>
      this.visible(ctx, id, rev),
    );
    const kbOf = new Map<string, string>();
    for (const i of pack.items)
      if (!kbOf.has(i.document_id))
        kbOf.set(i.document_id, this.catalog.doc(i.document_id)?.kb_id ?? "");
    this.usage.record(
      ctx,
      "cited",
      pack.items.map((i) => ({
        document_id: i.document_id,
        kb_id: kbOf.get(i.document_id) ?? "",
        revision: i.revision,
      })),
    );
    return pack;
  }

  // --- Usage ---------------------------------------------------------------------------------

  documentUsage(id: string): KbUsageStats {
    this.docOrThrow(id);
    return this.usage.stats({ document_id: id });
  }

  kbUsage(id: string): KbUsageStats {
    this.kbOrThrow(id);
    return this.usage.stats({ kb_id: id });
  }

  // --- Status, parsers, maintenance ----------------------------------------------------------

  status(): KbStatus {
    const count = (sql: string) => (this.db.query(sql).get() as { n: number }).n;
    const jobs = this.db
      .query("SELECT status, count(*) AS n FROM kb_jobs GROUP BY status")
      .all() as {
      status: string;
      n: number;
    }[];
    const job = (s: string) => jobs.find((j) => j.status === s)?.n ?? 0;
    const cfg = this.cfg();
    const embedder = this.engine.embedder();
    const pending = embedder ? this.engine.idx.pendingEmbeddingCount(embedder.profile) : 0;
    const embedding: KbStatus["embedding"] = {
      provider: cfg.embedding.provider,
      model: embedder?.model ?? null,
      dimensions:
        cfg.embedding.dimensions ??
        (embedder ? this.engine.idx.vectorDimensions(embedder.profile) : null),
      vector_backend: embedder ? this.engine.idx.backend : null,
      ready: !!embedder && pending === 0,
      pending_chunks: pending,
    };
    const failedEmbed = this.db
      .query(
        "SELECT error FROM kb_jobs WHERE kind = 'embed' AND status = 'failed' ORDER BY updated_at DESC LIMIT 1",
      )
      .get() as { error: string | null } | null;
    const detail = [
      failedEmbed?.error ? `Last embedding error: ${failedEmbed.error}` : "",
      this.engine.idx.backendDetail && embedder && this.engine.idx.backend === "exact-scan"
        ? this.engine.idx.backendDetail
        : "",
    ]
      .filter(Boolean)
      .join("; ");
    if (detail) embedding.detail = detail;
    return {
      root: this.engine.storage.root,
      knowledge_bases: count("SELECT count(*) AS n FROM knowledge_bases"),
      documents: count("SELECT count(*) AS n FROM kb_documents WHERE deleted_at IS NULL"),
      chunks: this.engine.idx.chunkCount(),
      jobs: { queued: job("queued"), running: job("running"), failed: job("failed") },
      embedding,
      parsers: this.parsers(),
    };
  }

  parsers() {
    const list = listParsers(this.engine.storage.root, this.cfg());
    const docling = list.find((p) => p.id === "docling");
    if (docling && this.docling.state !== "idle")
      docling.detail =
        this.docling.state === "installing"
          ? `Installing: ${this.docling.step ?? ""}`
          : (this.docling.error ?? "Install failed");
    return list;
  }

  /** Starts the optional Docling install in the background; progress is in `docling`. */
  installDocling(ctx: KbCallContext) {
    this.requireManager(ctx, "install parsers");
    if (this.docling.state === "installing") return this.docling;
    Object.assign(this.docling, {
      state: "installing",
      log: [],
      error: undefined,
      step: "Starting",
      started_at: Date.now(),
    });
    installDocling(this.engine.storage.root, this.docling)
      .then(() => {
        this.docling.state = "idle";
        this.requeueParserFailures();
      })
      .catch((err: Error) => {
        this.docling.state = "failed";
        this.docling.error = err.message.slice(0, 1000);
      })
      .finally(() => changes.publish("knowledge"));
    return this.docling;
  }

  uninstallDocling(ctx: KbCallContext) {
    this.requireManager(ctx, "remove parsers");
    if (this.docling.state === "installing") throw new ConflictError("Docling is being installed");
    uninstallDocling(this.engine.storage.root);
    Object.assign(this.docling, { state: "idle", log: [], error: undefined, step: undefined });
  }

  /** After a parser becomes available, files that failed only for lack of it are retried. */
  private requeueParserFailures() {
    if (!readDoclingManifest(this.engine.storage.root)) return;
    const rows = this.db
      .query(
        `SELECT d.id, d.kb_id, d.revision FROM kb_documents d JOIN kb_jobs j
           ON j.document_id = d.id AND j.revision = d.revision AND j.kind = 'parse' AND j.status = 'failed'
         WHERE j.error LIKE '%Docling%'`,
      )
      .all() as { id: string; kb_id: string; revision: number }[];
    for (const r of rows) {
      this.db.run(
        "UPDATE kb_documents SET parse_state = 'pending', index_state = 'pending', warnings = '[]' WHERE id = ?",
        [r.id],
      );
      this.catalog.enqueue(r.kb_id, r.id, r.revision, "parse", ulid());
    }
    if (rows.length) this.engine.kick();
  }

  /**
   * Repairs derived state without reprocessing everything: missing index rows (index.db lost or
   * schema bumped), missing vectors for the active embedding profile, missing projections.
   */
  reconcile() {
    const counts = this.engine.idx.documentChunkCounts();
    const revisions = this.engine.idx.documentRevisions();
    const embedder = this.engine.embedder();
    const docs = this.db
      .query(
        "SELECT id, kb_id, revision, origin, content, index_state, parse_state FROM kb_documents WHERE deleted_at IS NULL",
      )
      .all() as Pick<
      DocRow,
      "id" | "kb_id" | "revision" | "origin" | "content" | "index_state" | "parse_state"
    >[];
    const active = new Set(
      (
        this.db
          .query(
            "SELECT document_id || '@' || revision || ':' || kind AS k FROM kb_jobs WHERE status IN ('queued','running')",
          )
          .all() as {
          k: string;
        }[]
      ).map((r) => r.k),
    );
    const retained = new Set(docs.map((doc) => doc.id));
    for (const { id } of this.db
      .query<{ id: string }, []>("SELECT id FROM kb_documents WHERE deleted_at IS NOT NULL")
      .all()) {
      retained.add(id);
      if (counts.has(id)) this.engine.idx.hideDocument(id);
    }
    // Catalog deletion commits before the separate derived index is cleaned. Recover
    // a crash in that window so removed passages cannot occupy retrieval candidates.
    for (const id of counts.keys()) if (!retained.has(id)) this.engine.idx.deleteDocument(id);
    let queued = 0;
    for (const d of docs) {
      const has = (kind: string) => active.has(`${d.id}@${d.revision}:${kind}`);
      if (
        d.origin === "authored" &&
        d.content !== null &&
        !this.engine.storage.hasProjection(d.kb_id, d.id)
      )
        this.engine.storage.putProjection(d.kb_id, d.id, d.content);
      if (d.parse_state === "pending" || d.parse_state === "failed" || has("parse") || has("index"))
        continue;
      const ready = d.index_state === "lexical_ready" || d.index_state.startsWith("semantic");
      if (ready && revisions.get(d.id) !== d.revision) {
        this.catalog.enqueue(d.kb_id, d.id, d.revision, "index", ulid());
        queued++;
        continue;
      }
      if (!ready) continue;
      if (embedder && !this.engine.idx.fullyEmbedded(embedder.profile, d.id)) {
        this.db.run("UPDATE kb_documents SET index_state = 'semantic_pending' WHERE id = ?", [
          d.id,
        ]);
        if (!has("embed")) {
          this.catalog.enqueue(d.kb_id, d.id, d.revision, "embed", ulid());
          queued++;
        }
      } else if (embedder && d.index_state !== "semantic_ready") {
        this.db.run("UPDATE kb_documents SET index_state = 'semantic_ready' WHERE id = ?", [d.id]);
      } else if (!embedder && d.index_state !== "lexical_ready") {
        this.db.run("UPDATE kb_documents SET index_state = 'lexical_ready' WHERE id = ?", [d.id]);
      }
    }
    // Docs with no parse job at all (crash between commit and enqueue cannot happen - same
    // transaction - but a manually cleared job table can) are requeued.
    for (const d of docs)
      if (
        d.parse_state === "pending" &&
        d.origin !== "authored" &&
        !active.has(`${d.id}@${d.revision}:parse`)
      ) {
        this.catalog.enqueue(d.kb_id, d.id, d.revision, "parse", ulid());
        queued++;
      }
    if (queued) this.engine.kick();
    return queued;
  }

  // --- Registered folders (external sources) -------------------------------------------------

  listSources(kbId: string): KbSource[] {
    this.kbOrThrow(kbId);
    return this.db
      .query(`${SOURCE_SELECT} WHERE s.kb_id = ? ORDER BY s.root_path`)
      .all(kbId) as KbSource[];
  }

  private sourceListing(id: string): KbSource {
    const s = this.db.query(`${SOURCE_SELECT} WHERE s.id = ?`).get(id) as KbSource | null;
    if (!s) throw new NotFoundError("Source", id);
    return s;
  }

  private sourceOrThrow(id: string): SourceRow {
    const s = sourceOf(this.engine, id);
    if (!s) throw new NotFoundError("Source", id);
    return s;
  }

  /**
   * Copies a local folder into the KB. ORC only reads the folder: copies follow their file on
   * every rescan until edited in ORC, which detaches them.
   */
  addSource(ctx: KbCallContext, kbId: string, input: { root_path: string; pattern?: string }) {
    this.requireManager(ctx, "register folders");
    this.kbOrThrow(kbId);
    let root: string;
    try {
      root = validateCollectionPath(input.root_path);
    } catch (err) {
      if (err instanceof PathValidationError) throw new ValidationError(err.message);
      throw err;
    }
    const pattern = input.pattern?.trim() || DEFAULT_SOURCE_PATTERN;
    if (pattern.length > 300 || pattern.startsWith("/") || pattern.includes(".."))
      throw new ValidationError("Pattern must be a relative glob such as **/*.md");
    if (this.db.query("SELECT 1 FROM kb_sources WHERE kb_id = ? AND root_path = ?").get(kbId, root))
      throw new ConflictError(`${root} is already registered in this knowledge base`);
    const id = ulid();
    this.db.run(
      "INSERT INTO kb_sources (id, kb_id, root_path, pattern, last_scan_at, last_error, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)",
      [id, kbId, root, pattern, Date.now()],
    );
    const scan = this.scanSource(id);
    return { source: this.sourceListing(id), scan };
  }

  /**
   * Unregisters a folder. Copies that still follow their file leave the KB; copies edited in
   * ORC are the user's work, so they stay as ordinary authored documents. The files themselves
   * are untouched.
   */
  removeSource(ctx: KbCallContext, id: string): { removed: number; kept: number } {
    this.requireManager(ctx, "remove folders");
    const source = this.sourceOrThrow(id);
    const docs = this.db
      .query(`SELECT ${DOC_COLUMNS} FROM kb_documents WHERE source_id = ?`)
      .all(id) as DocRow[];
    const kept = docs.filter((d) => d.folder_detached);
    this.db.transaction(() => {
      // An edited copy is Markdown held in the catalog, exactly like an authored document.
      for (const d of kept)
        this.db.run(
          `UPDATE kb_documents SET origin = 'authored', original_name = NULL, source_id = NULL,
             external_path = NULL, folder_detached = 0, warnings = ? WHERE id = ?`,
          [
            JSON.stringify(
              (JSON.parse(d.warnings) as string[]).filter((w) => w !== SOURCE_MISSING),
            ),
            d.id,
          ],
        );
    })();
    const removed = docs.filter((d) => !d.folder_detached);
    for (const d of removed) this.removeDocumentRecord(d, false);
    this.db.run("DELETE FROM kb_sources WHERE id = ?", [id]);
    resolveKbLinks(this.db, source.kb_id);
    return { removed: removed.length, kept: kept.length };
  }

  /** Reconciles a folder with its copies: new, changed and missing files. Detached copies are left alone. */
  scanSource(id: string): KbSourceScan {
    const source = this.sourceOrThrow(id);
    const result: KbSourceScan = { added: 0, updated: 0, missing: 0, unchanged: 0, errors: [] };
    const known = new Map(
      (
        this.db
          .query(`SELECT ${DOC_COLUMNS} FROM kb_documents WHERE source_id = ?`)
          .all(id) as DocRow[]
      ).map((d) => [d.external_path ?? "", d]),
    );
    const seen = new Set<string>();
    const limit = this.cfg().max_upload_bytes;
    const prefix = basename(source.root_path) || "folder";
    let files: string[] = [];
    try {
      files = [
        ...new Bun.Glob(source.pattern).scanSync({
          cwd: source.root_path,
          onlyFiles: true,
          followSymlinks: false,
        }),
      ]
        .map((f) => f.split(sep).join("/"))
        .filter((f) => !f.split("/").some((p) => p.startsWith(".") || p === "node_modules"))
        .sort();
    } catch (err) {
      result.errors.push(`Cannot read folder: ${(err as Error).message}`);
    }
    if (files.length > MAX_SOURCE_FILES) {
      result.errors.push(`Only the first ${MAX_SOURCE_FILES} of ${files.length} files are indexed`);
      files = files.slice(0, MAX_SOURCE_FILES);
    }
    for (const rel of files) {
      const ext = extname(rel).slice(1).toLowerCase();
      if (!KB_UPLOAD_FORMATS.includes(ext)) continue;
      // OKF bundle navigation and history are reserved, not concepts.
      if (isOkfReserved(rel)) continue;
      // Seen even when unreadable, so a transient read error does not mark the document missing.
      seen.add(rel);
      const existing = known.get(rel);
      if (existing?.folder_detached) {
        result.unchanged++;
        continue;
      }
      try {
        const file = externalFile(source, rel);
        // Size first: an oversized file must not be read into memory on every rescan.
        if (statSync(file).size > limit)
          throw new Error(`larger than the ${Math.round(limit / 1048576)} MB limit`);
        const bytes = readFileSync(file);
        const outcome = this.syncExternalFile(
          source,
          rel,
          `${prefix}/${rel}`,
          ext,
          bytes,
          existing,
        );
        result[outcome]++;
      } catch (err) {
        result.errors.push(`${rel}: ${(err as Error).message}`);
      }
    }
    // A vanished file keeps its copy searchable; the warning says it no longer follows anything.
    for (const [rel, doc] of known) {
      if (seen.has(rel) || doc.folder_detached || doc.warnings.includes(SOURCE_MISSING)) continue;
      const warnings = [...(JSON.parse(doc.warnings) as string[]), SOURCE_MISSING];
      this.db.run("UPDATE kb_documents SET warnings = ? WHERE id = ?", [
        JSON.stringify(warnings),
        doc.id,
      ]);
      result.missing++;
    }
    this.db.run("UPDATE kb_sources SET last_scan_at = ?, last_error = ? WHERE id = ?", [
      Date.now(),
      result.errors.length ? result.errors.slice(0, 20).join("\n").slice(0, 4000) : null,
      id,
    ]);
    if (result.added || result.updated || result.missing) {
      resolveKbLinks(this.db, source.kb_id);
      this.engine.kick();
    }
    return result;
  }

  /** Brings one folder file's copy up to date: Markdown text into the catalog, other bytes into originals/. */
  private syncExternalFile(
    source: SourceRow,
    rel: string,
    path: string,
    ext: string,
    bytes: Uint8Array,
    existing: DocRow | undefined,
  ): "added" | "updated" | "unchanged" {
    const hash = sha256(bytes);
    const markdown = ext === "md" || ext === "markdown";
    const text = markdown ? decodeUtf8(bytes) : null;
    if (markdown && text === null) throw new Error("Markdown must be UTF-8");
    const fields = text !== null ? okfFields(text) : null;
    const okfLabels = normalizeLabels([
      ...(fields?.tags ?? []),
      ...(fields?.type ? [fields.type] : []),
    ]);
    const now = Date.now();
    const ctx: KbCallContext = { source: "api", actor: { name: SCANNER } };
    const parseState = markdown ? "ok" : "pending";
    const kind = markdown ? "index" : "parse";
    if (existing) {
      const wasMissing = existing.warnings.includes(SOURCE_MISSING);
      const warnings = JSON.stringify(
        (JSON.parse(existing.warnings) as string[]).filter((w) => w !== SOURCE_MISSING),
      );
      if (existing.content_hash === hash) {
        if (!wasMissing) return "unchanged";
        this.db.run("UPDATE kb_documents SET warnings = ? WHERE id = ?", [warnings, existing.id]);
        return "updated";
      }
      const revision = existing.revision + 1;
      const originalRel = markdown
        ? null
        : this.engine.storage.putOriginal(source.kb_id, existing.id, revision, ext, bytes);
      const next: DocRow = {
        ...existing,
        revision,
        content: text,
        content_hash: hash,
        size_bytes: bytes.byteLength,
        title: fields?.title ?? existing.title,
        description: fields?.description ?? existing.description,
        labels:
          text !== null && (fields?.tags.length || fields?.type)
            ? JSON.stringify(okfLabels)
            : existing.labels,
        parse_state: parseState,
        index_state: "pending",
        warnings: markdown ? warnings : "[]",
        updated_at: now,
        updated_by: SCANNER,
      };
      this.db.transaction(() => {
        const res = this.db.run(
          `UPDATE kb_documents SET revision = ?, content = ?, content_hash = ?, size_bytes = ?, title = ?,
             description = ?, labels = ?, parse_state = ?, index_state = 'pending', warnings = ?,
             updated_at = ?, updated_by = ?
           WHERE id = ? AND revision = ? AND folder_detached = 0`,
          [
            revision,
            text,
            hash,
            next.size_bytes,
            next.title,
            next.description,
            next.labels,
            parseState,
            next.warnings,
            now,
            SCANNER,
            existing.id,
            existing.revision,
          ],
        );
        if (!res.changes) throw new Error("the copy changed while scanning; rescan to retry");
        this.insertRevision(
          next,
          ctx,
          wasMissing ? "File reappeared" : "File changed in folder",
          originalRel,
        );
        this.catalog.enqueue(source.kb_id, existing.id, revision, kind, ulid());
        this.markDependentsStale(existing.id);
      })();
      if (text !== null) this.engine.storage.putProjection(source.kb_id, existing.id, text);
      return "updated";
    }
    if (this.catalog.docByPath(source.kb_id, path))
      throw new Error(`another document already uses the path ${path}`);
    const name = rel.split("/").pop() ?? rel;
    const id = ulid();
    const originalRel = markdown
      ? null
      : this.engine.storage.putOriginal(source.kb_id, id, 1, ext, bytes);
    const doc: DocRow = {
      id,
      kb_id: source.kb_id,
      title:
        fields?.title ??
        (text !== null ? firstHeading(stripFrontmatter(text)) : undefined) ??
        name.replace(/\.[^.]+$/, ""),
      description: fields?.description ?? "",
      path,
      labels: JSON.stringify(okfLabels),
      origin: "external",
      media_type: mediaTypeOf(name),
      original_name: name,
      size_bytes: bytes.byteLength,
      content_hash: hash,
      revision: 1,
      content: text,
      source_id: source.id,
      external_path: rel,
      folder_detached: 0,
      source_url: null,
      fetched_at: null,
      parse_state: parseState,
      index_state: "pending",
      parser_id: null,
      parser_version: null,
      parser_options_hash: null,
      warnings: "[]",
      derived_from: "[]",
      stale: 0,
      created_at: now,
      updated_at: now,
      updated_by: SCANNER,
    };
    this.db.transaction(() => {
      this.insertDocument(doc);
      this.insertRevision(doc, ctx, `Copied from ${source.root_path}`, originalRel);
      this.catalog.enqueue(source.kb_id, doc.id, 1, kind, ulid());
    })();
    if (text !== null) this.engine.storage.putProjection(source.kb_id, doc.id, text);
    return "added";
  }

  scanAllSources() {
    const ids = (this.db.query("SELECT id FROM kb_sources").all() as { id: string }[]).map(
      (r) => r.id,
    );
    for (const id of ids) {
      try {
        this.scanSource(id);
      } catch (err) {
        this.db.run("UPDATE kb_sources SET last_error = ? WHERE id = ?", [
          (err as Error).message.slice(0, 4000),
          id,
        ]);
      }
    }
  }

  /** What a maintainer should look at: stale derived docs, failed files, links to nothing. */
  maintenanceQueue(kbId: string): KbMaintenanceQueue {
    this.kbOrThrow(kbId);
    const docs = (where: string) =>
      (
        this.db
          .query(
            `SELECT ${DOC_COLUMNS} FROM kb_documents WHERE deleted_at IS NULL AND kb_id = ? AND ${where} ORDER BY updated_at DESC LIMIT 200`,
          )
          .all(kbId) as DocRow[]
      ).map(toDoc);
    const unresolved = this.db
      .query(
        `SELECT l.target, l.from_id AS document_id, d.title FROM kb_links l JOIN kb_documents d ON d.id = l.from_id AND d.deleted_at IS NULL
         WHERE l.kb_id = ? AND l.to_id IS NULL ORDER BY l.target LIMIT 500`,
      )
      .all(kbId) as { target: string; document_id: string; title: string }[];
    return {
      stale: docs("stale = 1"),
      failed: docs("(parse_state = 'failed' OR index_state = 'failed')"),
      unresolved_links: unresolved,
    };
  }

  /** Periodic upkeep: registered folder rescans, usage retention, finished job cleanup. */
  maintain() {
    try {
      this.jobs.recoverExpired();
      this.scanAllSources();
      this.usage.prune(this.cfg().usage_retention_days);
      this.db.run("DELETE FROM kb_jobs WHERE status IN ('done', 'superseded') AND updated_at < ?", [
        Date.now() - 7 * 86_400_000,
      ]);
    } catch (err) {
      console.error(`[knowledge] maintenance failed: ${(err as Error).message}`);
    }
  }
}

const target = (d: Pick<DocRow, "id" | "kb_id" | "revision">): UsageTarget => ({
  document_id: d.id,
  kb_id: d.kb_id,
  revision: d.revision,
});

const normalizeLabels = (labels: string[]) =>
  [
    ...new Set(labels.map((l) => l.trim().toLowerCase().replace(/\s+/g, "-")).filter(Boolean)),
  ].sort();

/** Markdown of one heading's section (until the next heading of the same or higher level). */
function sectionOf(blocks: ReturnType<typeof markdownToBlocks>, heading: string): string | null {
  const want = heading.trim().toLowerCase();
  const start = blocks.findIndex(
    (b) => b.kind === "heading" && b.text.trim().toLowerCase() === want,
  );
  if (start < 0) return null;
  const level = blocks[start]?.level ?? 1;
  const out: string[] = [];
  for (let i = start; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) break;
    if (i > start && b.kind === "heading" && (b.level ?? 1) <= level) break;
    out.push(b.kind === "heading" ? `${"#".repeat(b.level ?? 1)} ${b.text}` : b.text);
  }
  return out.join("\n\n");
}

function toComment(row: CommentRow): KbComment {
  return {
    ...row,
    source: row.source as KbComment["source"],
    status: row.status as KbCommentStatus,
  };
}

function assertCron(expr: string) {
  try {
    new Cron(expr, { paused: true }).stop();
  } catch (err) {
    throw new ValidationError(`Invalid cron expression "${expr}": ${(err as Error).message}`);
  }
}

/** Same pattern and local time zone as the runner's scheduler, so the time matches the real start. */
function nextCronRun(expr: string): number | null {
  try {
    return new Cron(expr, { paused: true }).nextRun()?.getTime() ?? null;
  } catch (err) {
    console.error(`[knowledge] cannot read cron "${expr}": ${(err as Error).message}`);
    return null;
  }
}

/** An HTML page names itself (first heading, else its <title>); other uploads take the file name. */
function uploadTitle(name: string, ext: string, bytes: Uint8Array): string {
  const fromHtml = ext === "html" || ext === "htm" ? htmlTitle(decodeUtf8(bytes) ?? "") : undefined;
  return fromHtml ?? name.replace(/\.[^.]+$/, "");
}
