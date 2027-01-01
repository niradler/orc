import type { Database } from "bun:sqlite";
import { AgentInstanceIdSchema, ASSISTANT_ID } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import {
  DEFAULT_DIGEST_DAYS,
  LEGACY_DIGEST_INSTRUCTIONS,
  legacyMemoryDigestPrompt,
  MEMORY_DIGEST_INSTRUCTIONS,
  MEMORY_DIGEST_PROFILE,
  RoutineSchema,
} from "@orcai/core/job-actions";
import { validateSkillName } from "@orcai/core/skill-service";
import { AuditLog } from "./audit.js";
import {
  addReads,
  compareByReads,
  compareByRecent,
  emptyReadUsage,
  type ListSort,
  type RankedItem,
  type ReadSource,
  type ReadUsage,
  rankItems,
} from "./read-usage.js";
import { currentLesson } from "./task-audit.js";

// A memory is a skill-shaped DB row: a name (unique per project), a short description that
// lists and search use, and short content that memory_read returns. Long guidance is a skill.

// Outside the project ID alphabet. Never materialize a project for shared facts.
export const GLOBAL_MEMORY = "@global";
export type MemoryPrincipal =
  | { kind: "operator" }
  | { kind: "agent"; instance: string; thread: string };

export function memoryTable(projectId: string) {
  return projectId === GLOBAL_MEMORY ? "global_memories" : "memories";
}

export const MEMORY_DESCRIPTION_MAX = 300;
export const MEMORY_PRIORITY_MAX = 100;

export type Memory = {
  project_id: string;
  name: string;
  description: string;
  content: string;
  /** 0-100, higher is read first; null when nobody scored it yet. */
  priority: number | null;
  author: string;
  /** Native session id of the agent that last created or edited the memory. */
  session_id: string | null;
  created_at: number;
  updated_at: number;
};
export type MemoryListItem = Omit<Memory, "content"> &
  ReadUsage &
  RankedItem & {
    /** project_id + name; unique across projects. */
    key: string;
  };
export type MemoryListSort = ListSort | "priority";
export type MemoryListOptions = { q?: string | undefined; sort?: MemoryListSort | undefined };
export type MemoryWriter = {
  author?: string | null | undefined;
  session_id?: string | null | undefined;
  reason?: string | undefined;
};
export type CreateMemoryInput = MemoryWriter & {
  project_id: string;
  name: string;
  description: string;
  content: string;
  priority?: number | null | undefined;
};
export type UpdateMemoryFields = {
  description?: string | undefined;
  content?: string | undefined;
  priority?: number | null | undefined;
};
export type MemorySnapshot = { description: string; content: string; priority: number | null };
export type MemoryChangeAction =
  | "memory.created"
  | "memory.updated"
  | "memory.deleted"
  | "memory.reverted";
export type MemoryChange = {
  id: string;
  project_id: string;
  memory_name: string;
  action: MemoryChangeAction;
  /** State before the change; null when the change created the memory. */
  previous: MemorySnapshot | null;
  /** State after the change; null when the change deleted the memory. */
  current: MemorySnapshot | null;
  reason: string | null;
  author: string;
  session_id: string | null;
  created_at: number;
};
type MemoryChangeRow = Omit<MemoryChange, "previous" | "current"> & {
  previous: string | null;
  current: string | null;
};

// Only upgrade stock presets. Edited instructions remain ordinary scheduled jobs.
export function upgradeMemoryDigests(db: Database) {
  db.query(`UPDATE jobs SET action=json_set(action,'$.prompt',?,'$.profile',
      coalesce(json_extract(action,'$.profile'),?))
    WHERE json_valid(action) AND json_extract(action,'$.type')='agent'
      AND json_type(action,'$.memory_digest')='object' AND json_extract(action,'$.prompt')=?`).run(
    MEMORY_DIGEST_INSTRUCTIONS,
    MEMORY_DIGEST_PROFILE,
    LEGACY_DIGEST_INSTRUCTIONS,
  );
  const candidates = db
    .query<{ id: string; name: string; action: string; prompt: string }, [string]>(
      `SELECT j.id,p.name,j.action,json_extract(j.action,'$.prompt') AS prompt FROM jobs j
      JOIN projects p ON p.id=j.project_id WHERE j.system_routine=? AND json_valid(j.action)
      AND json_extract(j.action,'$.type')='agent' AND json_type(j.action,'$.memory_digest') IS NULL`,
    )
    .all(RoutineSchema.enum["memory-digest"]);
  for (const job of candidates) {
    if (job.prompt !== legacyMemoryDigestPrompt(job.name)) continue;
    db.query(`UPDATE jobs SET action=json_set(action,'$.memory_digest.stale_days',?,'$.prompt',?,
      '$.profile',coalesce(json_extract(action,'$.profile'),?))
      WHERE id=? AND action=?`).run(
      DEFAULT_DIGEST_DAYS,
      MEMORY_DIGEST_INSTRUCTIONS,
      MEMORY_DIGEST_PROFILE,
      job.id,
      job.action,
    );
  }
}

