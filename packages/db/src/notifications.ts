import type { Database } from "bun:sqlite";
import { ASSISTANT_ID } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { NotFoundError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import {
  type NotificationInput,
  NotificationInputSchema,
  type NotificationPage,
  NotificationSchema,
  type NotificationUpdate,
  NotificationUpdateSchema,
  notificationLabel,
  notificationTitle,
  type OrcNotification,
} from "@orcai/core/notifications";
import { z } from "zod";
import { AuditLog, installAudit, recordNotificationAudit } from "./audit.js";
import { chatSummary } from "./chat-summary.js";

type Row = Omit<OrcNotification, "requires_action" | "snooze_until"> & {
  requires_action: number;
  project_label: string | null;
  snooze_until?: number | null;
};
const ID_ATTEMPTS = 8;
const COLUMNS =
  "id,type,source_id,session_id,title,body,level,project_id,project_label,path,requires_action,created_at,expires_at,read_at,dismissed_at";
const QUALIFIED_COLUMNS =
  "n.id,n.type,n.source_id,n.session_id,n.title,n.body,n.level,n.project_id,n.project_label,n.path,n.requires_action,n.created_at,n.expires_at,n.read_at,n.dismissed_at";
/** SQL form of `notificationGroup`. */
const GROUP = `CASE WHEN type IN ('agent.finished','agent.failed') AND path GLOB '/chat[?]assistant=1&*' THEN 'assistant:'||path
  WHEN session_id IS NOT NULL THEN 'session:'||session_id
  WHEN type LIKE 'job.%' AND path LIKE '/jobs/_%?%' THEN 'job:'||substr(path,1,instr(path,'?')-1)
  ELSE 'source:'||source_id END`;
const NOT_SNOOZED = `NOT (type='human.request' AND EXISTS (
  SELECT 1 FROM human_requests hr
  WHERE hr.id=notifications.source_id AND hr.status='pending'
    AND hr.expires_at>?
    AND hr.snooze_until IS NOT NULL AND hr.snooze_until>?))`;
const RELATED_SOURCES = `SELECT related.source_id FROM notification_session_sources related
  JOIN notification_session_sources current ON current.session_key=related.session_key
  WHERE current.source_id=?`;
// UNION terminates even on cyclic legacy links. Never follow a link to another agent or project.
const ASSISTANT_RESULTS = `type IN ('agent.finished','agent.failed') AND source_id IN (
  WITH RECURSIVE chain(id,owner,project,previous) AS (
    SELECT id,json_extract(data,'$.assistant.id'),json_extract(data,'$.projectId'),json_extract(data,'$.assistant.previous')
    FROM chat_threads WHERE id=? AND json_valid(data) AND json_extract(data,'$.assistant.id') IS NOT NULL
    UNION
    SELECT t.id,c.owner,c.project,json_extract(t.data,'$.assistant.previous')
    FROM chain c JOIN chat_threads t ON t.id=c.previous
    WHERE json_valid(t.data) AND json_extract(t.data,'$.assistant.id')=c.owner
      AND json_extract(t.data,'$.projectId') IS c.project
  ) SELECT id FROM chain)`;
const LATEST_FINISHED = `type<>'agent.finished' OR id=(SELECT latest.id FROM notifications latest
  WHERE latest.type='agent.finished' AND (latest.source_id=notifications.source_id OR latest.source_id IN (
    SELECT related.source_id FROM notification_session_sources related
    JOIN notification_session_sources current ON current.session_key=related.session_key
    WHERE current.source_id=notifications.source_id))
  ORDER BY latest.created_at DESC,latest.id DESC LIMIT 1)`;
const notification = (row: Row, maximumAge: number): OrcNotification =>
  NotificationSchema.parse({
    ...row,
    title: notificationTitle(row.title, row.project_label),
    expires_at: Math.min(row.expires_at, row.created_at + maximumAge),
    requires_action: !!row.requires_action,
    snooze_until: row.snooze_until ?? null,
  });

export function tableExists(db: Database, name: string): boolean {
  return !!db
    .query<{ name: string }, [string]>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
    )
    .get(name);
}

