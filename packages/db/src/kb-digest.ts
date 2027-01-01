import type { Database } from "bun:sqlite";
import { ConflictError } from "@orcai/core/errors";
import { AuditLog } from "./audit.js";

/** A digest's job runs this sentinel command; the runner starts the KB's digest instead of a shell. */
export const KB_DIGEST_COMMAND_PREFIX = "__orc_kb_digest__:";
export const kbDigestCommand = (kbId: string) => `${KB_DIGEST_COMMAND_PREFIX}${kbId}`;
export const kbDigestKbId = (command: string) =>
  command.startsWith(KB_DIGEST_COMMAND_PREFIX)
    ? command.slice(KB_DIGEST_COMMAND_PREFIX.length)
    : null;
export const kbDigestJobName = (kbId: string, project?: string) =>
  project ? `kb-digest:${kbId} · ${project}` : `kb-digest:${kbId}`;
/** Agent name the digest's own sessions are recorded under, so a run never digests itself. */
export const KB_DIGEST_AGENT = "kb-digest";

export type KbDigestRow = {
  min_items: number;
  max_age_minutes: number;
  kb_id: string;
  instructions: string;
  backend: string;
  job_id: string;
  last_success_at: number | null;
  token: string | null;
  claimed_at: number | null;
  expires_at: number | null;
  session_id: string | null;
  last_status: string | null;
  last_note: string | null;
  last_run_at: number | null;
  last_session_id: string | null;
  created_at: number;
  updated_at: number;
};

export type KbDigestClaim = {
  token: string;
  kb: {
    id: string;
    name: string;
    description: string;
    project_id: string | null;
    project: string | null;
  };
  instructions: string;
  backend: string;
  /** Start of the last completed run (ms), or null on the first run. */
  since: number | null;
  comments: {
    id: string;
    document_id: string | null;
    document_title: string | null;
    body: string;
    author: string;
    created_at: number;
  }[];
  activity: { id: string; action: string; subject_ids: string }[];
  /** Summaries of sessions in the KB's scope since the last completed run, oldest first. */
  sessions: { id: string; agent: string; summary: string; created_at: number }[];
};

type KbHead = { id: string; name: string; description: string; project_id: string | null };

/**
 * Claim, completion and failure of KB digest runs. The claim is a token with an expiry; only
 * `complete` moves `last_success_at`, so a failed or abandoned run is retried from the same point.
 */
export class KbDigestStore {
  constructor(private readonly sqlite: Database) {}

  row(kbId: string): KbDigestRow | null {
    return this.sqlite
      .query<KbDigestRow, [string]>("SELECT * FROM kb_digests WHERE kb_id = ?")
      .get(kbId);
  }

  openCommentCount(kbId: string): number {
    return (
      this.sqlite
        .query<{ n: number }, [string]>(
          "SELECT count(*) AS n FROM kb_comments c LEFT JOIN kb_documents d ON d.id = c.document_id WHERE c.kb_id = ? AND d.deleted_at IS NULL AND c.status = 'open'",
        )
        .get(kbId)?.n ?? 0
    );
  }