export function installMemories(sqlite: Database): void {
  // The first memories table (typed/scoped notes with FTS and auto-dedup) was replaced outright;
  // its rows are dropped, not converted. The old shape has no `name` column. Its triggers and FTS
  // tables are dropped on every start: an older build sharing this database recreates them, and
  // its triggers reference `new.id`, which would break every insert into the new table.
  const columns = sqlite.query<{ name: string }, []>("PRAGMA table_info(memories)").all();
  sqlite.exec(`
    DROP TRIGGER IF EXISTS memories_ai;
    DROP TRIGGER IF EXISTS memories_ad;
    DROP TRIGGER IF EXISTS memories_au;
    DROP TABLE IF EXISTS memories_fts;
    DROP TABLE IF EXISTS memories_fts_trigram;
    DROP TABLE IF EXISTS agent_memory_sources;
  `);
  if (columns.length > 0 && !columns.some((column) => column.name === "name"))
    sqlite.exec("DROP TABLE memories");
  for (const table of ["memories", "global_memories"]) {
    const owner =
      table === "memories"
        ? "REFERENCES projects(id) ON DELETE CASCADE"
        : "CHECK(project_id='@global')";
    sqlite.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      project_id TEXT NOT NULL ${owner},
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      content TEXT NOT NULL,
      priority INTEGER CHECK (priority BETWEEN 0 AND 100),
      author TEXT NOT NULL,
      session_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (project_id, name)
    );
  `);
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS global_memory_writers (instance TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS memory_changes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, memory_name TEXT NOT NULL, action TEXT NOT NULL,
      previous TEXT, current TEXT, reason TEXT, author TEXT NOT NULL, session_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_changes_name_idx ON memory_changes(project_id, memory_name, created_at DESC);
    CREATE INDEX IF NOT EXISTS memory_changes_session_idx ON memory_changes(session_id);
    CREATE TABLE IF NOT EXISTS memory_usage (
      project_id TEXT NOT NULL, memory_name TEXT NOT NULL, source TEXT NOT NULL,
      read_count INTEGER NOT NULL DEFAULT 0, last_read_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, memory_name, source)
    );
  `);
}

function chars(text: string): number {
  return [...text].length;
}

export function validateName(name: string): void {
  try {
    validateSkillName(name);
  } catch {
    throw new ValidationError(
      "Invalid memory name: use 1-64 lowercase letters or numbers separated by single hyphens",
    );
  }
}

function validateDescription(description: string): void {
  if (!description.trim()) throw new ValidationError("Memory description cannot be empty");
  if (chars(description) > MEMORY_DESCRIPTION_MAX)
    throw new ValidationError(
      `Memory description is ${chars(description)} characters; the limit is ${MEMORY_DESCRIPTION_MAX}`,
    );
}

function validatePriority(priority: number | null | undefined): void {
  if (priority === null || priority === undefined) return;
  if (!Number.isInteger(priority) || priority < 0 || priority > MEMORY_PRIORITY_MAX)
    throw new ValidationError(
      `Memory priority must be an integer from 0 to ${MEMORY_PRIORITY_MAX}`,
    );
}

function snapshotOf(memory: Memory): MemorySnapshot {
  return { description: memory.description, content: memory.content, priority: memory.priority };
}

function sameSnapshot(left: MemorySnapshot | null, right: MemorySnapshot | null): boolean {
  if (!left || !right) return left === right;
  return (
    left.description === right.description &&
    left.content === right.content &&
    left.priority === right.priority
  );
}

function parseChange(row: MemoryChangeRow): MemoryChange {
  return {
    ...row,
    previous: row.previous ? (JSON.parse(row.previous) as MemorySnapshot) : null,
    current: row.current ? (JSON.parse(row.current) as MemorySnapshot) : null,
  };
}

/** Higher priority first; unscored memories after every scored one. */
function compareByPriority(left: MemoryListItem, right: MemoryListItem): number {
  return (
    (right.priority ?? -1) - (left.priority ?? -1) ||
    right.read_count - left.read_count ||
    right.activity_at - left.activity_at ||
    left.name.localeCompare(right.name)
  );
}

