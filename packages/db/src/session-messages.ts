import type { Database } from "bun:sqlite";
import { ASSISTANT_ID } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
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
} from "@orcai/core/session-messages";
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

const LIVE_RESULT = `LEFT JOIN session_result_reservations r ON r.request_id = q.id
           LEFT JOIN session_messages m ON m.id = r.message_id
             AND m.state NOT IN ('failed','cancelled','interrupted')`;

/** A request another session gave to the target; one that was cut off still counts as given. */
const CHILD_REQUEST = `q.sender_kind <> 'system'
           AND q.state IN ('delivered','interrupted','failed')
           AND (CASE WHEN json_valid(q.delivery) THEN json_extract(q.delivery, '$.kind') END) IS NOT 'notify'`;

/** A message that stopped before the child saw it; a terminal leaves only its delivery state. */
const NEVER_SHOWN = `(q.state IN ('interrupted','failed') AND COALESCE(
             (SELECT instr(c.data, q.id) = 0 AND NOT EXISTS (
                SELECT 1 FROM chat_activity a WHERE a.thread_id = c.id AND instr(a.data, q.id) > 0)
              FROM chat_threads c WHERE c.id = q.target_session_id),
             q.state = 'failed'))`;

/** Marks a queued fallback cancelled because an explicit reply took its request. */
const SUPERSEDED_ERROR = "superseded by an explicit reply";