  private batch(kb: KbHead, scheduled: boolean) {
    const seen = scheduled
      ? `AND NOT EXISTS (
      SELECT 1 FROM kb_digest_inputs i WHERE i.kb_id=$kb AND i.source=`
      : "";
    const pending = (key: string, revision: string) =>
      scheduled
        ? `${seen}${key} AND i.revision=${revision} AND (i.completed=1 OR i.attempts>=3))`
        : "";
    const comments = this.sqlite
      .query<KbDigestClaim["comments"][number] & { updated_at: number }, { $kb: string }>(`
      SELECT c.id,c.document_id,d.title AS document_title,c.body,c.author,c.created_at,c.updated_at
      FROM kb_comments c LEFT JOIN kb_documents d ON d.id=c.document_id AND d.kb_id=c.kb_id
      WHERE c.kb_id=$kb AND (c.document_id IS NULL OR (d.id IS NOT NULL AND d.deleted_at IS NULL)) AND c.status='open' ${pending("'comment:'||c.id", "c.updated_at")}
      ORDER BY c.created_at,c.rowid LIMIT 30`)
      .all({ $kb: kb.id });
    const params = { $kb: kb.id, $project: kb.project_id };
    const sessions = this.sqlite
      .query<KbDigestClaim["sessions"][number], typeof params>(`
      SELECT s.id,s.agent,substr(s.summary,1,2000) AS summary,s.created_at FROM sessions s
      WHERE s.project_id IS $project AND s.agent NOT IN ('kb-digest','runner')
      AND trim(s.summary)!='' AND s.created_at >= (SELECT coalesce(min(revision),0) FROM kb_digest_inputs WHERE kb_id=$kb AND source='baseline')
      ${pending("'session:'||s.id", "s.created_at")}
      ORDER BY s.created_at,s.rowid LIMIT 30`)
      .all(params);
    const activity = this.sqlite
      .query<KbDigestClaim["activity"][number] & { created_at: number }, typeof params>(`
      SELECT a.id,a.action,a.subject_ids,a.created_at FROM audit_log a
      WHERE a.project_id IS $project AND a.entity_type='memory'
      AND a.created_at >= (SELECT coalesce(min(revision),0) FROM kb_digest_inputs WHERE kb_id=$kb AND source='baseline')
      ${pending("'audit:'||a.id", "a.created_at")}
      ORDER BY a.created_at,a.rowid LIMIT 30`)
      .all(params);
    return { comments, sessions, activity };
  }

  private scheduledState(
    digest: KbDigestRow,
    batch: ReturnType<KbDigestStore["batch"]>,
    now: number,
  ) {
    const { comments, sessions, activity } = batch;
    if (comments.length) return "ready";
    const count = sessions.length + activity.length;
    if (!count) return "empty";
    // Both queues are oldest first and store Unix seconds.
    const oldest = Math.min(
      sessions[0]?.created_at ?? Infinity,
      activity[0]?.created_at ?? Infinity,
    );
    return count >= digest.min_items || now >= (oldest + digest.max_age_minutes * 60) * 1000
      ? "ready"
      : "deferred";
  }

  scheduledInput(kbId: string): "empty" | "deferred" | "ready" {
    const kb = this.kb(kbId);
    const digest = this.row(kbId);
    return kb && digest ? this.scheduledState(digest, this.batch(kb, true), Date.now()) : "empty";
  }

  hasNewInput(kbId: string): boolean {
    return this.scheduledInput(kbId) === "ready";
  }

  private kb(kbId: string): KbHead | null {
    return this.sqlite
      .query<KbHead, [string]>(
        "SELECT id, name, description, project_id FROM knowledge_bases WHERE id = ?",
      )
      .get(kbId);
  }

  /** Null for a busy digest or a scheduled batch that is not due. */
  claim(kbId: string, ttlSecs: number, scheduled = false): KbDigestClaim | null {
    return this.sqlite
      .transaction(() => {
        const digest = this.row(kbId);
        const kb = this.kb(kbId);
        if (!digest || !kb) throw new ConflictError("Knowledge base has no digest");
        const now = Date.now();
        if (digest.token && (digest.expires_at ?? 0) > now) return null;
        const batch = this.batch(kb, scheduled);
        if (scheduled && this.scheduledState(digest, batch, now) !== "ready") return null;
        const { comments, sessions, activity } = batch;
        const token = crypto.randomUUID();
        this.sqlite
          .query(
            `UPDATE kb_digests SET token = ?, claimed_at = ?, expires_at = ?, session_id = NULL,
             last_status = 'running', last_note = NULL, last_run_at = ?, last_session_id = NULL
           WHERE kb_id = ?`,
          )
          .run(token, now, now + ttlSecs * 1000, now, kbId);
        const project =
          kb.project_id === null
            ? null
            : (this.sqlite
                .query<{ name: string }, [string]>("SELECT name FROM projects WHERE id = ?")
                .get(kb.project_id)?.name ?? null);
        const reserve =
          this.sqlite.prepare(`INSERT INTO kb_digest_inputs(kb_id,source,revision,attempts,claim)
        VALUES(?,?,?,1,?) ON CONFLICT(kb_id,source) DO UPDATE SET
        attempts=CASE WHEN revision=excluded.revision THEN attempts+1 ELSE 1 END,
        completed=CASE WHEN revision=excluded.revision THEN completed ELSE 0 END,
        revision=excluded.revision,claim=excluded.claim`);
        for (const c of comments) reserve.run(kbId, `comment:${c.id}`, c.updated_at, token);
        for (const s of sessions) reserve.run(kbId, `session:${s.id}`, s.created_at, token);
        for (const a of activity) reserve.run(kbId, `audit:${a.id}`, a.created_at, token);
        return {
          token,
          kb: { ...kb, project },
          instructions: digest.instructions,
          backend: digest.backend,
          since: digest.last_success_at,
          activity,
          comments,
          sessions,
        };
      })
      .immediate();
  }