const COMPARE: Record<MemoryListSort, (left: MemoryListItem, right: MemoryListItem) => number> = {
  reads: compareByReads,
  recent: compareByRecent,
  priority: compareByPriority,
};

// Every write goes through here so the row, its history entry and the audit entry change together.
export class MemoryStore {
  private readonly maxContentChars: number;

  constructor(
    private readonly sqlite: Database,
    opts: { maxContentChars?: number; principal?: MemoryPrincipal | undefined } = {},
  ) {
    this.principal = opts.principal;
    this.maxContentChars = opts.maxContentChars ?? loadConfig().memory.max_content_chars;
  }

  private readonly principal: MemoryPrincipal | undefined;

  setGlobalWriter(instance: string, enabled: boolean): void {
    if (this.principal?.kind !== "operator") throw new ForbiddenError("Operator required");
    if (instance === ASSISTANT_ID || !AgentInstanceIdSchema.safeParse(instance).success)
      throw new ValidationError("Expected a named agent instance");
    this.sqlite
      .transaction(() => {
        if (
          enabled &&
          !this.sqlite.query("SELECT 1 FROM assistant_bindings WHERE instance_id=?").get(instance)
        )
          throw new NotFoundError("Agent instance", instance);
        this.sqlite
          .query(
            enabled
              ? "INSERT OR REPLACE INTO global_memory_writers SELECT instance_id,project_id FROM assistant_bindings WHERE instance_id=?"
              : "DELETE FROM global_memory_writers WHERE instance=?",
          )
          .run(instance);
        new AuditLog(this.sqlite).record({
          action: enabled ? "memory.granted" : "memory.revoked",
          actor: "operator",
          subject_ids: [instance],
        });
      })
      .immediate();
  }

  requireWriter(projectId: string): MemoryWriter | undefined {
    if (projectId !== GLOBAL_MEMORY) return;
    const who = this.principal;
    if (who?.kind === "operator") return { author: "operator" };
    if (
      who?.kind === "agent" &&
      (who.instance === ASSISTANT_ID ||
        this.sqlite
          .query(
            "SELECT 1 FROM global_memory_writers w JOIN assistant_bindings b ON b.instance_id=w.instance AND b.project_id=w.project_id WHERE w.instance=?",
          )
          .get(who.instance))
    )
      return { author: `agent:${who.instance}`, session_id: who.thread };
    throw new ForbiddenError(
      "Global memory requires a verified writer. Propose the fact to the Assistant with session_send.",
    );
  }

  readEffective(projects: readonly string[], name: string, source: ReadSource): Memory {
    const first = projects[0];
    if (!first) throw new ForbiddenError("No accessible project");
    const owner =
      projects.find(
        (id) => this.find(id, name) && currentLesson(this.sqlite, { project: id, memory: name }),
      ) ?? (this.find(GLOBAL_MEMORY, name) ? GLOBAL_MEMORY : first);
    return this.read(owner, name, source);
  }

  effective(projects: readonly string[] | null, opts: MemoryListOptions = {}): MemoryListItem[] {
    if (projects?.length === 0) return [];
    const locals = this.list(projects);
    const names = new Set(projects ? locals.map((row) => row.name) : []);
    const shared = this.list(GLOBAL_MEMORY).filter((row) => !names.has(row.name));
    return rankItems([...locals, ...shared], COMPARE[opts.sort ?? "reads"], opts.q);
  }

  /** Memories of one project, or of every project when projectId is null. */
  list(
    projectId: string | readonly string[] | null,
    opts: MemoryListOptions = {},
  ): MemoryListItem[] {
    const params =
      projectId === null ? [] : typeof projectId === "string" ? [projectId] : [...projectId];
    if (projectId !== null && params.length === 0) return [];
    const scoped =
      projectId === null ? "" : `WHERE project_id IN (${params.map(() => "?").join(",")})`;
    const rows = this.sqlite
      .query<Omit<Memory, "content">, string[]>(
        `SELECT project_id,name,description,priority,author,session_id,created_at,updated_at FROM ${projectId === GLOBAL_MEMORY ? "global_memories" : "memories"} ${scoped}`,
      )
      .all(...params);
    const usage = new Map<string, ReadUsage>();
    for (const row of this.sqlite
      .query<
        {
          project_id: string;
          memory_name: string;
          source: ReadSource;
          read_count: number;
          last_read_at: number;
        },
        string[]
      >(`SELECT project_id,memory_name,source,read_count,last_read_at FROM memory_usage ${scoped}`)
      .all(...params)) {
      const id = `${row.project_id}/${row.memory_name}`;
      const stats = usage.get(id) ?? emptyReadUsage();
      addReads(stats, row.source, row.read_count, row.last_read_at);
      usage.set(id, stats);
    }
    const items = rows
      .filter((r) => currentLesson(this.sqlite, { project: r.project_id, memory: r.name }))
      .map((row): MemoryListItem => {
        const key = `${row.project_id}/${row.name}`;
        const stats = usage.get(key) ?? emptyReadUsage();
        return { ...row, ...stats, key, activity_at: stats.last_read_at ?? row.updated_at };
      });
    return rankItems(items, COMPARE[opts.sort ?? "reads"], opts.q);
  }

