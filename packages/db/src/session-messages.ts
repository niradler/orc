import type { Database } from "bun:sqlite";
import { ASSISTANT_ID } from "@orc/core/chat";
import { loadConfig } from "@orc/core/config";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orc/core/errors";
import { ulid } from "@orc/core/ids";
import {
  SESSION_MESSAGE_HOP_LIMIT,
  SESSION_MESSAGE_HOURLY_LIMIT,
  SESSION_MESSAGE_MAX_BODY,
  SESSION_MESSAGE_RETENTION_MS,
  type SessionDelivery,
  SessionDeliverySchema,
  type SessionMessage,
  type SessionMessageCreate,
  SessionMessageSchema,
  type SessionMessageSender,
  sessionMessageBackend,
  sessionMessageHookSupported,
} from "@orc/core/session-messages";
import { AuditLog, installAudit } from "./audit.js";
import { installChat } from "./chat.js";

type MessageRow = {
  id: string;
  project_id: string | null;
  target_session_id: string;
  target_native_id: string | null;
  target_backend: string;
  sender_kind: string;
  sender_session_id: string | null;
  sender_native_id: string | null;
  sender_backend: string | null;
  sender_label: string;
  sender_key: string;
  body: string;
  delivery?: string | null;
  position: number;
  hop: number;
  state: string;
  delivered_via: string | null;
  delivery_error: string | null;
  request_id: string | null;
  reply_to: string | null;
  created_at: number;
  updated_at: number;
  delivered_at: number | null;
};

type GatewayRow = {
  id: string;
  project_id: string | null;
  backend: string;
  runtime_session_id: string | null;
  execution_host?: string | null;
  status: string;
  title: string | null;
  chat?: boolean;
};

function normalizeHost(host: string | null | undefined): string {
  const value = host?.trim() ?? "";
  return !value || value === "local" ? "local" : value;
}

const NOTIFY =
  "CASE WHEN json_valid(delivery) THEN json_extract(delivery, '$.kind') END IS 'notify'";

export type ClaimOptions = {
  limit?: number;
};

