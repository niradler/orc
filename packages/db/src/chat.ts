import type { Database } from "bun:sqlite";
import {
  type AssistantConversation,
  type ChatLostBackgroundWorkItem,
  type ChatMessage,
  type ChatProviderRef,
  type ChatThread,
  type ChatTurnLease,
  parseChatThread,
} from "@orcai/core/chat";
import { ConflictError } from "@orcai/core/errors";
import {
  deleteActivity,
  installChatActivity,
  loadActivity,
  messageReader,
  type StoredMessages,
  saveWithActivity,
} from "./chat-activity.js";
import { chatSummary } from "./chat-summary.js";

type ChatSummary = Pick<ChatThread, "id" | "title" | "updatedAt"> & {
  assistantId: string | null;
  agent: string | null;
  backend: string | null;
  runtimeId: string | null;
  runtimeModel: string | null;
  model: string | null;
  sourceId: string | null;
  host: string | null;
  projectId: string | null;
  spawnedFrom: string | null;
  resumed: number;
};

type SessionSummary = Omit<ChatSummary, "assistantId" | "resumed"> & {
  cwd: string | null;
  hidden: number;
  queued: number;
};

export type UnfinishedOutcome = "failed" | "interrupted";
const UNFINISHED_TURN =
  "json_valid(data) AND json_extract(data, '$.turn.status') IN ('failed', 'interrupted')";

type LinkedChat = {
  id: string;
  title: string;
  backend: string | null;
  host: string | null;
  runtimeId: string | null;
  sourceId: string | null;
  backgroundCount: number | null;
  projectId: string | null;
};