  /** What a session starts with: the top memories by priority, then reads. Not counted as reads. */
  context(projectId: string, limit: number): MemoryListItem[] {
    return this.effective([projectId], { sort: "priority" }).slice(0, limit);
  }

  get(projectId: string, name: string): Memory {
    const memory = this.find(projectId, name);
    if (!memory || !currentLesson(this.sqlite, { project: projectId, memory: name }))
      throw new NotFoundError("Memory", name);
    return memory;
  }

  /** Returns the memory and counts the read for its source. */
  read(projectId: string, name: string, source: ReadSource): Memory {
    const memory = this.get(projectId, name);
    this.sqlite
      .query(
        "INSERT INTO memory_usage(project_id,memory_name,source,read_count,last_read_at) VALUES(?,?,?,1,unixepoch()) ON CONFLICT(project_id,memory_name,source) DO UPDATE SET read_count=read_count+1, last_read_at=excluded.last_read_at",
      )
      .run(projectId, name, source);
    return memory;
  }

  create(input: CreateMemoryInput): Memory {
    validateName(input.name);
    const snapshot: MemorySnapshot = {
      description: input.description,
      content: input.content,
      priority: input.priority ?? null,
    };
    this.validate(snapshot);
    return this.sqlite
      .transaction((): Memory => {
        if (
          input.project_id !== GLOBAL_MEMORY &&
          !this.sqlite.query("SELECT 1 FROM projects WHERE id=?").get(input.project_id)
        )
          throw new NotFoundError("Project", input.project_id);
        if (this.find(input.project_id, input.name))
          throw new ConflictError(
            `Memory ${input.name} already exists in this project; update it instead`,
          );
        this.write(input.project_id, input.name, null, snapshot, "memory.created", input);
        return this.get(input.project_id, input.name);
      })
      .immediate();
  }

  update(
    projectId: string,
    name: string,
    fields: UpdateMemoryFields,
    writer: MemoryWriter = {},
  ): Memory {
    return this.sqlite
      .transaction((): Memory => {
        const before = this.find(projectId, name);
        if (!before) throw new NotFoundError("Memory", name);
        if (
          !currentLesson(this.sqlite, { project: projectId, memory: name }) &&
          (!fields.content || fields.content === before.content || !writer.reason?.trim())
        )
          throw new ConflictError("Replace the stale fact with verified content and a reason");
        const next: MemorySnapshot = {
          description: fields.description ?? before.description,
          content: fields.content ?? before.content,
          priority: fields.priority === undefined ? before.priority : fields.priority,
        };
        this.validate(next);
        this.write(projectId, name, before, next, "memory.updated", writer);
        return this.get(projectId, name);
      })
      .immediate();
  }

  remove(projectId: string, name: string, writer: MemoryWriter = {}): void {
    this.sqlite
      .transaction((): void => {
        const before = this.find(projectId, name);
        if (!before) throw new NotFoundError("Memory", name);
        this.write(projectId, name, before, null, "memory.deleted", writer);
      })
      .immediate();
  }

  history(projectId: string, name: string): MemoryChange[] {
    return this.sqlite
      .query<MemoryChangeRow, [string, string]>(
        "SELECT * FROM memory_changes WHERE project_id=? AND memory_name=? ORDER BY created_at DESC, rowid DESC",
      )
      .all(projectId, name)
      .map(parseChange);
  }

  /** Changes written by one agent session, newest first. */
  sessionChanges(sessionId: string): MemoryChange[] {
    return this.sqlite
      .query<MemoryChangeRow, [string]>(
        "SELECT * FROM memory_changes WHERE session_id=? ORDER BY created_at DESC, rowid DESC",
      )
      .all(sessionId)
      .map(parseChange);
  }