/** A terminal child's finished result; `reply` identifies the text the parent may read. */
export type HeldResult = { childId: string; eventId: string; reply: string | null };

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
 * persistent thread (including earlier handoffs), its spawned sessions, and
 * ORC's own task-loop workers that run in that project. Project selection is
 * not proof of ownership. Unbound operators retain access.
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
      SELECT b.project_id FROM (
        SELECT instance_id, project_id FROM assistant_bindings
        UNION ALL SELECT ?, ?
      ) b
      WHERE b.project_id IS NOT NULL AND b.instance_id IS NOT (
        SELECT json_extract(t.data,'$.assistant.id') FROM lineage l
        JOIN chat_threads t ON t.id=l.id
        WHERE json_extract(t.data,'$.assistant.id') IS NOT NULL
        ORDER BY depth LIMIT 1
      )
      AND NOT EXISTS (
        SELECT 1 FROM lineage l
        JOIN gateway_sessions gs ON gs.id = l.id
        WHERE gs.chat_id = '__task-loop__'
          AND gs.project_id = b.project_id
      )`,
      )
      .all(source, source, ASSISTANT_ID, loadConfig().assistant_state?.project_id ?? null);
    for (const row of bindings) this.blocked.add(row.project_id);
  }

  // Only a manager gets its home by default. A worker can have inherited
  // access through its parent while still working in a different project.
  // ORC task-loop workers are created for one project, so that project is theirs.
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
    if (row) {
      if (!row.id || !row.name) throw new ForbiddenError("Persistent agent home is unavailable.");
      return { id: row.id, name: row.name };
    }
    const worker = db
      .query<{ id: string; name: string }, [string, string, string | null]>(
        `WITH RECURSIVE lineage(id,depth) AS (
          SELECT COALESCE((SELECT spawned_from_session_id FROM gateway_sessions WHERE id=? AND substr(chat_id,1,10)='["channel"'),?),0
          UNION ALL
          SELECT json_extract(t.data,'$.spawnedBy.sessionId'),depth+1
          FROM lineage l JOIN chat_threads t ON t.id=l.id WHERE depth<8
        )
        SELECT p.id, p.name
        FROM lineage l
        JOIN gateway_sessions gs ON gs.id = l.id
        JOIN projects p ON p.id = gs.project_id
        JOIN (
          SELECT project_id FROM assistant_bindings WHERE project_id IS NOT NULL
          UNION ALL SELECT ?
        ) b ON b.project_id = gs.project_id
        WHERE gs.chat_id = '__task-loop__'
        ORDER BY l.depth
        LIMIT 1`,
      )
      .get(id, id, loadConfig().assistant_state?.project_id ?? null);
    if (!worker) return;
    if (!worker.id || !worker.name)
      throw new ForbiddenError("Persistent agent home is unavailable.");
    return { id: worker.id, name: worker.name };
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
      ON session_messages(sender_key, request_id) WHERE request_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS session_result_reservations (
      request_id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      superseded_message_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_result_reservations_message_idx
      ON session_result_reservations(message_id);`);
    const columns = db
      .query<{ name: string }, []>("PRAGMA table_info(session_messages)")
      .all()
      .map((column) => column.name);
    if (!columns.includes("delivery"))
      db.exec("ALTER TABLE session_messages ADD COLUMN delivery TEXT");
    if (!columns.includes("reply_to"))
      db.exec("ALTER TABLE session_messages ADD COLUMN reply_to TEXT");
    const reservationColumns = db
      .query<{ name: string }, []>("PRAGMA table_info(session_result_reservations)")
      .all()
      .map((column) => column.name);
    if (!reservationColumns.includes("superseded_message_id"))
      db.exec("ALTER TABLE session_result_reservations ADD COLUMN superseded_message_id TEXT");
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

  /** Old requests whose child still exists and has not answered its parent. */
  private unansweredBefore(before: number): string[] {
    return this.db
      .query<{ id: string }, [number]>(
        `SELECT q.id FROM session_messages q ${LIVE_RESULT}
         WHERE q.created_at < ? AND ${CHILD_REQUEST} AND NOT ${NEVER_SHOWN} AND m.id IS NULL
           AND (EXISTS (SELECT 1 FROM chat_threads c INDEXED BY chat_threads_parent_idx
                  WHERE json_valid(c.data) AND c.id = q.target_session_id
                    AND json_extract(c.data, '$.spawnedBy.sessionId')
                      IN (q.sender_session_id, q.sender_native_id))
                OR EXISTS (SELECT 1 FROM gateway_sessions g
                  WHERE g.id = q.target_session_id
                    AND g.spawned_from_session_id IN (q.sender_session_id, q.sender_native_id)))`,
      )
      .all(before)
      .map((row) => row.id);
  }

  private prune(): void {
    const before = this.now() - SESSION_MESSAGE_RETENTION_MS;
    this.db
      .query(
        `DELETE FROM session_messages
         WHERE state IN ('delivered','cancelled','failed','interrupted') AND created_at < ?
           AND id NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(before, JSON.stringify(this.unansweredBefore(before)));
    this.db
      .query(
        `DELETE FROM session_result_reservations
         WHERE CASE kind WHEN 'held' THEN request_id ELSE message_id END
           NOT IN (SELECT id FROM session_messages)`,
      )
      .run();
  }

  private linkedChatFor(row: GatewayRow): GatewayRow | null {
    const bySource = this.db
      .query<GatewayRow, [string]>(
        `SELECT id, json_extract(data,'$.projectId') AS project_id,
                json_extract(data,'$.backend') AS backend,
                json_extract(data,'$.runtimeId') AS runtime_session_id,
                json_extract(data,'$.host') AS execution_host, 'chat' AS status, title
         FROM chat_threads
         WHERE json_valid(data) AND json_extract(data,'$.sourceId') = ?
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
         WHERE json_valid(data) AND json_extract(data,'$.runtimeId') = ?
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
         WHERE json_valid(data) AND json_extract(data,'$.runtimeId') = ?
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

  private hopFor(
    sender: SessionMessageSender,
    replyTo: string | null | undefined,
    triggerHop: number,
  ): number {
    if (sender.kind !== "session" || !sender.session_id) return 0;
    // A correlated reply continues the chain from the request it answers; an
    // uncorrelated send continues the chain that triggered the sender's turn.
    const depth = replyTo
      ? (this.db
          .query<{ hop: number }, [string]>("SELECT hop FROM session_messages WHERE id = ?")
          .get(replyTo)?.hop ?? 0)
      : triggerHop;
    const next = depth + 1;
    if (next > SESSION_MESSAGE_HOP_LIMIT)
      throw new ConflictError(
        `Message hop limit (${SESSION_MESSAGE_HOP_LIMIT}) reached; ask a human to relay this request`,
      );
    return next;
  }

  /** Highest hop among the given message ids; 0 when none encode a chain depth. */
  triggerHopForRequests(ids: readonly string[]): number {
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return 0;
    const row = this.db
      .query<{ hop: number | null }, string[]>(
        `SELECT MAX(hop) AS hop FROM session_messages
         WHERE id IN (${unique.map(() => "?").join(",")})`,
      )
      .get(...unique);
    return row?.hop ?? 0;
  }

  /**
   * Highest hop of session messages delivered to a target that could have
   * triggered its current turn. With a proven window only messages delivered
   * since it count; otherwise just the in-flight rows, which a restart
   * interrupts so a later human turn starts a fresh chain.
   */
  triggerHopForTarget(sessionId: string, since: number | null): number {
    const row =
      since === null
        ? this.db
            .query<{ hop: number | null }, [string]>(
              `SELECT MAX(hop) AS hop FROM session_messages
               WHERE target_session_id = ? AND sender_kind = 'session'
                 AND hop > 0 AND state = 'delivering' AND NOT ${NOTIFY}`,
            )
            .get(sessionId)
        : this.db
            .query<{ hop: number | null }, [string, number]>(
              `SELECT MAX(hop) AS hop FROM session_messages
               WHERE target_session_id = ? AND sender_kind = 'session'
                 AND hop > 0 AND NOT ${NOTIFY}
                 AND (state = 'delivering'
                      OR (state = 'delivered' AND delivered_at >= ?))`,
            )
            .get(sessionId, since);
    return row?.hop ?? 0;
  }

  private checkRate(sender: SessionMessageSender, targetSessionId: string): void {
    // Human and channel relays are not part of an agent-to-agent conversation.
    if (sender.kind !== "session" && !(sender.kind === "system" && sender.session_id)) return;
    const key = this.senderKey(sender);
    const count = this.db
      .query<{ count: number }, [string, string, number]>(
        `SELECT COUNT(*) AS count FROM session_messages
         WHERE sender_key = ? AND target_session_id = ? AND created_at >= ?
           AND CASE WHEN json_valid(delivery) THEN json_extract(delivery, '$.kind') END IS NOT 'child_outcome'`,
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
    fallbackRequests?: readonly string[],
    triggerHop = 0,
  ): SessionMessage {
    return this.enqueue(input, sender, delivery, fallbackRequests, triggerHop).message;
  }

  /** Decide inside the insertion transaction whether the caller owns the wake-up. */
  enqueue(
    input: SessionMessageCreate,
    sender: SessionMessageSender,
    delivery?: SessionDelivery | null,
    fallbackRequests?: readonly string[],
    triggerHop = 0,
  ): { message: SessionMessage; created: boolean } {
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
          !input.reply_to &&
          delivery?.kind !== "child_outcome" &&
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
            if (
              normalizedSender.kind !== "system" &&
              (message.body !== input.body ||
                message.reply_to !== (input.reply_to ?? null) ||
                (message.delivery?.kind === "notify") !== (delivery?.kind === "notify"))
            )
              throw new ConflictError("Request id was already used for a different message");
            if (fallbackRequests?.length)
              this.reserveResult(
                message.id,
                { requestIds: fallbackRequests, kind: "fallback" },
                this.now(),
              );
            return { message, created: false };
          }
        }
        const now = this.now();
        const parsedDelivery = delivery ? SessionDeliverySchema.parse(delivery) : null;
        // Notify is an FYI, never an answer. For a real answer, if the request
        // already has an explicit reply, return that receipt instead of enqueueing
        // a duplicate. An automatic fallback is not an answer, so a reply still goes.
        const held =
          input.reply_to && parsedDelivery?.kind !== "notify"
            ? this.resultHolder(input.reply_to)
            : null;
        if (
          held &&
          held.state !== null &&
          !["failed", "cancelled", "interrupted"].includes(held.state) &&
          held.kind !== "fallback"
        ) {
          const receipt = this.get(held.message_id);
          if (
            receipt.sender_session_id !== normalizedSender.session_id ||
            receipt.target_session_id !== target.id
          )
            throw new ConflictError("The reserved result belongs to another session");
          return { message: receipt, created: false };
        }
        this.prune();
        if (parsedDelivery?.kind !== "child_outcome") this.checkRate(normalizedSender, target.id);
        const hop =
          normalizedSender.kind === "system" && fallbackRequests?.length
            ? this.triggerHopForRequests(fallbackRequests)
            : this.hopFor(normalizedSender, input.reply_to, triggerHop);
        const position =
          this.db
            .query<{ position: number | null }, [string]>(
              "SELECT MAX(position) AS position FROM session_messages WHERE target_session_id = ? AND state = 'queued'",
            )
            .get(target.id)?.position ?? -1;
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
        // A notify-mode delivery is an FYI, not an answer, so it never reserves.
        if (message.reply_to && parsedDelivery?.kind !== "notify")
          this.reserveResult(message.id, { requestIds: [message.reply_to], kind: "reply" }, now);
        if (fallbackRequests?.length)
          this.reserveResult(message.id, { requestIds: fallbackRequests, kind: "fallback" }, now);
        return { message, created: true };
      })
      .immediate();
  }

  /** The reservation holder for a request, with its message state (null if gone). */
  private resultHolder(
    requestId: string,
  ): { message_id: string; kind: string; state: string | null } | null {
    return (
      this.db
        .query<{ message_id: string; kind: string; state: string | null }, [string]>(
          `SELECT r.message_id, r.kind, m.state AS state
             FROM session_result_reservations r
             LEFT JOIN session_messages m ON m.id = r.message_id
            WHERE r.request_id = ?`,
        )
        .get(requestId) ?? null
    );
  }

  /**
   * One durable result per (child session, source request id). An explicit reply
   * replaces a queued automatic fallback for the same request; the fallback is
   * cancelled once nothing else depends on it. A failed, cancelled or interrupted
   * result releases its requests so a later notification can still answer them.
   */
  private reserveResult(
    messageId: string,
    input: { requestIds: readonly string[]; kind: "reply" | "fallback" },
    now: number,
  ): void {
    const ids = [...new Set(input.requestIds.filter((id) => id && id !== messageId))];
    for (const requestId of ids) {
      const existing = this.resultHolder(requestId);
      if (!existing) {
        this.db
          .query(
            "INSERT INTO session_result_reservations (request_id, message_id, kind, created_at) VALUES (?,?,?,?)",
          )
          .run(requestId, messageId, input.kind, now);
        continue;
      }
      const live =
        existing.state !== null && !["failed", "cancelled", "interrupted"].includes(existing.state);
      // A dead holder (failed/cancelled/interrupted) no longer answers the request.
      if (!live) {
        this.db
          .query(
            "UPDATE session_result_reservations SET message_id = ?, kind = ?, superseded_message_id = NULL, created_at = ? WHERE request_id = ?",
          )
          .run(messageId, input.kind, now, requestId);
        continue;
      }
      // A fallback never displaces a live result; an explicit reply does. Record
      // the displaced fallback so its request can be revived if the reply dies.
      if (input.kind !== "reply" || existing.kind !== "fallback") continue;
      this.db
        .query(
          "UPDATE session_result_reservations SET message_id = ?, kind = 'reply', superseded_message_id = ? WHERE request_id = ?",
        )
        .run(messageId, existing.message_id, requestId);
      this.releaseFallback(existing.message_id, now);
    }
  }

  /** Cancel a queued fallback that has been fully superseded by explicit replies. */
  private releaseFallback(fallbackId: string, now: number): void {
    const remaining = this.db
      .query<{ reserved: number }, [string]>(
        "SELECT COUNT(*) AS reserved FROM session_result_reservations WHERE message_id = ?",
      )
      .get(fallbackId)?.reserved;
    if (remaining) return;
    this.db
      .query(
        "UPDATE session_messages SET state = 'cancelled', delivery_error = ?, updated_at = ? WHERE id = ? AND state = 'queued'",
      )
      .run(SUPERSEDED_ERROR, now, fallbackId);
  }

  /**
   * Release the requests held by messages that will never be delivered. When the
   * dead message was an explicit reply that displaced a queued fallback, revive
   * that fallback instead of leaving the request silently unanswered: the parent
   * must still learn the child's result. A pruned fallback leaves the request open.
   */
  private releaseResults(messageIds: readonly string[]): void {
    const now = this.now();
    for (const id of messageIds) {
      const holder = this.db
        .query<{ state: string }, [string]>("SELECT state FROM session_messages WHERE id = ?")
        .get(id);
      // A delivered result still answers its request; only a dead one releases.
      if (holder && !["failed", "cancelled", "interrupted"].includes(holder.state)) continue;
      const reservations = this.db
        .query<{ request_id: string; superseded_message_id: string | null }, [string]>(
          "SELECT request_id, superseded_message_id FROM session_result_reservations WHERE message_id = ?",
        )
        .all(id);
      for (const reservation of reservations) {
        if (
          reservation.superseded_message_id &&
          this.reviveSupersededFallback(
            reservation.request_id,
            reservation.superseded_message_id,
            now,
          )
        )
          continue;
        this.db
          .query("DELETE FROM session_result_reservations WHERE request_id = ? AND message_id = ?")
          .run(reservation.request_id, id);
      }
    }
  }

  /**
   * Put a request back on the fallback row an explicit reply displaced, restoring
   * the fallback to the queue so the original turn-end result is delivered once.
   * Only a still-existing row cancelled with the superseded marker is revived.
   */
  private reviveSupersededFallback(requestId: string, fallbackId: string, now: number): boolean {
    const restored = this.db
      .query(
        "UPDATE session_messages SET state = 'queued', delivery_error = NULL, updated_at = ? WHERE id = ? AND state = 'cancelled' AND delivery_error = ?",
      )
      .run(now, fallbackId, SUPERSEDED_ERROR).changes;
    if (!restored) return false;
    this.db
      .query(
        "UPDATE session_result_reservations SET message_id = ?, kind = 'fallback', superseded_message_id = NULL WHERE request_id = ?",
      )
      .run(fallbackId, requestId);
    return true;
  }

  /** The parent's requests this child was given and has not answered, oldest first. */
  openRequestsFrom(input: {
    parentIds: readonly string[];
    childId: string;
    childNativeId?: string | null;
    /** Requests the current turn was started with, which may still be marked as delivering. */
    turnRequestIds?: readonly string[];
  }): string[] {
    const childIds = [input.childId, input.childNativeId].filter(Boolean);
    return this.db
      .query<{ id: string }, [string, string, string, string]>(
        `SELECT q.id FROM session_messages q ${LIVE_RESULT}
         WHERE q.sender_session_id IN (SELECT value FROM json_each(?))
           AND (q.target_session_id IN (SELECT value FROM json_each(?))
                OR q.target_native_id IN (SELECT value FROM json_each(?)))
           AND q.sender_kind <> 'system'
           AND (CASE WHEN json_valid(q.delivery) THEN json_extract(q.delivery, '$.kind') END) IS NOT 'notify'
           AND ((${CHILD_REQUEST} AND NOT ${NEVER_SHOWN})
                OR q.id IN (SELECT value FROM json_each(?)))
           AND m.id IS NULL
         ORDER BY q.created_at, q.id`,
      )
      .all(
        JSON.stringify(input.parentIds),
        JSON.stringify(childIds),
        JSON.stringify(childIds),
        JSON.stringify(input.turnRequestIds ?? []),
      )
      .map((row) => row.id);
  }

  /** Sessions that were given a request by another session and have not answered it. */
  unansweredTargets(): string[] {
    return this.db
      .query<{ id: string }, []>(
        `SELECT DISTINCT q.target_session_id AS id FROM session_messages q ${LIVE_RESULT}
         WHERE ${CHILD_REQUEST} AND m.id IS NULL`,
      )
      .all()
      .map((row) => row.id);
  }

  /** Remember across restarts that these requests have a result waiting to be sent. */
  holdResult(requestIds: readonly string[], result: HeldResult): void {
    this.db
      .query(
        `INSERT INTO session_result_reservations (request_id, message_id, kind, created_at)
         SELECT value, ?, 'held', ? FROM json_each(?) WHERE true
         ON CONFLICT(request_id) DO UPDATE SET
           message_id = excluded.message_id, kind = 'held',
           superseded_message_id = NULL, created_at = excluded.created_at`,
      )
      .run(JSON.stringify(result), this.now(), JSON.stringify(requestIds));
  }

  dropHeldResult(childId: string): void {
    this.db
      .query(
        `DELETE FROM session_result_reservations
         WHERE kind = 'held' AND json_extract(message_id, '$.childId') = ?`,
      )
      .run(childId);
  }

  heldResults(): (HeldResult & { requestIds: string[] })[] {
    return this.db
      .query<{ result: string; requests: string }, []>(
        `SELECT message_id AS result, json_group_array(request_id) AS requests
         FROM session_result_reservations WHERE kind = 'held' GROUP BY message_id`,
      )
      .all()
      .map((row) => ({ ...JSON.parse(row.result), requestIds: JSON.parse(row.requests) }));
  }

  /** The ORC id behind a native id; an id that matches several sessions stands only for itself. */
  sessionIdFor(identifier: string): string {
    try {
      return this.resolveSession(identifier)?.id ?? identifier;
    } catch (error) {
      if (error instanceof ConflictError) return identifier;
      throw error;
    }
  }

  /** Whether a message from these sessions, or a terminal child of `spawnIds`, is still on its way. */
  hasPendingFrom(
    targetId: string,
    senderIds: readonly string[],
    spawnIds: readonly string[],
  ): boolean {
    return !!this.db
      .query<{ id: string }, [string, string, string]>(
        `SELECT id FROM session_messages
         WHERE target_session_id = ? AND state IN ('queued','delivering') AND NOT ${NOTIFY}
           AND (sender_session_id IN (SELECT value FROM json_each(?))
             OR EXISTS (SELECT 1 FROM gateway_sessions g WHERE g.id = sender_session_id
               AND g.spawned_from_session_id IN (SELECT value FROM json_each(?)))) LIMIT 1`,
      )
      .get(targetId, JSON.stringify(senderIds), JSON.stringify(spawnIds));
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
        this.releaseResults([id]);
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
        // A failed result must not reserve its request forever: the automatic
        // forward may still carry the answer to the parent.
        this.releaseResults(ids);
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
        this.releaseResults(ids);
      })
      .immediate();
  }

  /**
   * Put undelivered results back in the queue, and mark the ones the target chat already shows as
   * delivered. Returns the messages that are not results, which the caller must settle itself.
   */
  requeueResults(ids: readonly string[]): string[] {
    const now = this.now();
    return this.db
      .transaction(() =>
        ids.filter((id) => {
          const row = this.db
            .query<{ target_session_id: string; result: number }, [string]>(
              `SELECT target_session_id,
                 (CASE WHEN json_valid(delivery) THEN json_extract(delivery, '$.kind') END IS 'child_outcome'
                  OR EXISTS (SELECT 1 FROM session_result_reservations r WHERE r.message_id = session_messages.id))
                 AS result
               FROM session_messages WHERE id = ?`,
            )
            .get(id);
          if (!row?.result) return true;
          const shown = this.db
            .query<{ id: string }, [string, string]>(
              `SELECT id FROM chat_threads WHERE id = ?1 AND (instr(data, ?2) > 0 OR EXISTS (
                SELECT 1 FROM chat_activity WHERE thread_id = ?1 AND instr(data, ?2) > 0))`,
            )
            .get(row.target_session_id, JSON.stringify(id));
          this.db
            .query(
              shown
                ? "UPDATE session_messages SET state = 'delivered', delivered_via = 'chat', delivered_at = $now, updated_at = $now WHERE id = $id AND state = 'delivering'"
                : "UPDATE session_messages SET state = 'queued', updated_at = $now WHERE id = $id AND state = 'delivering'",
            )
            .run({ $now: now, $id: id });
          return false;
        }),
      )
      .immediate();
  }

  /** Settle rows abandoned by a previous ORC process: results go out again, the rest never do. */
  interruptInFlight(): number {
    const now = this.now();
    return this.db
      .transaction(() => {
        this.db
          .query(
            `UPDATE session_messages SET state = 'queued', updated_at = ? WHERE state = 'delivering' AND ${NOTIFY}`,
          )
          .run(now);
        const ids = this.db
          .query<{ id: string }, []>("SELECT id FROM session_messages WHERE state = 'delivering'")
          .all()
          .map((row) => row.id);
        this.interrupted(this.requeueResults(ids));
        return ids.length;
      })
      .immediate();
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
           AND NOT ${NOTIFY}
           AND COALESCE(delivered_at, updated_at) >= ?`,
      )
      .all(input.sessionId, input.nativeId ?? null, input.nativeId ?? null, input.since);
  }

  /** Who sent the given messages; ids that are no longer stored are left out. */
  sendersOf(ids: readonly string[]): { sender_session_id: string | null; sender_kind: string }[] {
    return this.db
      .query<{ sender_session_id: string | null; sender_kind: string }, [string]>(
        "SELECT sender_session_id, sender_kind FROM session_messages WHERE id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(ids));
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