function parseDelivery(raw: string | null | undefined): SessionDelivery | null {
  if (!raw) return null;
  try {
    return SessionDeliverySchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function toMessage(row: MessageRow): SessionMessage {
  return SessionMessageSchema.parse({
    ...row,
    delivery: parseDelivery(row.delivery),
    sender_kind: row.sender_kind,
    state: row.state,
    delivered_via: row.delivered_via,
  });
}

/** A peer grant authorizes delivery only. A private project belongs to the
 * persistent thread (including earlier handoffs) and its spawned sessions.
 * Project selection is not proof of ownership. Unbound operators retain access.
 */
export class AgentProjectAccess {
  private readonly blocked = new Set<string>();

  constructor(db: Database, caller?: string | null) {
    if (!caller) return;
    const sessions = new SessionMessageStore(db);
    let source: string | null = null;
    try {
      source = sessions.resolveSender(caller).session_id ?? null;
    } catch (error) {
      // Missing or ambiguous identities cannot own private projects.
      if (!(error instanceof NotFoundError || error instanceof ConflictError)) throw error;
    }
    const bindings = db
      .query<{ project_id: string }, [string | null, string | null, string, string | null]>(
        `WITH RECURSIVE lineage(id,depth) AS (
        SELECT COALESCE((SELECT spawned_from_session_id FROM gateway_sessions WHERE id=? AND substr(chat_id,1,10)='["channel"'),?),0
        UNION ALL
        SELECT json_extract(t.data,'$.spawnedBy.sessionId'),depth+1
        FROM lineage l JOIN chat_threads t ON t.id=l.id WHERE depth<8
      )
      SELECT project_id FROM (
        SELECT instance_id, project_id FROM assistant_bindings
        UNION ALL SELECT ?, ?
      )
      WHERE project_id IS NOT NULL AND instance_id IS NOT (
        SELECT json_extract(t.data,'$.assistant.id') FROM lineage l
        JOIN chat_threads t ON t.id=l.id
        WHERE json_extract(t.data,'$.assistant.id') IS NOT NULL
        ORDER BY depth LIMIT 1
      )`,
      )
      .all(source, source, ASSISTANT_ID, loadConfig().assistant_state?.project_id ?? null);
    for (const row of bindings) this.blocked.add(row.project_id);
  }

  // Only a manager gets its home by default. A worker can have inherited
  // access through its parent while still working in a different project.
  static homeProject(db: Database, caller: string) {
    let id: string | null | undefined;
    try {
      id = new SessionMessageStore(db).resolveSender(caller).session_id;
    } catch (error) {
      if (error instanceof NotFoundError) return;
      throw error;
    }
    if (!id) return;
    const row = db
      .query<{ id: string | null; name: string | null }, [string, string | null, string, string]>(
        `SELECT p.id, p.name
       FROM chat_threads t
       LEFT JOIN assistant_bindings b ON b.instance_id = json_extract(t.data,'$.assistant.id')
       LEFT JOIN projects p ON p.id = CASE WHEN json_extract(t.data,'$.assistant.id') = ?
         THEN ? ELSE b.project_id END
       WHERE t.id = COALESCE((SELECT spawned_from_session_id FROM gateway_sessions WHERE id = ? AND substr(chat_id,1,10)='["channel"'), ?)
         AND json_extract(t.data,'$.assistant.id') IS NOT NULL`,
      )
      .get(ASSISTANT_ID, loadConfig().assistant_state?.project_id ?? null, id, id);
    if (!row) return;
    if (!row.id || !row.name) throw new ForbiddenError("Persistent agent home is unavailable.");
    return { id: row.id, name: row.name };
  }

  get excludedProjectIds() {
    return [...this.blocked];
  }

  allows(projectId: string | null | undefined): boolean {
    return !projectId || !this.blocked.has(projectId);
  }

  require(projectId: string | null | undefined): void {
    if (!this.allows(projectId)) throw new ForbiddenError("Private agent project.");
  }
}

export class SessionMessageStore {
  constructor(
    readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    installAudit(db);
    installChat(db);
    db.exec(`CREATE TABLE IF NOT EXISTS session_messages (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      target_session_id TEXT NOT NULL,
      target_native_id TEXT,
      target_backend TEXT NOT NULL,
      sender_kind TEXT NOT NULL,
      sender_session_id TEXT,
      sender_native_id TEXT,
      sender_backend TEXT,
      sender_label TEXT NOT NULL,
      sender_key TEXT NOT NULL,
      body TEXT NOT NULL,
      delivery TEXT,
      position INTEGER NOT NULL,
      hop INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL,
      delivered_via TEXT,
      delivery_error TEXT,
      request_id TEXT,
      reply_to TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      delivered_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS session_messages_target_idx
      ON session_messages(target_session_id, state, position);
    CREATE INDEX IF NOT EXISTS session_messages_native_idx
      ON session_messages(target_native_id, target_backend, state, position);
    CREATE UNIQUE INDEX IF NOT EXISTS session_messages_request_idx
      ON session_messages(sender_key, request_id) WHERE request_id IS NOT NULL;`);
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(session_messages)")
      .all()
      .map((column) => column.name);
    if (!columns.includes("delivery"))
      db.exec("ALTER TABLE session_messages ADD COLUMN delivery TEXT");
    if (!columns.includes("reply_to"))
      db.exec("ALTER TABLE session_messages ADD COLUMN reply_to TEXT");
  }

  private audit(message: SessionMessage, action: string): void {
    new AuditLog(this.db, { now: this.now }).record({
      action,
      subject_ids: [message.id],
      project_id: message.project_id,
      session_id: message.sender_session_id,
      snapshot: {
        target_session_id: message.target_session_id,
        target_backend: message.target_backend,
        state: message.state,
        hop: message.hop,
        delivered_via: message.delivered_via,
      },
    });
  }

  private prune(): void {
    this.db
      .query(
        "DELETE FROM session_messages WHERE state IN ('delivered','cancelled','failed','interrupted') AND created_at < ?",
      )
      .run(this.now() - SESSION_MESSAGE_RETENTION_MS);
  }

  private linkedChatFor(row: GatewayRow): GatewayRow | null {
    const bySource = this.db
      .query<GatewayRow, [string]>(
        `SELECT id, json_extract(data,'$.projectId') AS project_id,
                json_extract(data,'$.backend') AS backend,
                json_extract(data,'$.runtimeId') AS runtime_session_id,
                json_extract(data,'$.host') AS execution_host, 'chat' AS status, title
         FROM chat_threads
         WHERE json_extract(data,'$.sourceId') = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(row.id);
    if (bySource) return { ...bySource, chat: true };
    if (!row.runtime_session_id) return null;
    const targetBackend = sessionMessageBackend(row.backend);
    const targetHost = normalizeHost(row.execution_host);
    const candidates = this.db
      .query<GatewayRow, [string]>(
        `SELECT id, json_extract(data,'$.projectId') AS project_id,
                json_extract(data,'$.backend') AS backend,
                json_extract(data,'$.runtimeId') AS runtime_session_id,
                json_extract(data,'$.host') AS execution_host, 'chat' AS status, title
         FROM chat_threads
         WHERE json_extract(data,'$.runtimeId') = ?
         ORDER BY updated_at DESC
         LIMIT 10`,
      )
      .all(row.runtime_session_id);
    const match = candidates.find(
      (candidate) =>
        sessionMessageBackend(candidate.backend) === targetBackend &&
        normalizeHost(candidate.execution_host) === targetHost,
    );
    return match ? { ...match, chat: true } : null;
  }

  private hasExecutionHostColumn(): boolean {
    return this.db
      .query<{ name: string }, []>("PRAGMA table_info(gateway_sessions)")
      .all()
      .some((column) => column.name === "execution_host");
  }

  private resolveSession(identifier: string): GatewayRow | null {
    const chat = this.db
      .query<GatewayRow, [string]>(
        `SELECT id, json_extract(data,'$.projectId') AS project_id,
                json_extract(data,'$.backend') AS backend,
                json_extract(data,'$.runtimeId') AS runtime_session_id,
                json_extract(data,'$.host') AS execution_host, 'chat' AS status, title
         FROM chat_threads WHERE id = ?`,
      )
      .get(identifier);
    if (chat) return { ...chat, chat: true };
    const hostExpr = this.hasExecutionHostColumn() ? "execution_host" : "NULL AS execution_host";
    const rows = this.db
      .query<GatewayRow, [string]>(
        `SELECT id, project_id, backend, runtime_session_id, ${hostExpr}, status, title
         FROM gateway_sessions
         WHERE id = ?1 OR runtime_session_id = ?1
         ORDER BY CASE WHEN status = 'stopped' THEN 1 ELSE 0 END,
                  COALESCE(last_activity_at, 0) DESC
         LIMIT 10`,
      )
      .all(identifier);
    if (rows.length > 1) {
      const live = rows.filter((row) => row.status !== "stopped");
      if (live.length === 1 && live[0]) {
        return this.linkedChatFor(live[0]) ?? live[0];
      }
      throw new ConflictError(
        "Session id matches more than one agent session; use the ORC session id instead",
      );
    }
    if (rows[0]) {
      return this.linkedChatFor(rows[0]) ?? rows[0];
    }
    const byRuntime = this.db
      .query<GatewayRow, [string]>(
        `SELECT id, json_extract(data,'$.projectId') AS project_id,
                json_extract(data,'$.backend') AS backend,
                json_extract(data,'$.runtimeId') AS runtime_session_id,
                json_extract(data,'$.host') AS execution_host, 'chat' AS status, title
         FROM chat_threads
         WHERE json_extract(data,'$.runtimeId') = ?
         ORDER BY updated_at DESC
         LIMIT 2`,
      )
      .all(identifier);
    if (byRuntime.length > 1) {
      throw new ConflictError(
        "Session id matches more than one agent session; use the ORC session id instead",
      );
    }
    return byRuntime[0] ? { ...byRuntime[0], chat: true } : null;
  }

  private senderKey(sender: SessionMessageSender): string {
    return sender.session_id ?? sender.label;
  }

  private hopFor(sender: SessionMessageSender): number {
    if (sender.kind !== "session" || !sender.session_id) return 0;
    // The chain continues from the highest hop this sender already received.
    const row = this.db
      .query<{ hop: number | null }, [string]>(
        `SELECT MAX(hop) AS hop FROM session_messages
         WHERE target_session_id = ? AND sender_kind = 'session'
           AND state IN ('delivered','delivering') AND hop > 0`,
      )
      .get(sender.session_id);
    const next = (row?.hop ?? 0) + 1;
    if (next > SESSION_MESSAGE_HOP_LIMIT)
      throw new ConflictError(
        `Message hop limit (${SESSION_MESSAGE_HOP_LIMIT}) reached; ask a human to relay this request`,
      );
    return next;
  }

  private checkRate(sender: SessionMessageSender, targetSessionId: string): void {
    // Human and channel relays are not part of an agent-to-agent conversation.
    if (sender.kind !== "session" && !(sender.kind === "system" && sender.session_id)) return;
    const key = this.senderKey(sender);
    const count = this.db
      .query<{ count: number }, [string, string, number]>(
        `SELECT COUNT(*) AS count FROM session_messages
         WHERE sender_key = ? AND target_session_id = ? AND created_at >= ?`,
      )
      .get(key, targetSessionId, this.now() - 60 * 60 * 1000);
    if ((count?.count ?? 0) >= SESSION_MESSAGE_HOURLY_LIMIT)
      throw new ConflictError(
        `Hourly message limit (${SESSION_MESSAGE_HOURLY_LIMIT}) reached for this sender and session`,
      );
  }

  /** Resolve a caller's native or ORC session id to the stored live-session identity. */
  resolveSender(
    identifier: string,
    kind: SessionMessageSender["kind"] = "session",
    label?: string,
  ): SessionMessageSender {
    const row = this.resolveSession(identifier);
    if (!row)
      throw new NotFoundError(
        "Session",
        `${identifier}. Start it, let ORC discover it, then retry`,
      );
    return {
      kind,
      session_id: row.id,
      native_id: row.runtime_session_id,
      backend: sessionMessageBackend(row.backend),
      label:
        label ??
        `session ${row.id} (${sessionMessageBackend(row.backend)}${row.title ? `, ${row.title}` : ""})`.slice(
          0,
          200,
        ),
    };
  }

  target(identifier: string): GatewayRow {
    const row = this.resolveSession(identifier);
    if (!row)
      throw new NotFoundError(
        "Session",
        `${identifier}. Start it, let ORC discover it, then retry`,
      );
    return row;
  }

  create(
    input: SessionMessageCreate,
    sender: SessionMessageSender,
    delivery?: SessionDelivery | null,
  ): SessionMessage {
    const normalizedSender = {
      ...sender,
      backend: sender.backend ? sessionMessageBackend(sender.backend) : sender.backend,
    };
    if (!input.session_id) throw new ValidationError("session_id or reply_to is required");
    return this.db
      .transaction(() => {
        const target = this.resolveSession(input.session_id as string);
        if (!target)
          throw new NotFoundError(
            "Session",
            `${input.session_id}. Start it, let ORC discover it, then retry`,
          );
        if (!target.chat && !target.runtime_session_id)
          throw new ConflictError(
            "That session has no agent session id yet; retry after it registers",
          );
        if (
          !target.chat &&
          target.status !== "stopped" &&
          !sessionMessageHookSupported(target.backend)
        )
          throw new ConflictError(
            `${sessionMessageBackend(target.backend)} sessions cannot receive messages while running; send after the session ends`,
          );
        const senderKey = this.senderKey(normalizedSender);
        if (input.request_id) {
          const existing = this.db
            .query<MessageRow, [string, string]>(
              "SELECT * FROM session_messages WHERE sender_key = ? AND request_id = ?",
            )
            .get(senderKey, input.request_id);
          if (existing) {
            const message = toMessage(existing);
            if (message.target_session_id !== target.id)
              throw new ConflictError("Request id was already used for a different session");
            return message;
          }
        }
        this.prune();
        this.checkRate(normalizedSender, target.id);
        const hop = this.hopFor(normalizedSender);
        const position =
          this.db
            .query<{ position: number | null }, [string]>(
              "SELECT MAX(position) AS position FROM session_messages WHERE target_session_id = ? AND state = 'queued'",
            )
            .get(target.id)?.position ?? -1;
        const now = this.now();
        const parsedDelivery = delivery ? SessionDeliverySchema.parse(delivery) : null;
        const message: SessionMessage = SessionMessageSchema.parse({
          id: ulid(),
          project_id: target.project_id,
          target_session_id: target.id,
          target_native_id: target.runtime_session_id,
          target_backend: sessionMessageBackend(target.backend),
          sender_kind: normalizedSender.kind,
          sender_session_id: normalizedSender.session_id ?? null,
          sender_native_id: normalizedSender.native_id ?? null,
          sender_backend: normalizedSender.backend ?? null,
          sender_label: normalizedSender.label,
          body: input.body,
          delivery: parsedDelivery,
          position: position + 1,
          hop,
          state: "queued",
          delivered_via: null,
          delivery_error: null,
          request_id: input.request_id ?? null,
          reply_to: input.reply_to ?? null,
          created_at: now,
          updated_at: now,
          delivered_at: null,
        });
        this.db
          .query(
            `INSERT INTO session_messages
             (id,project_id,target_session_id,target_native_id,target_backend,sender_kind,
              sender_session_id,sender_native_id,sender_backend,sender_label,sender_key,body,delivery,
              position,hop,state,delivered_via,delivery_error,request_id,reply_to,created_at,updated_at,delivered_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            message.id,
            message.project_id,
            message.target_session_id,
            message.target_native_id,
            message.target_backend,
            message.sender_kind,
            message.sender_session_id,
            message.sender_native_id,
            message.sender_backend,
            message.sender_label,
            senderKey,
            message.body,
            parsedDelivery ? JSON.stringify(parsedDelivery) : null,
            message.position,
            message.hop,
            message.state,
            message.delivered_via,
            message.delivery_error,
            message.request_id,
            message.reply_to,
            message.created_at,
            message.updated_at,
            message.delivered_at,
          );
        this.audit(message, "session_message.created");
        return message;
      })
      .immediate();
  }

  /**
   * The durable spawn request a child answers with reply_to. Recorded as already
   * delivered — the spawn prompt itself is the delivery — and bypasses hop/rate
   * limits because it is lineage, not conversation. Lookup-first keeps restarts idempotent.
   */
  spawnRequest(input: {
    target: {
      id: string;
      projectId?: string | null | undefined;
      backend: string;
      runtimeId?: string | null | undefined;
    };
    parent: SessionMessageSender;
    body: string;
  }): SessionMessage {
    const senderKey = this.senderKey(input.parent);
    const requestId = `spawn:${input.target.id}`.slice(0, 128);
    return this.db
      .transaction(() => {
        const existing = this.db
          .query<MessageRow, [string, string]>(
            "SELECT * FROM session_messages WHERE sender_key = ? AND request_id = ?",
          )
          .get(senderKey, requestId);
        if (existing) return toMessage(existing);
        const now = this.now();
        const message: SessionMessage = SessionMessageSchema.parse({
          id: ulid(),
          project_id: input.target.projectId ?? null,
          target_session_id: input.target.id,
          target_native_id: input.target.runtimeId ?? null,
          target_backend: sessionMessageBackend(input.target.backend),
          sender_kind: input.parent.kind,
          sender_session_id: input.parent.session_id ?? null,
          sender_native_id: input.parent.native_id ?? null,
          sender_backend: input.parent.backend ?? null,
          sender_label: input.parent.label,
          body: input.body.slice(0, SESSION_MESSAGE_MAX_BODY) || "(spawn request)",
          delivery: null,
          position: 0,
          hop: 0,
          state: "delivered",
          delivered_via: "chat",
          delivery_error: null,
          request_id: requestId,
          reply_to: null,
          created_at: now,
          updated_at: now,
          delivered_at: now,
        });
        this.db
          .query(
            `INSERT INTO session_messages
             (id,project_id,target_session_id,target_native_id,target_backend,sender_kind,
              sender_session_id,sender_native_id,sender_backend,sender_label,sender_key,body,delivery,
              position,hop,state,delivered_via,delivery_error,request_id,reply_to,created_at,updated_at,delivered_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            message.id,
            message.project_id,
            message.target_session_id,
            message.target_native_id,
            message.target_backend,
            message.sender_kind,
            message.sender_session_id,
            message.sender_native_id,
            message.sender_backend,
            message.sender_label,
            senderKey,
            message.body,
            null,
            message.position,
            message.hop,
            message.state,
            message.delivered_via,
            message.delivery_error,
            message.request_id,
            message.reply_to,
            message.created_at,
            message.updated_at,
            message.delivered_at,
          );
        this.audit(message, "session_message.created");
        return message;
      })
      .immediate();
  }

  take(id: string): boolean {
    return (
      this.db
        .query(
          "UPDATE session_messages SET state = 'delivering', updated_at = ? WHERE id = ? AND state = 'queued'",
        )
        .run(this.now(), id).changes > 0
    );
  }

  release(id: string): void {
    this.db
      .query(
        "UPDATE session_messages SET state = 'queued', updated_at = ? WHERE id = ? AND state = 'delivering'",
      )
      .run(this.now(), id);
  }

  get(id: string): SessionMessage {
    const row = this.db
      .query<MessageRow, [string]>("SELECT * FROM session_messages WHERE id = ?")
      .get(id);
    if (!row) throw new NotFoundError("Session message", id);
    return toMessage(row);
  }

  list(sessionId: string, limit = 100): SessionMessage[] {
    return this.db
      .query<MessageRow, [string, number]>(
        `SELECT * FROM session_messages WHERE target_session_id = ?
         ORDER BY CASE state WHEN 'queued' THEN 0 WHEN 'delivering' THEN 1 ELSE 2 END,
                  position, created_at DESC
         LIMIT ?`,
      )
      .all(sessionId, Math.min(Math.max(limit, 1), 500))
      .map(toMessage);
  }

  hasPendingForSession(ids: readonly string[]): boolean {
    return ids.some((id) =>
      Boolean(
        this.db
          .query(
            `SELECT 1 FROM session_messages WHERE target_session_id = ? AND state IN ('queued', 'delivering') AND NOT ${NOTIFY} LIMIT 1`,
          )
          .get(id),
      ),
    );
  }

  queued(sessionId: string): SessionMessage[] {
    return this.db
      .query<MessageRow, [string]>(
        `SELECT * FROM session_messages WHERE target_session_id = ? AND state = 'queued' AND NOT ${NOTIFY} ORDER BY position, created_at`,
      )
      .all(sessionId)
      .map(toMessage);
  }

  cancel(id: string): SessionMessage {
    return this.db
      .transaction(() => {
        const message = this.get(id);
        if (message.state === "cancelled") return message;
        if (message.state !== "queued")
          throw new ConflictError("Only a queued message can be cancelled");
        const now = this.now();
        this.db
          .query(
            "UPDATE session_messages SET state = 'cancelled', updated_at = ? WHERE id = ? AND state = 'queued'",
          )
          .run(now, id);
        const cancelled = this.get(id);
        this.audit(cancelled, "session_message.cancelled");
        return cancelled;
      })
      .immediate();
  }

  move(id: string, direction: "up" | "down"): SessionMessage {
    return this.db
      .transaction(() => {
        const message = this.get(id);
        if (message.state !== "queued") throw new ConflictError("Only a queued message can move");
        const rows = this.queued(message.target_session_id);
        const index = rows.findIndex((row) => row.id === id);
        const neighbour = rows[index + (direction === "up" ? -1 : 1)];
        if (index < 0 || !neighbour) return message;
        const now = this.now();
        this.db
          .query("UPDATE session_messages SET position = ?, updated_at = ? WHERE id = ?")
          .run(neighbour.position, now, message.id);
        this.db
          .query("UPDATE session_messages SET position = ?, updated_at = ? WHERE id = ?")
          .run(message.position, now, neighbour.id);
        return this.get(id);
      })
      .immediate();
  }

  /** Atomically take queued messages for the next safe delivery point of a session. */
  claim(
    targetBackend: string,
    targetNativeId: string,
    options: ClaimOptions = {},
  ): SessionMessage[] {
    return this.db
      .transaction(() => {
        const rows = this.db
          .query<MessageRow, [string, string, number]>(
            `SELECT * FROM session_messages
             WHERE target_native_id = ? AND target_backend = ? AND state = 'queued' AND NOT ${NOTIFY}
             ORDER BY position, created_at LIMIT ?`,
          )
          .all(targetNativeId, sessionMessageBackend(targetBackend), options.limit ?? 10);
        const now = this.now();
        for (const row of rows)
          this.db
            .query(
              "UPDATE session_messages SET state = 'delivering', updated_at = ? WHERE id = ? AND state = 'queued'",
            )
            .run(now, row.id);
        return rows.map((row) => toMessage({ ...row, state: "delivering" }));
      })
      .immediate();
  }

  /** Claim by ORC session id, for resuming a stopped session whose chat runtime differs. */
  claimTarget(sessionId: string, options: ClaimOptions = {}): SessionMessage[] {
    return this.db
      .transaction(() => {
        const rows = this.db
          .query<MessageRow, [string, number]>(
            `SELECT * FROM session_messages
             WHERE target_session_id = ? AND state = 'queued' AND NOT ${NOTIFY}
             ORDER BY position, created_at LIMIT ?`,
          )
          .all(sessionId, options.limit ?? 10);
        const now = this.now();
        for (const row of rows)
          this.db
            .query(
              "UPDATE session_messages SET state = 'delivering', updated_at = ? WHERE id = ? AND state = 'queued'",
            )
            .run(now, row.id);
        return rows.map((row) => toMessage({ ...row, state: "delivering" }));
      })
      .immediate();
  }

  claimNotify(sessionIds: string[]): SessionMessage[] {
    const ids = [...new Set(sessionIds.filter(Boolean))];
    if (!ids.length) return [];
    const marks = ids.map(() => "?").join(",");
    const now = this.now();
    return this.db
      .query<MessageRow, (string | number)[]>(
        `UPDATE session_messages SET state = 'delivering', updated_at = ?
         WHERE target_session_id IN (${marks}) AND state = 'queued' AND ${NOTIFY}
         RETURNING *`,
      )
      .all(now, ...ids)
      .sort((a, b) => a.created_at - b.created_at || a.position - b.position)
      .map(toMessage);
  }

  deliver(ids: string[], via: SessionMessage["delivered_via"]): void {
    if (!ids.length || !via) return;
    const now = this.now();
    this.db
      .transaction(() => {
        for (const id of ids)
          this.db
            .query(
              "UPDATE session_messages SET state = 'delivered', delivered_via = ?, delivered_at = ?, updated_at = ? WHERE id = ? AND state = 'delivering'",
            )
            .run(via, now, now, id);
      })
      .immediate();
  }

  failed(ids: string[], error: string): void {
    if (!ids.length) return;
    const now = this.now();
    this.db
      .transaction(() => {
        for (const id of ids)
          this.db
            .query(
              "UPDATE session_messages SET state = 'failed', delivery_error = ?, updated_at = ? WHERE id = ? AND state IN ('queued','delivering')",
            )
            .run(error.slice(0, 2000), now, id);
      })
      .immediate();
  }

  interrupted(ids: string[], error = "ORC restarted while delivering this message"): void {
    if (!ids.length) return;
    const now = this.now();
    this.db
      .transaction(() => {
        for (const id of ids)
          this.db
            .query(
              "UPDATE session_messages SET state = 'interrupted', delivery_error = ?, updated_at = ? WHERE id = ? AND state = 'delivering'",
            )
            .run(error, now, id);
      })
      .immediate();
  }

  /** Mark rows abandoned by a previous ORC process; they are never retried. */
  interruptInFlight(): number {
    const now = this.now();
    this.db
      .query(
        `UPDATE session_messages SET state = 'queued', updated_at = ? WHERE state = 'delivering' AND ${NOTIFY}`,
      )
      .run(now);
    return this.db
      .query(
        "UPDATE session_messages SET state = 'interrupted', delivery_error = 'ORC restarted while delivering this message', updated_at = ? WHERE state = 'delivering'",
      )
      .run(now).changes;
  }

  /** Messages delivered to a target (chat or native id) at or after `since`. */
  deliveredRequests(input: {
    sessionId: string;
    nativeId?: string | null;
    since: number;
  }): { id: string; sender_session_id: string | null; sender_kind: string }[] {
    return this.db
      .query<
        { id: string; sender_session_id: string | null; sender_kind: string },
        [string, string | null, string | null, number]
      >(
        `SELECT id, sender_session_id, sender_kind FROM session_messages
         WHERE (target_session_id = ? OR (? IS NOT NULL AND target_native_id = ?))
           AND state IN ('delivered','delivering')
           AND delivered_at >= ?`,
      )
      .all(input.sessionId, input.nativeId ?? null, input.nativeId ?? null, input.since);
  }

  /**
   * True when `senderSessionId` has a durable reply for every one of these requests.
   * Queued and in-flight replies count, so a restart or a not-yet-delivered answer
   * still suppresses the duplicate automatic forward; one answered request in a
   * multi-request batch does not.
   */
  hasReplyForRequest(input: {
    senderSessionId: string;
    targetSessionId: string;
    requestIds: readonly string[];
  }): boolean {
    if (!input.requestIds.length) return false;
    const requestIds = [...new Set(input.requestIds)];
    const placeholders = requestIds.map(() => "?").join(",");
    const row = this.db
      .query<{ answered: number }, string[]>(
        `SELECT COUNT(DISTINCT reply_to) AS answered FROM session_messages
         WHERE sender_session_id = ?
           AND (target_session_id = ? OR target_native_id = ?)
           AND state IN ('delivered','queued','delivering')
           AND reply_to IN (${placeholders})`,
      )
      .get(input.senderSessionId, input.targetSessionId, input.targetSessionId, ...requestIds);
    return (row?.answered ?? 0) >= requestIds.length;
  }

  /** Destinations with queued messages, for idle or exited session delivery. */
  pendingTargets(): string[] {
    return this.db
      .query<{ target_session_id: string }, []>(
        `SELECT DISTINCT target_session_id FROM session_messages WHERE state = 'queued' AND NOT ${NOTIFY}`,
      )
      .all()
      .map((row) => row.target_session_id);
  }
}
