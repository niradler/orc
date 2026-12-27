import type { Database } from "bun:sqlite";
import {
  KB_DIGEST_DEFAULT_CRON,
  KB_DIGEST_TEMPLATE,
  LEARNINGS_DESCRIPTION,
  learningsName,
} from "@orcai/core/kb";
import { kbDigestCommand, kbDigestJobName } from "./kb-digest.js";

/**
 * Knowledge base catalog in orc.db - authoritative for KBs, documents, revisions, labels, links,
 * registered folders, processing jobs (the outbox) and read accounting.
 * Chunks/FTS/vectors live in the rebuildable knowledge/index.db owned by @orcai/knowledge.
 *
 * project_id has no ON DELETE action on purpose: nulling it would silently make a project's KB
 * global. Project deletion must refuse while KBs exist.
 */
export function installKnowledgeBases(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_bases (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      project_id TEXT REFERENCES projects(id),
      -- JSON array of call sources (mcp, api, cli, ui) allowed to change documents.
      editable_by TEXT NOT NULL DEFAULT '["mcp","api","cli","ui"]',
      parser TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS knowledge_bases_scope_name_idx
      ON knowledge_bases(coalesce(project_id, ''), name COLLATE NOCASE);

    CREATE TABLE IF NOT EXISTS kb_sources (
      id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      root_path TEXT NOT NULL,
      pattern TEXT NOT NULL,
      last_scan_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS kb_sources_root_idx ON kb_sources(kb_id, root_path);

    CREATE TABLE IF NOT EXISTS kb_documents (
      id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL,
      labels TEXT NOT NULL DEFAULT '[]',
      origin TEXT NOT NULL,
      media_type TEXT NOT NULL,
      original_name TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT NOT NULL,
      revision INTEGER NOT NULL,
      content TEXT,
      source_id TEXT REFERENCES kb_sources(id) ON DELETE SET NULL,
      external_path TEXT,
      -- An external copy edited in ORC stops following its folder file.
      folder_detached INTEGER NOT NULL DEFAULT 0,
      -- URL sources: the fetched page and its last fetch time; one document per URL per KB.
      source_url TEXT,
      fetched_at INTEGER,
      parse_state TEXT NOT NULL DEFAULT 'pending',
      index_state TEXT NOT NULL DEFAULT 'pending',
      parser_id TEXT,
      parser_version TEXT,
      parser_options_hash TEXT,
      warnings TEXT NOT NULL DEFAULT '[]',
      derived_from TEXT NOT NULL DEFAULT '[]',
      stale INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      deleted_at INTEGER,
      deleted_by TEXT,
      purge_started_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS kb_documents_path_idx ON kb_documents(kb_id, path COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS kb_documents_kb_idx ON kb_documents(kb_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS kb_document_revisions (
      document_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      title TEXT NOT NULL,
      path TEXT NOT NULL,
      labels TEXT NOT NULL DEFAULT '[]',
      content TEXT,
      content_hash TEXT NOT NULL,
      original_rel TEXT,
      note TEXT NOT NULL DEFAULT '',
      actor TEXT NOT NULL,
      source TEXT NOT NULL,
      session_id TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (document_id, revision)
    );

    CREATE TABLE IF NOT EXISTS kb_links (
      from_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
      kb_id TEXT NOT NULL,
      target TEXT NOT NULL,
      to_id TEXT,
      PRIMARY KEY (from_id, target)
    );
    CREATE INDEX IF NOT EXISTS kb_links_to_idx ON kb_links(to_id);
    CREATE INDEX IF NOT EXISTS kb_links_unresolved_idx ON kb_links(kb_id, target) WHERE to_id IS NULL;

    CREATE TABLE IF NOT EXISTS kb_jobs (
      id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      parser_id TEXT,
      error TEXT,
      run_after INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS kb_jobs_work_idx ON kb_jobs(document_id, revision, kind);
    CREATE INDEX IF NOT EXISTS kb_jobs_status_idx ON kb_jobs(status, run_after);


    CREATE TABLE IF NOT EXISTS kb_usage_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      document_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      backend TEXT,
      session_id TEXT,
      task_id TEXT,
      project_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kb_usage_events_doc_idx ON kb_usage_events(document_id, created_at);
    CREATE INDEX IF NOT EXISTS kb_usage_events_kb_idx ON kb_usage_events(kb_id, created_at);

    -- Lifetime totals survive raw-event retention pruning.
    CREATE TABLE IF NOT EXISTS kb_usage_totals (
      document_id TEXT NOT NULL,
      kb_id TEXT NOT NULL,
      source TEXT NOT NULL,
      kind TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER NOT NULL,
      PRIMARY KEY (document_id, source, kind)
    );
    CREATE INDEX IF NOT EXISTS kb_usage_totals_kb_idx ON kb_usage_totals(kb_id);

    -- Comments on a KB (document_id NULL) or one of its documents. The digest handles open ones.
    -- document_id has no FK: deleting a document moves its comments to the KB level.
    CREATE TABLE IF NOT EXISTS kb_comments (
      id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      document_id TEXT,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      source TEXT NOT NULL,
      session_id TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      reply TEXT,
      resolved_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS kb_comments_kb_idx ON kb_comments(kb_id, status, created_at);
    CREATE INDEX IF NOT EXISTS kb_comments_doc_idx ON kb_comments(document_id);

    -- One digest per KB. Its schedule, enabled flag and timeout live on the jobs row (job_id);
    -- deleting the digest deletes that job. token/expires_at is the claim of a running digest.
    CREATE TABLE IF NOT EXISTS kb_digests (
      kb_id TEXT PRIMARY KEY REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      min_items INTEGER NOT NULL DEFAULT 1,
      max_age_minutes INTEGER NOT NULL DEFAULT 1440,
      instructions TEXT NOT NULL,
      backend TEXT NOT NULL,
      job_id TEXT NOT NULL REFERENCES jobs(id),
      last_success_at INTEGER,
      token TEXT,
      claimed_at INTEGER,
      expires_at INTEGER,
      session_id TEXT,
      last_status TEXT,
      last_note TEXT,
      last_run_at INTEGER,
      last_session_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kb_digest_inputs (
      kb_id TEXT NOT NULL REFERENCES kb_digests(kb_id) ON DELETE CASCADE,
      source TEXT NOT NULL, revision INTEGER NOT NULL,
      attempts INTEGER NOT NULL, claim TEXT, completed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(kb_id,source)
    );
    INSERT OR IGNORE INTO kb_digest_inputs(kb_id,source,revision,attempts,completed)
      SELECT kb_id,'baseline',coalesce(last_success_at/1000,0),0,1 FROM kb_digests;
    CREATE TRIGGER IF NOT EXISTS kb_digest_baseline AFTER INSERT ON kb_digests BEGIN
      INSERT INTO kb_digest_inputs(kb_id,source,revision,attempts,completed) VALUES(new.kb_id,'baseline',0,0,1);
    END;
    CREATE INDEX IF NOT EXISTS kb_digest_inputs_claim ON kb_digest_inputs(claim) WHERE claim IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS kb_digests_job_idx ON kb_digests(job_id);
    CREATE UNIQUE INDEX IF NOT EXISTS kb_digests_token_idx ON kb_digests(token) WHERE token IS NOT NULL;

    -- A null opt-in time identifies a legacy starter marker.
    CREATE TABLE IF NOT EXISTS kb_starters (
      scope_key TEXT PRIMARY KEY,
      kb_id TEXT,
      created_at INTEGER NOT NULL,
      opted_in_at INTEGER
    );
  `);
  // Existing revisions keep the original segmentation, including after an index rebuild.
  sqlite
    .transaction(() => {
      const fields = sqlite.query<{ name: string }, []>("PRAGMA table_info(kb_documents)").all();
      for (const [name, type] of Object.entries({
        deleted_at: "INTEGER",
        deleted_by: "TEXT",
        purge_started_at: "INTEGER",
      })) {
        if (!fields.some((field) => field.name === name))
          sqlite.exec(`ALTER TABLE kb_documents ADD COLUMN ${name} ${type}`);
      }
      sqlite.exec(
        "CREATE INDEX IF NOT EXISTS kb_documents_trash_idx ON kb_documents(kb_id, deleted_at DESC) WHERE deleted_at IS NOT NULL",
      );
      const digests = sqlite.query<{ name: string }, []>("PRAGMA table_info(kb_digests)").all();
      if (!digests.some((c) => c.name === "min_items"))
        sqlite.exec("ALTER TABLE kb_digests ADD COLUMN min_items INTEGER NOT NULL DEFAULT 1");
      if (!digests.some((c) => c.name === "max_age_minutes"))
        sqlite.exec(
          "ALTER TABLE kb_digests ADD COLUMN max_age_minutes INTEGER NOT NULL DEFAULT 1440",
        );
      const starters = sqlite.query<{ name: string }, []>("PRAGMA table_info(kb_starters)").all();
      if (!starters.some((c) => c.name === "opted_in_at")) {
        sqlite.exec("ALTER TABLE kb_starters ADD COLUMN opted_in_at INTEGER");
        if (sqlite.query("SELECT 1 FROM kb_starters LIMIT 1").get()) migrateStarterDigests(sqlite);
      }
      const columns = sqlite.query("PRAGMA table_info(kb_document_revisions)").all() as {
        name: string;
      }[];
      if (!columns.some((c) => c.name === "chunk_version"))
        sqlite.exec(
          "ALTER TABLE kb_document_revisions ADD COLUMN chunk_version INTEGER NOT NULL DEFAULT 1",
        );
      const docColumns = sqlite.query("PRAGMA table_info(kb_documents)").all() as {
        name: string;
      }[];
      if (!docColumns.some((c) => c.name === "source_url"))
        sqlite.exec("ALTER TABLE kb_documents ADD COLUMN source_url TEXT");
      if (!docColumns.some((c) => c.name === "fetched_at"))
        sqlite.exec("ALTER TABLE kb_documents ADD COLUMN fetched_at INTEGER");
      sqlite.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS kb_documents_url_idx ON kb_documents(kb_id, source_url) WHERE source_url IS NOT NULL",
      );
    })
    .immediate();
}

/** Offline downgrade only, after backing up the catalog and knowledge root. */
export function downgradeKbTrash(sqlite: Database) {
  sqlite
    .transaction(() => {
      if (
        sqlite
          .query(
            "SELECT 1 FROM kb_documents WHERE deleted_at IS NOT NULL OR purge_started_at IS NOT NULL LIMIT 1",
          )
          .get()
      )
        throw new Error("Restore or finish purging all trashed documents before downgrade");
      // The previous version regenerates this column-specific trigger on startup.
      sqlite.exec(`DROP TRIGGER IF EXISTS orc_change_kb_documents_UPDATE;
      DROP INDEX kb_documents_trash_idx;
      ALTER TABLE kb_documents DROP COLUMN purge_started_at;
      ALTER TABLE kb_documents DROP COLUMN deleted_by;
      ALTER TABLE kb_documents DROP COLUMN deleted_at;`);
    })
    .immediate();
}

// Legacy markers also recorded pre-existing user KBs. Match the original creator's
// signature and preserve manual names, replacement jobs and edited schedules.
export function migrateStarterDigests(db: Database) {
  const rows = db
    .query<
      { id: string; project: string; job: string | null; untouched: number },
      [string, string, string]
    >(`
    SELECT k.id, p.name AS project, j.id AS job,
      (d.updated_at=d.created_at AND d.instructions=? AND j.trigger_type='cron' AND j.cron_expr=?
        AND j.timeout_secs=1800 AND j.updated_at IN (j.created_at,j.last_run_at)
        AND NOT EXISTS (SELECT 1 FROM audit_log a, json_each(a.subject_ids) x
          WHERE x.value=j.id AND (a.action='job.updated' OR
            (a.action='kb.digest.set' AND (a.actor!='orc' OR a.note!='defaults'))))) AS untouched
    FROM kb_starters s JOIN knowledge_bases k ON k.id=s.kb_id AND k.project_id=s.scope_key
    JOIN projects p ON p.id=s.scope_key
    LEFT JOIN kb_digests d ON d.kb_id=k.id AND d.created_at BETWEEN s.created_at AND s.created_at+5000
    LEFT JOIN jobs j ON j.id=d.job_id AND j.project_id=k.project_id
    WHERE s.opted_in_at IS NULL AND k.name='Learnings' AND k.description=?
      AND s.created_at BETWEEN k.created_at AND k.created_at+5000
      AND NOT EXISTS (SELECT 1 FROM audit_log a,json_each(a.subject_ids) x
        WHERE a.action='kb.created' AND x.value=k.id AND a.actor!='orc')
  `)
    .all(KB_DIGEST_TEMPLATE, KB_DIGEST_DEFAULT_CRON, LEARNINGS_DESCRIPTION);
  for (const row of rows) {
    const name = learningsName(row.project);
    db.query("UPDATE OR IGNORE knowledge_bases SET name=? WHERE id=?").run(name, row.id);
    if (!row.job) continue;
    db.query(`UPDATE jobs SET name=?, description=?,
      enabled=CASE WHEN ? THEN 0 ELSE enabled END,
      next_run_at=CASE WHEN ? THEN NULL ELSE next_run_at END
      WHERE id=? AND name=? AND command=? AND description='Digest for knowledge base "Learnings"'`).run(
      kbDigestJobName(row.id, row.project),
      `Digest for knowledge base "${name}"`,
      row.untouched,
      row.untouched,
      row.job,
      kbDigestJobName(row.id),
      kbDigestCommand(row.id),
    );
  }
}

export function projectLearnings(db: Database, projectId: string) {
  return db
    .query<{ id: string; enabled: number }, [string, string]>(`
    SELECT k.id, coalesce(j.enabled, 0) AS enabled
    FROM kb_starters s JOIN knowledge_bases k ON k.id=s.kb_id AND k.project_id=s.scope_key
    LEFT JOIN kb_digests d ON d.kb_id=k.id LEFT JOIN jobs j ON j.id=d.job_id
    WHERE s.scope_key=? AND (s.opted_in_at IS NOT NULL OR k.description=?)
  `)
    .get(projectId, LEARNINGS_DESCRIPTION);
}

/** Project deletion must refuse while the project still owns KBs (no silent re-scoping). */
export function projectKbCount(sqlite: Database, projectId: string): number {
  const row = sqlite
    .query("SELECT count(*) AS n FROM knowledge_bases WHERE project_id = ?")
    .get(projectId) as { n: number };
  return row.n;
}

/**
 * Databases created before knowledge bases still hold the old `knowledge_collections` table, with a
 * foreign key to projects. Its rows are kept as-is; only the project reference is cleared so the
 * project can be deleted.
 */
export function detachLegacyKnowledgeCollections(sqlite: Database, projectId: string): void {
  const legacy = sqlite
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_collections'")
    .get();
  if (!legacy) return;
  sqlite
    .query("UPDATE knowledge_collections SET project_id = NULL WHERE project_id = ?")
    .run(projectId);
}

/** Resolve IDs against current ownership, including old citations after a transfer. */
export function kbOwner(db: Database, kind: string, id: string) {
  const lookup =
    kind === "documents"
      ? "SELECT kb_id FROM kb_documents WHERE id=?"
      : kind === "comments"
        ? "SELECT kb_id FROM kb_comments WHERE id=?"
        : kind === "sources"
          ? "SELECT kb_id FROM kb_sources WHERE id=?"
          : "SELECT ?";
  return db
    .query<{ project_id: string | null }, [string]>(
      `SELECT project_id FROM knowledge_bases WHERE id=(${lookup})`,
    )
    .get(id)?.project_id;
}