export function hasHumanRequestSnooze(db: Database): boolean {
  if (!tableExists(db, "human_requests")) return false;
  return db
    .query<{ name: string }, []>("PRAGMA table_info(human_requests)")
    .all()
    .some((column) => column.name === "snooze_until");
}

/** The current project name, or null when the project is gone or unknown. */
export function projectLabel(db: Database, projectId: string | null | undefined): string | null {
  if (!projectId || !tableExists(db, "projects")) return null;
  return notificationLabel(
    db
      .query<{ name: string | null }, [string]>("SELECT name FROM projects WHERE id=?")
      .get(projectId)?.name,
  );
}

/** The folder name a path ends in, for sources no project owns. */
export function folderLabel(cwd: string | null | undefined): string | null {
  const folder = cwd?.trim().replace(/[\\/]+$/, "");
  const base = folder?.slice(Math.max(folder.lastIndexOf("/"), folder.lastIndexOf("\\")) + 1);
  return base && base !== "." && base !== ".." ? notificationLabel(base) : null;
}

export function assistantResultPath(instance: string, project: string | null | undefined): string {
  const params = new URLSearchParams({ assistant: "1", project: project ?? "all" });
  if (instance !== ASSISTANT_ID) params.set("agentInstance", instance);
  return `/chat?${params}`;
}

/** A producer owns source_key; reading and delivery never manufacture another event. */
export class NotificationStore {
  constructor(
    readonly db: Database,
    private readonly now: () => number = Date.now,
    private readonly retentionDays: () => number = () =>
      loadConfig().preferences.notification_retention_days ?? 30,
    private readonly generateId: () => string = ulid,
  ) {
    installAudit(db);
    db.exec(`CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
      source_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      level TEXT NOT NULL, project_id TEXT, project_label TEXT, path TEXT NOT NULL,
      requires_action INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      read_at INTEGER, dismissed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS notifications_created ON notifications(created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS notifications_project_created ON notifications(project_id,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS notifications_expiry ON notifications(expires_at);
    CREATE INDEX IF NOT EXISTS notifications_finished_source ON notifications(source_id,created_at DESC,id DESC)
      WHERE type='agent.finished';
    CREATE TABLE IF NOT EXISTS notification_session_sources (source_id TEXT PRIMARY KEY,session_key TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS notification_session_key ON notification_session_sources(session_key,source_id);`);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(notifications)").all();
    if (!columns.some((column) => column.name === "session_id")) {
      db.exec("ALTER TABLE notifications ADD COLUMN session_id TEXT");
      db.exec("UPDATE notifications SET session_id=source_id WHERE type LIKE 'agent.%'");
      if (
        tableExists(db, "human_requests") &&
        db.query("SELECT 1 FROM pragma_table_info('human_requests') WHERE name='payload'").get()
      )
        db.exec(
          "UPDATE notifications SET session_id=(SELECT json_extract(payload,'$.origin.chat_thread_id') FROM human_requests WHERE id=notifications.source_id AND json_valid(payload)) WHERE type='human.request'",
        );
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS notifications_session ON notifications(session_id,created_at)",
    );
    if (!columns.some((column) => column.name === "project_label")) {
      db.exec("ALTER TABLE notifications ADD COLUMN project_label TEXT");
      // Rows recorded before labels existed can still name their project.
      if (tableExists(db, "projects"))
        db.exec(`UPDATE notifications
          SET project_label=(SELECT projects.name FROM projects WHERE projects.id=notifications.project_id)
          WHERE project_id IS NOT NULL AND project_label IS NULL`);
    }
  }

  // Repair legacy handoff links at startup using the summary index, without loading transcripts.
  syncAssistantResultPaths(): void {
    const rows = this.db
      .query<{ id: string; instance: string; project_id: string | null }, []>(`
      WITH assistants AS MATERIALIZED (
        SELECT id, ${chatSummary.assistantId} AS instance FROM chat_threads INDEXED BY chat_threads_summary_idx
        WHERE ${chatSummary.assistantId} IS NOT NULL
      )
      SELECT n.id, a.instance, n.project_id FROM notifications n JOIN assistants a ON a.id=n.source_id
      WHERE n.type IN ('agent.finished','agent.failed') AND n.path GLOB '/chat[?]chatThread=*'`)
      .all();
    if (!rows.length) return;
    const update = this.db.query("UPDATE notifications SET path=? WHERE id=?");
    this.db
      .transaction(() => {
        for (const row of rows)
          update.run(assistantResultPath(row.instance, row.project_id), row.id);
      })
      .immediate();
  }