  attachSession(token: string, sessionId: string): void {
    this.sqlite
      .query("UPDATE kb_digests SET session_id = ?, last_session_id = ? WHERE token = ?")
      .run(sessionId, sessionId, token);
  }

  /** Called by the digest agent (kb_digest action complete). Moves the watermark to the claim's start. */
  complete(token: string, outcome: "applied" | "no_change", note: string, actor: string): void {
    this.sqlite.transaction(() => {
      const digest = this.sqlite
        .query<KbDigestRow, [string]>("SELECT * FROM kb_digests WHERE token = ?")
        .get(token);
      if (!digest || (digest.expires_at ?? 0) <= Date.now())
        throw new ConflictError("Digest claim expired or already completed");
      this.sqlite
        .query(
          `UPDATE kb_digests SET last_success_at = claimed_at, token = NULL, expires_at = NULL,
             last_status = 'completed', last_note = ? WHERE token = ?`,
        )
        .run(`${outcome}: ${note}`, token);
      this.sqlite
        .query("UPDATE kb_digest_inputs SET completed=1,claim=NULL WHERE claim=?")
        .run(token);
      new AuditLog(this.sqlite).record({
        action: "kb.digest.completed",
        project_id: this.kb(digest.kb_id)?.project_id ?? null,
        actor,
        session_id: digest.session_id,
        subject_ids: [digest.kb_id],
        result_ids: [token],
        note: `${outcome}: ${note}`,
      });
    })();
  }

  fail(token: string, note: string): void {
    this.sqlite.transaction(() => {
      const digest = this.sqlite
        .query<KbDigestRow, [string]>("SELECT * FROM kb_digests WHERE token = ?")
        .get(token);
      if (!digest) return;
      this.sqlite
        .query(
          "UPDATE kb_digests SET token = NULL, expires_at = NULL, last_status = 'failed', last_note = ? WHERE token = ?",
        )
        .run(note, token);
      new AuditLog(this.sqlite).record({
        action: "kb.digest.failed",
        project_id: this.kb(digest.kb_id)?.project_id ?? null,
        actor: KB_DIGEST_AGENT,
        session_id: digest.session_id,
        subject_ids: [digest.kb_id],
        note,
      });
    })();
  }

  skipped(kbId: string, note: string): void {
    this.sqlite
      .query(
        "UPDATE kb_digests SET last_status = 'skipped', last_note = ?, last_run_at = ?, last_session_id = NULL WHERE kb_id = ? AND token IS NULL",
      )
      .run(note, Date.now(), kbId);
  }

  completed(token: string): boolean {
    return Boolean(
      this.sqlite
        .query(
          "SELECT 1 FROM audit_log a, json_each(a.result_ids) r WHERE a.action = 'kb.digest.completed' AND r.value = ? LIMIT 1",
        )
        .get(token),
    );
  }
}