  /**
   * Restores the state from before `changeId`: reverting a creation deletes the memory, reverting a
   * deletion brings it back. `expectedChangeId` must still be the latest change.
   */
  revert(
    projectId: string,
    name: string,
    changeId: string,
    expectedChangeId: string,
    writer: MemoryWriter & { reason: string },
  ): Memory | null {
    return this.sqlite
      .transaction((): Memory | null => {
        const [latest] = this.history(projectId, name);
        if (!latest || latest.id !== expectedChangeId)
          throw new ConflictError("Memory changed since review; reload its history");
        const target = this.history(projectId, name).find((change) => change.id === changeId);
        if (!target) throw new NotFoundError("Memory change", changeId);
        const before = this.find(projectId, name);
        if (sameSnapshot(before && snapshotOf(before), target.previous))
          throw new ValidationError(
            before
              ? "Memory already matches the state before that change; nothing to revert"
              : "Memory is already deleted; nothing to revert",
          );
        if (target.previous) this.validate(target.previous);
        this.write(projectId, name, before, target.previous, "memory.reverted", writer);
        return this.find(projectId, name);
      })
      .immediate();
  }

  /** Drops a project's memories with their history and reads (the project is being deleted). */
  removeProject(projectId: string): void {
    if (projectId === GLOBAL_MEMORY) throw new ForbiddenError("Not a project");
    for (const table of ["memories", "memory_changes", "memory_usage"])
      this.sqlite.query(`DELETE FROM ${table} WHERE project_id=?`).run(projectId);
  }

  /** Why a memory with this description and content cannot be stored, or null when it can. */
  problem(description: string, content: string): string | null {
    try {
      this.validate({ description, content, priority: null });
      return null;
    } catch (error) {
      if (error instanceof ValidationError) return error.message;
      throw error;
    }
  }

  private validate(snapshot: MemorySnapshot): void {
    validateDescription(snapshot.description);
    if (!snapshot.content.trim()) throw new ValidationError("Memory content cannot be empty");
    const length = chars(snapshot.content);
    if (length > this.maxContentChars)
      throw new ValidationError(
        `Memory content is ${length} characters; the limit is ${this.maxContentChars}. ` +
          "Longer guidance belongs in a skill: make it a skill (skill_create) and keep at most a short memory pointing to it.",
      );
    validatePriority(snapshot.priority);
  }

  private find(projectId: string, name: string): Memory | null {
    return this.sqlite
      .query<Memory, [string, string]>(
        `SELECT * FROM ${memoryTable(projectId)} WHERE project_id=? AND name=?`,
      )
      .get(projectId, name);
  }

  private write(
    projectId: string,
    name: string,
    before: Memory | null,
    next: MemorySnapshot | null,
    action: MemoryChangeAction,
    writer: MemoryWriter,
  ): void {
    const verified = this.requireWriter(projectId);
    if (verified) writer = { ...verified, reason: writer.reason };
    const author = writer.author || "agent";
    const sessionId = writer.session_id ?? null;
    if (next && before) {
      this.sqlite
        .query(
          `UPDATE ${memoryTable(projectId)} SET description=?,content=?,priority=?,author=?,session_id=?,updated_at=unixepoch() WHERE project_id=? AND name=?`,
        )
        .run(next.description, next.content, next.priority, author, sessionId, projectId, name);
    } else if (next) {
      this.sqlite
        .query(
          `INSERT INTO ${memoryTable(projectId)}(project_id,name,description,content,priority,author,session_id) VALUES(?,?,?,?,?,?,?)`,
        )
        .run(projectId, name, next.description, next.content, next.priority, author, sessionId);
    } else {
      // Reads belong to this memory; a later memory with the same name (a rename) starts at zero.
      this.sqlite
        .query(`DELETE FROM ${memoryTable(projectId)} WHERE project_id=? AND name=?`)
        .run(projectId, name);
      this.sqlite
        .query("DELETE FROM memory_usage WHERE project_id=? AND memory_name=?")
        .run(projectId, name);
    }
    const id = ulid();
    this.sqlite
      .query(
        "INSERT INTO memory_changes(id,project_id,memory_name,action,previous,current,reason,author,session_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,unixepoch())",
      )
      .run(
        id,
        projectId,
        name,
        action,
        before ? JSON.stringify(snapshotOf(before)) : null,
        next ? JSON.stringify(next) : null,
        writer.reason ?? null,
        author,
        sessionId,
      );
    new AuditLog(this.sqlite).record({
      action,
      project_id: projectId,
      actor: author,
      session_id: sessionId,
      subject_ids: [name],
      result_ids: [id],
      note: writer.reason ?? null,
    });
  }
}