  associateSession(sourceId: string, sessionKey: string): void {
    z.string().min(1).max(256).parse(sourceId);
    z.string().min(1).max(2048).parse(sessionKey);
    this.db
      .query(`INSERT INTO notification_session_sources(source_id,session_key) VALUES(?,?)
      ON CONFLICT(source_id) DO UPDATE SET session_key=excluded.session_key
      WHERE session_key<>excluded.session_key`)
      .run(sourceId, sessionKey);
  }

  /** A source's folder can be assigned to a project after its notifications were recorded. */
  assignProject(sourceId: string, projectId: string | null, cwd?: string | null): number {
    z.string().min(1).max(256).parse(sourceId);
    if (projectId !== null) z.string().min(1).max(256).parse(projectId);
    const label = projectLabel(this.db, projectId) ?? folderLabel(cwd);
    return this.db
      .query(
        `UPDATE notifications SET project_id=?, project_label=?
         WHERE source_id=? AND (project_id IS NOT ? OR project_label IS NOT ?)`,
      )
      .run(projectId, label, sourceId, projectId, label).changes;
  }

  /** Project names are labels, so renaming one must not leave old names in the inbox. */
  relabelProject(projectId: string, name: string): number {
    z.string().min(1).max(256).parse(projectId);
    z.string().min(1).max(200).parse(name);
    const label = notificationLabel(name);
    return this.db
      .query(
        "UPDATE notifications SET project_label=? WHERE project_id=? AND project_label IS NOT ?",
      )
      .run(label, projectId, label).changes;
  }