export function installChat(sqlite: Database): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS chat_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  sqlite.exec("CREATE INDEX IF NOT EXISTS chat_threads_updated_idx ON chat_threads(updated_at)");
  // Watcher events resolve both identities frequently. Keep malformed legacy rows out of JSON indexes.
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chat_threads_source_idx
    ON chat_threads(json_extract(data, '$.sourceId')) WHERE json_valid(data)`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chat_threads_runtime_idx
    ON chat_threads(json_extract(data, '$.runtimeId')) WHERE json_valid(data)`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chat_threads_parent_idx
    ON chat_threads(json_extract(data, '$.spawnedBy.sessionId')) WHERE json_valid(data)`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chat_threads_summary_idx
    ON chat_threads(updated_at, id, ${chatSummary.expressions.join(", ")})`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS chat_threads_outcome_idx
    ON chat_threads(json_extract(data, '$.turn.status')) WHERE ${UNFINISHED_TURN}`);
  sqlite.exec(`CREATE TABLE IF NOT EXISTS assistant_bindings (
    instance_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL UNIQUE,
    seeded_jobs TEXT NOT NULL DEFAULT '[]'
  )`);
  sqlite.exec(`CREATE TABLE IF NOT EXISTS assistant_rule_presets (
    project_id TEXT NOT NULL,
    rule_id TEXT NOT NULL,
    PRIMARY KEY(project_id, rule_id)
  )`);
  installChatActivity(sqlite);
}

const withoutActivity = new WeakSet<ChatThread>();

const record = (thread: ChatThread, { messages, activityRev }: StoredMessages) =>
  JSON.stringify({ ...thread, messages, ...(activityRev ? { activityRev } : {}) });

export class ChatStore {
  constructor(private readonly db: Database) {}

  /** An asynchronous suggestion must not replace a rename, resurrect a chat or reorder history. */
  suggestTitle(id: string, runId: string, expected: string, title: string): boolean {
    return (
      this.db
        .query(
          `UPDATE chat_threads SET title = ?1, data = json_set(data, '$.title', ?1)
       WHERE id = ?2 AND title = ?3 AND json_extract(data, '$.turn.runId') = ?4`,
        )
        .run(title, id, expected, runId).changes === 1
    );
  }
  get(id: string): ChatThread | null {
    return this.db.transaction(() => {
      const raw = this.record(id);
      if (!raw) return null;
      const stampParsed = loadActivity(this.db, id, raw);
      const thread = parseChatThread(raw);
      stampParsed(thread);
      return thread;
    })();
  }
  private record(id: string): unknown {
    const row = this.db
      .query<{ data: string }, [string]>("SELECT data FROM chat_threads WHERE id = ?")
      .get(id);
    return row ? JSON.parse(row.data) : null;
  }
  /**
   * Reads a chat without loading activity that is stored in rows. `message(index)` loads one
   * message in full. The thread is for showing only: saving it is refused.
   */
  view<T>(id: string, read: (thread: ChatThread, message: (index: number) => ChatMessage) => T) {
    return this.db.transaction((): T | null => {
      const raw = this.record(id);
      if (!raw) return null;
      const thread = parseChatThread(raw);
      withoutActivity.add(thread);
      return read(thread, messageReader(this.db, id, thread.messages));
    })();
  }
  /** Removes a chat and its activity. */
  delete(id: string): boolean {
    return this.db
      .transaction(() => {
        deleteActivity(this.db, id);
        return this.db.query("DELETE FROM chat_threads WHERE id = ?").run(id).changes > 0;
      })
      .immediate();
  }
  list(): ChatSummary[] {
    return this.db
      .query<ChatSummary, []>(
        `SELECT id, title, updated_at AS updatedAt, ${chatSummary.chats}
        FROM chat_threads INDEXED BY chat_threads_summary_idx ORDER BY updated_at DESC, rowid DESC`,
      )
      .all();
  }
  listSessions(): SessionSummary[] {
    return this.db
      .query<SessionSummary, []>(
        `SELECT id, title, updated_at AS updatedAt, ${chatSummary.sessions}
        FROM chat_threads INDEXED BY chat_threads_summary_idx ORDER BY updated_at DESC, rowid DESC`,
      )
      .all();
  }
  hiddenIds(): Set<string> {
    const rows = this.db
      .query<{ id: string }, []>(
        `SELECT id FROM chat_threads INDEXED BY chat_threads_summary_idx
         WHERE ${chatSummary.hidden} = 1`,
      )
      .all();
    return new Set(rows.map((row) => row.id));
  }
  /** Chats whose last turn failed or was cut off, with how it ended. */
  unfinishedOutcomes(): Map<string, UnfinishedOutcome> {
    const rows = this.db
      .query<{ id: string; outcome: UnfinishedOutcome }, []>(
        `SELECT id, json_extract(data, '$.turn.status') AS outcome
         FROM chat_threads INDEXED BY chat_threads_outcome_idx WHERE ${UNFINISHED_TURN}`,
      )
      .all();
    return new Map(rows.map((row) => [row.id, row.outcome]));
  }
  assistantOwner(id: string): string | undefined {
    return (
      this.db
        .query<{ owner: string | null }, [string]>(
          `SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.assistant.id') END AS owner
         FROM chat_threads WHERE id = ?`,
        )
        .get(id)?.owner ?? undefined
    );
  }
  latestAssistant(instanceId = "assistant"): ChatThread | null {
    const row = this.db
      .query<{ id: string }, [string]>(
        `SELECT id FROM chat_threads INDEXED BY chat_threads_summary_idx
        WHERE ${chatSummary.assistantId} = ?
        ORDER BY json_extract(data, '$.assistant.startedOrder') DESC, updated_at DESC, id DESC LIMIT 1`,
      )
      .get(instanceId);
    return row ? this.get(row.id) : null;
  }
  assistantChainIncludes(instanceId: string, head: string, target: string): boolean {
    if (head === target) return true;
    // UNION stops on a repeated id even if a legacy link is cyclic.
    return !!this.db
      .query(`WITH RECURSIVE chain(id) AS (
      SELECT ? UNION SELECT json_extract(t.data, '$.assistant.previous')
      FROM chat_threads t JOIN chain c ON t.id=c.id
      WHERE json_extract(t.data, '$.assistant.id')=?
    ) SELECT 1 FROM chain WHERE id=?`)
      .get(head, instanceId, target);
  }
  assistantConversations(instanceId: string): AssistantConversation[] {
    // Project only the first prompt, never whole transcripts or handoff instructions.
    const rows = this.db
      .query<AssistantConversation & { previous: string | null; messages: number }, [string]>(
        `SELECT id, updated_at AS updatedAt, json_extract(data, '$.assistant.previous') AS previous,
        json_array_length(data, '$.messages') AS messages,
        (SELECT substr(json_extract(m.value, '$.content'), 1, 96)
         FROM json_each(data, '$.messages') m
         WHERE json_extract(m.value, '$.role') = 'user'
           AND json_extract(m.value, '$.automation') IS NULL LIMIT 1) AS title
       FROM chat_threads INDEXED BY chat_threads_summary_idx
       WHERE ${chatSummary.assistantId} = ?
       ORDER BY updated_at DESC, json_extract(data, '$.assistant.startedOrder') DESC`,
      )
      .all(instanceId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const parents = new Set(rows.map((row) => row.previous));
    return rows
      .filter((row) => !parents.has(row.id))
      .flatMap(({ id, updatedAt }) => {
        let root = byId.get(id);
        let messages = root?.messages ?? 0;
        const seen = new Set<string>();
        while (root?.previous && byId.has(root.previous) && !seen.has(root.id)) {
          seen.add(root.id);
          root = byId.get(root.previous);
          messages += root?.messages ?? 0;
        }
        return messages ? [{ id, updatedAt, title: root?.title?.trim() || "New session" }] : [];
      });
  }

  activateAssistant(instanceId: string, id: string): ChatThread {
    return this.db
      .transaction(() => {
        const current = this.latestAssistant(instanceId);
        const selected = this.get(id);
        if (
          !current ||
          selected?.assistant?.id !== instanceId ||
          this.db
            .query(
              `SELECT 1 FROM chat_threads INDEXED BY chat_threads_summary_idx
              WHERE ${chatSummary.assistantId} = ? AND json_extract(data, '$.assistant.previous') = ? LIMIT 1`,
            )
            .get(instanceId, id)
        )
          throw new ConflictError("Conversation unavailable. Refresh the session list.");
        if (current.id !== id) {
          selected.assistant.startedOrder = (current.assistant?.startedOrder ?? 0) + 1;
          this.save(selected);
        }
        return selected;
      })
      .immediate();
  }

  assistantIds(instanceId = "assistant"): string[] {
    const rows = this.db
      .query<{ id: string; runtime: string | null; refs: string | null }, [string]>(
        `SELECT t.id, json_extract(t.data, '$.runtimeId') AS runtime,
          (SELECT group_concat(json_extract(r.value, '$.runtimeId'), char(31))
             FROM json_each(t.data, '$.providerRefs') r) AS refs
        FROM chat_threads t INDEXED BY chat_threads_summary_idx
        WHERE ${chatSummary.assistantId} = ?`,
      )
      .all(instanceId);
    const ids = new Set<string>();
    for (const row of rows) {
      ids.add(row.id);
      if (row.runtime) ids.add(row.runtime);
      for (const ref of row.refs?.split("\u001f") ?? []) if (ref) ids.add(ref);
    }
    return [...ids];
  }
  saveAssistant(thread: ChatThread, previousId: string | null, fresh = false): ChatThread {
    return this.db
      .transaction(() => {
        if (!thread.assistant) throw new Error("Expected an Assistant conversation");
        const existing = this.latestAssistant(thread.assistant.id);
        if (existing && existing.id !== previousId) return existing;
        const created: ChatThread = {
          ...thread,
          assistant: {
            ...thread.assistant,
            startedOrder: (existing?.assistant?.startedOrder ?? 0) + 1,
            ...(existing && !fresh ? { previous: existing.id } : {}),
          },
        };
        this.save(created);
        return created;
      })
      .immediate();
  }
  byRuntime(backend: string, host: string | null, runtimeId: string): ChatThread[] {
    return this.db
      .query<{ id: string }, [string, string, string]>(
        `SELECT id FROM chat_threads WHERE json_valid(data)
          AND json_extract(data, '$.runtimeId')=? AND json_extract(data, '$.backend')=?
          AND coalesce(json_extract(data, '$.host'), '')=?`,
      )
      .all(runtimeId, backend, host ?? "")
      .flatMap((row) => this.get(row.id) ?? []);
  }
  bySource(sourceId: string): ChatThread | null {
    const row = this.db
      .query<{ id: string }, [string]>(
        `SELECT id FROM chat_threads WHERE json_valid(data)
          AND json_extract(data, '$.sourceId')=? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(sourceId);
    return row ? this.get(row.id) : null;
  }
  children(sessionIds: string[]): ChatThread[] {
    if (!sessionIds.length) return [];
    return this.db
      .query<{ id: string }, string[]>(
        `SELECT id FROM chat_threads INDEXED BY chat_threads_summary_idx
          WHERE ${chatSummary.spawnedFrom} IN (SELECT value FROM json_each(?))
          ORDER BY updated_at DESC, rowid ASC LIMIT 200`,
      )
      .all(JSON.stringify(sessionIds))
      .flatMap((row) => this.get(row.id) ?? []);
  }
  heldResults(threadIds: readonly string[]): { id: string; runtimeId: string | null }[] {
    return this.db
      .query<{ id: string; runtimeId: string | null }, [string]>(
        `SELECT id, json_extract(data, '$.runtimeId') AS runtimeId FROM chat_threads
          WHERE id IN (SELECT value FROM json_each(?))
          AND json_valid(data) AND json_extract(data, '$.heldResult') IS NOT NULL`,
      )
      .all(JSON.stringify(threadIds));
  }
  clearHeldResult(threadId: string, eventId: string): void {
    this.db
      .query(
        `UPDATE chat_threads SET data = json_remove(data, '$.heldResult')
          WHERE id = ? AND json_extract(data, '$.heldResult.eventId') = ?`,
      )
      .run(threadId, eventId);
  }
  childSpawns(sessionIds: string[]): { id: string; spawnedFrom: string; queued: number }[] {
    return this.db
      .query<{ id: string; spawnedFrom: string; queued: number }, [string]>(
        `SELECT id, ${chatSummary.spawnedFrom} AS spawnedFrom, ${chatSummary.queued} AS queued
          FROM chat_threads INDEXED BY chat_threads_summary_idx
          WHERE ${chatSummary.spawnedFrom} IN (SELECT value FROM json_each(?))
          ORDER BY updated_at DESC, rowid ASC LIMIT 200`,
      )
      .all(JSON.stringify(sessionIds));
  }
  linkedChats(sessionIds: string[], runtimeIds: string[]): LinkedChat[] {
    return this.db
      .query<LinkedChat, [string, string]>(
        `SELECT id, title, json_extract(data, '$.projectId') AS projectId,
            coalesce(json_extract(data, '$.backend'), json_extract(data, '$.config.agent')) AS backend,
            json_extract(data, '$.host') AS host, json_extract(data, '$.runtimeId') AS runtimeId,
            json_extract(data, '$.sourceId') AS sourceId,
            json_array_length(data, '$.turn.backgroundTasks') AS backgroundCount
          FROM chat_threads WHERE id IN (
            SELECT id FROM chat_threads INDEXED BY chat_threads_source_idx
              WHERE json_valid(data) AND json_extract(data, '$.sourceId') IN (SELECT value FROM json_each(?1))
            UNION ALL
            SELECT id FROM chat_threads INDEXED BY chat_threads_runtime_idx
              WHERE json_valid(data) AND json_extract(data, '$.runtimeId') IN (SELECT value FROM json_each(?2)))
          ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(JSON.stringify(sessionIds), JSON.stringify(runtimeIds));
  }
  pendingSpawns(): ChatThread[] {
    return this.db
      .query<{ id: string }, []>(
        `SELECT id FROM chat_threads INDEXED BY chat_threads_summary_idx
          WHERE ${chatSummary.queued} = 1 ORDER BY updated_at ASC, rowid ASC LIMIT 50`,
      )
      .all()
      .flatMap((row) => this.get(row.id) ?? []);
  }
  pendingIssueStarts(): ChatThread[] {
    return this.db
      .query<{ id: string }, []>(
        `SELECT id FROM chat_threads INDEXED BY chat_threads_summary_idx
          WHERE ${chatSummary.sendAt} IS NOT NULL
          ORDER BY ${chatSummary.sendAt} ASC, rowid ASC LIMIT 4`,
      )
      .all()
      .flatMap((row) => this.get(row.id) ?? []);
  }
  byMessage(messageId: string): ChatThread | null {
    // A UUID must occur literally or contain a JSON Unicode escape. A byte search
    // can rule out most transcripts before json_each parses every message.
    const prefilter =
      messageId.length === 36 && !/[^0-9a-f-]/i.test(messageId)
        ? `(instr(CAST(data AS BLOB), CAST(?1 AS BLOB)) OR instr(CAST(data AS BLOB), CAST('\\u' AS BLOB))) AND`
        : "";
    const row = this.db
      .query<{ id: string }, [string]>(
        `SELECT id FROM chat_threads WHERE ${prefilter} json_valid(data) AND EXISTS (SELECT 1 FROM
          json_each(data,'$.messages') WHERE json_extract(value,'$.id')=?1 AND
          json_extract(value,'$.role')='user') ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(messageId);
    return row ? this.get(row.id) : null;
  }
  /** Records a source session without rewriting the whole row, so a read path
   *  cannot clobber a turn that saved concurrently. */
  setSourceId(id: string, sourceId: string): void {
    this.db
      .query(
        `UPDATE chat_threads SET data = json_set(data, '$.sourceId', ?)
          WHERE id = ? AND json_valid(data)
            AND coalesce(json_extract(data, '$.sourceId'), '') = ''`,
      )
      .run(sourceId, id);
  }
  /** Write-through of the resumable identity: pins runtimeId and the provider
    ref history mid-turn without rewriting messages, so a crash before the
    terminal result can never orphan the thread from its native session. The
    runId guard keeps a late write of a dead turn from clobbering a newer one. */
  setRuntimeRef(
    id: string,
    runId: string,
    epoch: number,
    runtimeId: string | null,
    providerRefs: ChatProviderRef[],
  ): void {
    this.db
      .query(
        `UPDATE chat_threads SET data = json_set(data, '$.runtimeId', json(?), '$.providerRefs', json(?))
          WHERE id = ? AND json_valid(data)
            AND json_extract(data, '$.turn.runId') = ?
            AND json_extract(data, '$.turn.epoch') = ?
            AND json_extract(data, '$.turn.status') = 'running'`,
      )
      .run(JSON.stringify(runtimeId), JSON.stringify(providerRefs), id, runId, epoch);
  }
  /** Debounced liveness beat for a running lease; never resurrects a terminal one. */
  heartbeatTurnLease(id: string, runId: string, epoch: number, at: number): void {
    this.db
      .query(
        `UPDATE chat_threads SET data = json_set(data, '$.turn.lastHeartbeatAt', ?)
          WHERE id = ? AND json_valid(data)
            AND json_extract(data, '$.turn.runId') = ?
            AND json_extract(data, '$.turn.epoch') = ?
            AND json_extract(data, '$.turn.status') = 'running'`,
      )
      .run(at, id, runId, epoch);
  }
  /** Write-through of active background work on a running lease so abrupt crashes preserve it for boot reconciliation. */
  setTurnBackgroundTasks(
    id: string,
    runId: string,
    epoch: number,
    tasks: ChatLostBackgroundWorkItem[],
  ): void {
    if (tasks.length > 0) {
      this.db
        .query(
          `UPDATE chat_threads SET data = json_set(data, '$.turn.backgroundTasks', json(?))
            WHERE id = ? AND json_valid(data)
              AND json_extract(data, '$.turn.runId') = ?
              AND json_extract(data, '$.turn.epoch') = ?
              AND json_extract(data, '$.turn.status') = 'running'`,
        )
        .run(JSON.stringify(tasks), id, runId, epoch);
      return;
    }
    this.db
      .query(
        `UPDATE chat_threads SET data = json_remove(data, '$.turn.backgroundTasks')
          WHERE id = ? AND json_valid(data)
            AND json_extract(data, '$.turn.runId') = ?
            AND json_extract(data, '$.turn.epoch') = ?
            AND json_extract(data, '$.turn.status') = 'running'`,
      )
      .run(id, runId, epoch);
  }
  /** Daemon-exit flush for a turn that would not finish: persist the resumable
    identity, the prose recorded so far and the lease as-is. The lease stays
    `running` on purpose - the next boot's reconcile records the interruption
    exactly once. Without the messages, a stop that overruns its drain window
    would throw away everything the agent had already written. */
  persistTurnForShutdown(
    id: string,
    runId: string,
    epoch: number,
    runtimeId: string | null,
    providerRefs: ChatProviderRef[],
    turn: ChatTurnLease,
    messages: ChatMessage[],
  ): void {
    saveWithActivity(
      this.db,
      id,
      messages,
      (stored) =>
        this.db
          .query(
            `UPDATE chat_threads SET data = json_set(data, '$.runtimeId', json(?), '$.providerRefs', json(?), '$.messages', json(?), '$.turn', json(?), '$.activityRev', ?)
          WHERE id = ? AND json_valid(data)
            AND json_extract(data, '$.turn.runId') = ?
            AND json_extract(data, '$.turn.epoch') = ?
            AND json_extract(data, '$.turn.status') = 'running'`,
          )
          .run(
            JSON.stringify(runtimeId),
            JSON.stringify(providerRefs),
            JSON.stringify(stored.messages),
            JSON.stringify(turn),
            stored.activityRev,
            id,
            runId,
            epoch,
          ).changes > 0,
    );
  }
  /**
   * Claims the thread for a turn and returns the lease epoch this turn owns.
   * The write is a strict compare-and-set against the lease state the caller
   * observed on the thread it loaded — its epoch and its status — so two daemons
   * or a resurrected process can never both acquire the same state: the loser
   * sees the stored lease moved and gets no turn. A boot reconcile that settled
   * the lease as `interrupted` therefore wins over a request that loaded it as
   * `running`, instead of being overwritten by its stale snapshot. That is what
   * keeps two turns off one native session.
   *
   * The caller must have established that no live turn owns the observed lease
   * (the busy check): the CAS promises one writer per observed state, not that
   * the observed state was safe to take.
   */
  claimTurn(thread: ChatThread, lease: Omit<ChatTurnLease, "epoch">, expectedEpoch = 0): number {
    const epoch = expectedEpoch + 1;
    const observedStatus = thread.turn?.status ?? "";
    const claimed: ChatThread = { ...thread, turn: { ...lease, epoch } };
    if (!this.exists(thread.id)) {
      if (expectedEpoch !== 0)
        throw new ConflictError(
          "Another turn claimed this conversation; this message was not started.",
          "TURN_SUPERSEDED",
        );
      this.save(claimed);
    } else {
      const saved = this.store(
        thread,
        (stored) =>
          this.db
            .query(
              `UPDATE chat_threads SET title = ?, updated_at = ?, data = ?
            WHERE id = ? AND json_valid(data)
              AND coalesce(json_extract(data, '$.turn.epoch'), 0) = ?
              AND coalesce(json_extract(data, '$.turn.status'), '') = ?`,
            )
            .run(
              claimed.title,
              claimed.updatedAt,
              record(claimed, stored),
              claimed.id,
              expectedEpoch,
              observedStatus,
            ).changes > 0,
      );
      if (!saved)
        throw new ConflictError(
          "Another turn claimed this conversation; this message was not started.",
          "TURN_SUPERSEDED",
        );
    }
    thread.turn = claimed.turn;
    return epoch;
  }
  /**
   * Full thread save fenced by the turn this writer owns: the row must still
   * hold this runId, and its epoch must not have advanced past this turn. A
   * resurrected process or a second daemon on the same database therefore
   * cannot overwrite a newer turn, and a stale turn cannot finalize into one.
   * A missing row is inserted: a conversation created by this writer has no
   * lease to fence against.
   */
  saveTurn(thread: ChatThread, epoch: number): void {
    const runId = thread.turn?.runId;
    if (!runId) throw new Error("saveTurn requires the turn's runId");
    const saved = this.store(
      thread,
      (stored) =>
        this.db
          .query(
            `UPDATE chat_threads SET title = ?, updated_at = ?, data = ?
          WHERE id = ? AND json_valid(data)
            AND json_extract(data, '$.turn.runId') = ?
            AND coalesce(json_extract(data, '$.turn.epoch'), 0) <= ?`,
          )
          .run(thread.title, thread.updatedAt, record(thread, stored), thread.id, runId, epoch)
          .changes > 0,
    );
    if (saved) return;
    if (this.exists(thread.id))
      throw new ConflictError(
        "Another turn claimed this conversation; this response was not saved.",
        "TURN_SUPERSEDED",
      );
    this.save(thread);
  }
  save(thread: ChatThread): void {
    this.store(thread, (stored) => {
      this.db
        .query(
          `INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title=excluded.title, updated_at=excluded.updated_at,
         data=excluded.data`,
        )
        .run(thread.id, thread.title, thread.updatedAt, record(thread, stored));
      return true;
    });
  }
  private store(thread: ChatThread, write: (stored: StoredMessages) => boolean): boolean {
    if (withoutActivity.has(thread))
      throw new Error("This chat was read without its activity and cannot be saved");
    return saveWithActivity(this.db, thread.id, thread.messages, write);
  }
  private exists(id: string): boolean {
    return !!this.db.query("SELECT 1 FROM chat_threads WHERE id = ?").get(id);
  }
  relatedSessionIds(ids: string[], paths: string[]): string[] {
    if (!ids.length && !paths.length) return [];
    type Row = {
      id: string;
      runtime_session_id: string | null;
      parent_session_id: string | null;
      backend: string;
      execution_host: string | null;
    };
    const marks = (values: unknown[]) => values.map(() => "?").join(",");
    const columns = "id, runtime_session_id, parent_session_id, backend, execution_host";
    const touched = this.db
      .query<Row, string[]>(
        `SELECT ${columns} FROM gateway_sessions WHERE id IN (${marks(ids)}) OR transcript_path IN (${marks(paths)})`,
      )
      .all(...ids, ...paths);
    const parentIds = touched.flatMap((row) => row.parent_session_id ?? []);
    const parents = this.db
      .query<Row, string[]>(
        `SELECT ${columns} FROM gateway_sessions WHERE runtime_session_id IN (${marks(parentIds)})`,
      )
      .all(...parentIds)
      .filter((parent) =>
        touched.some(
          (row) =>
            row.parent_session_id === parent.runtime_session_id && row.backend === parent.backend,
        ),
      );
    const rows = [...touched, ...parents];
    if (!rows.length) return [];
    const sources = rows.map((row) => row.id);
    const runtimes = rows.flatMap((row) => row.runtime_session_id ?? []);
    // SQLite can scan a whole partial index for an OR across the two JSON expressions.
    const matches = (key: "sourceId" | "runtimeId", values: string[]) =>
      `SELECT id FROM chat_threads WHERE json_valid(data) AND json_extract(data, '$.${key}') IN (${marks(values)})`;
    const candidates = [matches("sourceId", sources)];
    if (runtimes.length) candidates.push(matches("runtimeId", runtimes));
    const threads = this.db
      .query<
        {
          id: string;
          sourceId: string | null;
          runtimeId: string | null;
          backend: string | null;
          host: string | null;
        },
        string[]
      >(
        `SELECT id, json_extract(data, '$.sourceId') AS sourceId, json_extract(data, '$.runtimeId') AS runtimeId,
           json_extract(data, '$.backend') AS backend, json_extract(data, '$.host') AS host
         FROM chat_threads WHERE id IN (${candidates.join(" UNION ALL ")})`,
      )
      .all(...sources, ...runtimes)
      .filter(
        (thread) =>
          (thread.sourceId !== null && sources.includes(thread.sourceId)) ||
          rows.some(
            (row) =>
              row.runtime_session_id === thread.runtimeId &&
              (thread.backend === row.backend || thread.backend === `${row.backend}-cli`) &&
              (thread.host ?? null) === row.execution_host,
          ),
      );
    return [
      ...rows.flatMap((row) => [row.id, row.runtime_session_id, row.parent_session_id]),
      ...threads.map((thread) => thread.id),
    ].filter((id): id is string => !!id);
  }
}