  publish(raw: NotificationInput): OrcNotification | null {
    const input = NotificationInputSchema.parse(raw);
    const maximumAge = this.maximumAge();
    const now = this.now();
    input.expires_at = Math.min(input.expires_at, input.created_at + maximumAge);
    if (input.expires_at <= now) return null;
    return this.db
      .transaction(() => {
        const source = this.db.query<Row, [string]>(
          `SELECT ${COLUMNS} FROM notifications WHERE source_key=?`,
        );
        const existing = source.get(input.source_key);
        if (existing)
          return existing.expires_at > now && existing.created_at > now - maximumAge
            ? notification(existing, maximumAge)
            : null;
        if (input.type === "agent.finished") {
          const latest = this.db
            .query<{ created_at: number }, [string, string]>(
              `SELECT created_at FROM notifications WHERE type='agent.finished'
               AND (source_id=? OR source_id IN (${RELATED_SOURCES})) ORDER BY created_at DESC,id DESC LIMIT 1`,
            )
            .get(input.source_id, input.source_id);
          if (latest && latest.created_at >= input.created_at) return null;
        }
        const insert = this.db.query(`INSERT INTO notifications
      (id,source_key,type,source_id,session_id,title,body,level,project_id,project_label,path,requires_action,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_key) DO NOTHING`);
        for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
          const id = this.generateId();
          let inserted: number;
          try {
            inserted = insert.run(
              id,
              input.source_key,
              input.type,
              input.source_id,
              input.session_id ?? (input.type.startsWith("agent.") ? input.source_id : null),
              input.title,
              input.body,
              input.level,
              input.project_id,
              notificationLabel(input.project_label),
              input.path,
              Number(input.requires_action),
              input.created_at,
              input.expires_at,
            ).changes;
          } catch (error) {
            if (
              attempt === ID_ATTEMPTS - 1 ||
              !(error instanceof Error) ||
              !("code" in error) ||
              error.code !== "SQLITE_CONSTRAINT_PRIMARYKEY" ||
              !this.db
                .query<{ id: string }, [string]>("SELECT id FROM notifications WHERE id=?")
                .get(id)
            )
              throw error;
            continue;
          }
          const row = source.get(input.source_key);
          if (!row || row.expires_at <= now || row.created_at <= now - maximumAge) return null;
          const item = notification(row, maximumAge);
          if (inserted)
            recordNotificationAudit(this.db, "notification.created", item, { now: () => now });
          if (inserted && input.type === "agent.finished") {
            const superseded = this.db
              .query<Row, [string, string, string]>(
                `DELETE FROM notifications WHERE type='agent.finished'
                 AND (source_id=? OR source_id IN (${RELATED_SOURCES})) AND id<>? RETURNING ${COLUMNS}`,
              )
              .all(input.source_id, input.source_id, id);
            for (const previous of superseded)
              recordNotificationAudit(this.db, "notification.superseded", previous, {
                now: () => now,
              });
          }
          return item;
        }
        throw new Error("Notification ID allocation exhausted");
      })
      .immediate();
  }

  resolve(sourceKey: string): void {
    z.string().min(1).max(500).parse(sourceKey);
    this.resolveWhere("source_key=?", [sourceKey]);
  }

  resolveSource(type: string, sourceId: string): void {
    z.string().min(1).max(100).parse(type);
    z.string().min(1).max(256).parse(sourceId);
    this.resolveWhere("type=? AND source_id=?", [type, sourceId]);
  }

  list(
    limit = 50,
    offset = 0,
    unreadOnly = false,
    projectId?: string | null,
    actionOnly = false,
  ): NotificationPage {
    z.number().int().min(1).max(100).parse(limit);
    z.number().int().min(0).max(1000000).parse(offset);
    z.boolean().parse(unreadOnly);
    z.boolean().parse(actionOnly);
    if (projectId !== undefined && projectId !== null) z.string().min(1).max(256).parse(projectId);
    this.cleanup();
    const now = this.now();
    const maximumAge = this.maximumAge();
    const cutoff = now - maximumAge;
    const snoozeAware = hasHumanRequestSnooze(this.db);
    const project =
      projectId === undefined
        ? ""
        : projectId === null
          ? " AND project_id IS NULL"
          : " AND project_id=?";
    const qualifiedProject =
      projectId === undefined
        ? ""
        : projectId === null
          ? " AND n.project_id IS NULL"
          : " AND n.project_id=?";
    const projectBindings = projectId === undefined || projectId === null ? [] : [projectId];
    const snoozeFilter = snoozeAware ? ` AND ${NOT_SNOOZED}` : "";
    const snoozeBindings = snoozeAware ? [now, now] : [];
    const filter = `expires_at>? AND created_at>? AND dismissed_at IS NULL${project}${snoozeFilter} AND (${LATEST_FINISHED})${unreadOnly ? " AND read_at IS NULL" : ""}${actionOnly ? " AND requires_action=1" : ""}`;
    const rows = this.db
      .query<Row, (number | string)[]>(
        `SELECT ${COLUMNS} FROM notifications WHERE ${filter} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,
      )
      .all(now, cutoff, ...projectBindings, ...snoozeBindings, limit + 1, offset);
    const unread =
      this.db
        .query<{ count: number }, (number | string)[]>(
          `SELECT count(DISTINCT ${GROUP}) AS count FROM notifications WHERE expires_at>? AND created_at>? AND dismissed_at IS NULL${project}${snoozeFilter} AND read_at IS NULL AND (${LATEST_FINISHED})`,
        )
        .get(now, cutoff, ...projectBindings, ...snoozeBindings)?.count ?? 0;
    const snoozedRows =
      snoozeAware && offset === 0
        ? this.db
            .query<Row, (number | string)[]>(
              `SELECT ${QUALIFIED_COLUMNS},hr.snooze_until AS snooze_until
               FROM notifications n
               JOIN human_requests hr ON hr.id=n.source_id
               WHERE n.type='human.request'
                 AND n.expires_at>? AND n.created_at>? AND n.dismissed_at IS NULL
                 AND hr.status='pending' AND hr.expires_at>?
                 AND hr.snooze_until IS NOT NULL AND hr.snooze_until>?${qualifiedProject}
               ORDER BY hr.snooze_until ASC,n.created_at DESC,n.id DESC
               LIMIT 100`,
            )
            .all(now, cutoff, now, now, ...projectBindings)
        : [];
    return {
      notifications: rows.slice(0, limit).map((row) => notification(row, maximumAge)),
      snoozed: snoozedRows.map((row) => notification(row, maximumAge)),
      unread,
      has_more: rows.length > limit,
    };
  }

  update(id: string, raw: NotificationUpdate): OrcNotification {
    z.string().min(1).max(100).parse(id);
    const update = NotificationUpdateSchema.parse(raw);
    const now = this.now();
    const maximumAge = this.maximumAge();
    return this.db
      .transaction(() => {
        const before = this.db
          .query<Row, [string, number, number]>(
            `SELECT ${COLUMNS} FROM notifications WHERE id=? AND expires_at>? AND created_at>?`,
          )
          .get(id, now, now - maximumAge);
        if (!before) throw new NotFoundError("Notification", id);
        const result = this.db
          .query<
            Row,
            [
              number,
              number | null,
              number | null,
              number,
              number | null,
              number | null,
              string,
              number,
              number,
            ]
          >(
            `UPDATE notifications SET read_at=CASE WHEN ? THEN CASE WHEN ? IS NULL THEN NULL ELSE coalesce(read_at,?) END ELSE read_at END,
         dismissed_at=CASE WHEN ? THEN CASE WHEN ? IS NULL THEN NULL ELSE coalesce(dismissed_at,?) END ELSE dismissed_at END WHERE id=? AND expires_at>? AND created_at>?
         RETURNING ${COLUMNS}`,
          )
          .get(
            Number(update.read !== undefined),
            update.read ? now : null,
            update.read ? now : null,
            Number(update.dismissed !== undefined),
            update.dismissed ? now : null,
            update.dismissed ? now : null,
            id,
            now,
            now - maximumAge,
          );
        if (!result) throw new NotFoundError("Notification", id);
        const item = notification(result, maximumAge);
        if ((before.read_at === null) !== (result.read_at === null))
          recordNotificationAudit(
            this.db,
            result.read_at === null ? "notification.unread" : "notification.read",
            item,
            { now: () => now },
          );
        if ((before.dismissed_at === null) !== (result.dismissed_at === null))
          recordNotificationAudit(
            this.db,
            result.dismissed_at === null ? "notification.restored" : "notification.dismissed",
            item,
            { now: () => now },
          );
        return item;
      })
      .immediate();
  }

  markAllRead(projectId?: string | null, sessionId?: string): void {
    if (sessionId !== undefined) z.string().min(1).max(256).parse(sessionId);
    if (projectId !== undefined && projectId !== null) z.string().min(1).max(256).parse(projectId);
    const now = this.now();
    const cutoff = now - this.maximumAge();
    // A scoped inbox marks only what it shows; no filter keeps the global behaviour.
    const project =
      projectId === undefined
        ? ""
        : projectId === null
          ? " AND project_id IS NULL"
          : " AND project_id=?";
    const projectBindings = projectId === undefined || projectId === null ? [] : [projectId];
    const snoozeAware = hasHumanRequestSnooze(this.db);
    const snoozeFilter = snoozeAware ? ` AND ${NOT_SNOOZED}` : "";
    const snoozeBindings = snoozeAware ? [now, now] : [];
    const includeHandoffs = sessionId !== undefined && tableExists(this.db, "chat_threads");
    const sessionFilter =
      sessionId === undefined
        ? ""
        : ` AND (session_id=? OR session_id IN (${RELATED_SOURCES})${includeHandoffs ? ` OR (${ASSISTANT_RESULTS})` : ""})`;
    this.db
      .transaction(() => {
        const updated = this.db
          .query(
            `UPDATE notifications SET read_at=? WHERE read_at IS NULL AND dismissed_at IS NULL AND expires_at>? AND created_at>?${project}${snoozeFilter}${sessionFilter}`,
          )
          .run(
            now,
            now,
            cutoff,
            ...projectBindings,
            ...snoozeBindings,
            ...(sessionId === undefined ? [] : [sessionId, sessionId]),
            ...(includeHandoffs ? [sessionId] : []),
          );
        if (updated.changes)
          new AuditLog(this.db, { now: () => now }).record({
            action: "notification.read_all",
            subject_ids: [],
            snapshot: { count: updated.changes },
          });
      })
      .immediate();
  }

  /** A continuing session makes every alert about it stale; dismiss them all. */
  dismissSource(sourceId: string): number {
    z.string().min(1).max(256).parse(sourceId);
    const now = this.now();
    return this.db
      .transaction(() => {
        const rows = this.db
          .query<Row, [number, string, string, number, number]>(
            `UPDATE notifications SET dismissed_at=? WHERE (source_id=? OR source_id IN (${RELATED_SOURCES}))
             AND dismissed_at IS NULL AND expires_at>? AND created_at>?
             RETURNING ${COLUMNS}`,
          )
          .all(now, sourceId, sourceId, now, now - this.maximumAge());
        for (const row of rows)
          recordNotificationAudit(
            this.db,
            "notification.dismissed",
            notification(row, this.maximumAge()),
            {
              now: () => now,
            },
          );
        return rows.length;
      })
      .immediate();
  }

  cleanup(batchSize = 1000): number {
    z.number().int().min(1).max(10000).parse(batchSize);
    const maximumAge = this.maximumAge();
    const now = this.now();
    return this.db
      .transaction(() => {
        const idle = now - 86400000;
        this.db
          .query(`UPDATE notifications SET read_at=? WHERE id IN (
          SELECT n.id FROM notifications n WHERE n.level='done' AND n.requires_action=0 AND n.type<>'human.request'
          AND n.read_at IS NULL AND n.dismissed_at IS NULL AND n.created_at<=?
          AND n.session_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM notifications recent
            WHERE recent.session_id=n.session_id AND recent.created_at>?) LIMIT ?)`)
          .run(now, idle, idle, batchSize);
        const superseded = this.db
          .query<Row, [number]>(
            `DELETE FROM notifications WHERE id IN (SELECT id FROM notifications
             WHERE type='agent.finished' AND NOT (${LATEST_FINISHED}) LIMIT ?) RETURNING ${COLUMNS}`,
          )
          .all(batchSize);
        for (const row of superseded)
          recordNotificationAudit(this.db, "notification.superseded", row, { now: () => now });
        this.db
          .query(
            "UPDATE notifications SET expires_at=created_at+? WHERE id IN (SELECT id FROM notifications WHERE expires_at>created_at+? LIMIT ?)",
          )
          .run(maximumAge, maximumAge, batchSize);
        const expired = this.db
          .query<Row, [number, number]>(
            `DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE expires_at<=? ORDER BY expires_at LIMIT ?) RETURNING ${COLUMNS}`,
          )
          .all(now, batchSize - superseded.length);
        for (const row of expired)
          recordNotificationAudit(this.db, "notification.expired", row, { now: () => now });
        this.db
          .query(`DELETE FROM notification_session_sources WHERE source_id IN (
          SELECT source_id FROM notification_session_sources sources WHERE NOT EXISTS (
            SELECT 1 FROM notifications n WHERE n.type='agent.finished' AND n.source_id=sources.source_id) LIMIT ?)`)
          .run(batchSize - superseded.length - expired.length);
        return superseded.length + expired.length;
      })
      .immediate();
  }

  private resolveWhere(predicate: string, bindings: string[]): void {
    const now = this.now();
    const maximumAge = this.maximumAge();
    this.db
      .transaction(() => {
        const rows = this.db
          .query<Row, (string | number)[]>(
            `UPDATE notifications SET requires_action=0 WHERE ${predicate} AND requires_action=1 AND expires_at>? AND created_at>? RETURNING ${COLUMNS}`,
          )
          .all(...bindings, now, now - maximumAge);
        for (const row of rows)
          recordNotificationAudit(this.db, "notification.resolved", notification(row, maximumAge), {
            now: () => now,
          });
      })
      .immediate();
  }

  private maximumAge(): number {
    return z.number().int().min(1).max(3650).parse(this.retentionDays()) * 86400000;
  }
}
