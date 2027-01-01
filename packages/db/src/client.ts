import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig } from "@orcai/core/config";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { installAudit } from "./audit.js";
import { installChangeTracking, stopChangeTracking } from "./changes.js";
import { installChat } from "./chat.js";
import { backupBeforeChatActivity } from "./chat-activity-backup.js";
import { installFactory } from "./factory.js";
import { installFactoryEffects } from "./factory-effects.js";
import { HumanRequestStore } from "./human-requests.js";
import { installKnowledgeBases } from "./kb.js";
import { installMcpPrompts } from "./mcp-prompts.js";
import { installMcpTasks } from "./mcp-tasks.js";
import { installMemories, upgradeMemoryDigests } from "./memories.js";
import { installMonitors } from "./monitors.js";
import { NotificationStore } from "./notifications.js";
import { installProjectSecrets } from "./project-secrets.js";
import { installReusableWebhooks } from "./reusable-webhooks.js";
import { installRules } from "./rules.js";
import * as schema from "./schema.js";
import { installScratchpads } from "./scratchpads.js";
import { installSessionArchive } from "./session-archive.js";
import { SessionMessageStore } from "./session-messages.js";
import { installSkillHistory } from "./skill-history.js";
import { installWorkspaceEnvironments } from "./workspaces.js";

export type OrcDb = ReturnType<typeof createDb>;

let _db: OrcDb | null = null;

function setupDb(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      scope TEXT,
      host TEXT,
      git_remote_url TEXT,
      tags TEXT,
      obsidian_path TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id),
      title TEXT NOT NULL,
      body TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'normal',
      progress INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER,
      tags TEXT,
      author TEXT NOT NULL DEFAULT 'human',
      claimed_by TEXT,
      claim_expires_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      content TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT 'human',
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS comments_resource_idx ON comments(resource_type, resource_id);

    CREATE TABLE IF NOT EXISTS session_meta (
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      PRIMARY KEY (session_id, kind, target_id)
    );

    CREATE INDEX IF NOT EXISTS session_meta_target_idx ON session_meta(kind, target_id);
    CREATE TRIGGER IF NOT EXISTS session_meta_task_delete
    AFTER DELETE ON tasks BEGIN
      DELETE FROM session_meta WHERE kind = 'task' AND target_id = OLD.id;
    END;

    CREATE TABLE IF NOT EXISTS task_links (
      id TEXT PRIMARY KEY,
      from_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      to_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      link_type TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS task_links_from_idx ON task_links(from_task_id);
    CREATE INDEX IF NOT EXISTS task_links_to_idx ON task_links(to_task_id);

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      command TEXT NOT NULL,
      prompt_vars TEXT,
      inject_context INTEGER NOT NULL DEFAULT 1,
      trigger_type TEXT NOT NULL,
      cron_expr TEXT,
      watch_path TEXT,
      run_at INTEGER,
      timeout_secs INTEGER NOT NULL DEFAULT 300,
      max_retries INTEGER NOT NULL DEFAULT 0,
      overlap TEXT NOT NULL DEFAULT 'skip',
      env_vars TEXT,
      working_dir TEXT,
      notify_on TEXT NOT NULL DEFAULT 'failure',
      notify_channel TEXT NOT NULL DEFAULT 'telegram',
      os_installed INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at INTEGER,
      next_run_at INTEGER,
      run_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE UNIQUE INDEX IF NOT EXISTS jobs_name_idx ON jobs(name);

    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      trigger_by TEXT,
      started_at INTEGER,
      ended_at INTEGER,
      exit_code INTEGER,
      stdout TEXT,
      stderr TEXT,
      error_msg TEXT,
      retry_num INTEGER NOT NULL DEFAULT 0,
      retry_of TEXT,
      retry_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS job_runs_job_id_idx ON job_runs(job_id);

    CREATE TABLE IF NOT EXISTS native_digest_reviews (
      run_id TEXT PRIMARY KEY REFERENCES job_runs(id) ON DELETE CASCADE,
      fingerprint TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS job_run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES job_runs(id) ON DELETE CASCADE,
      ts INTEGER NOT NULL,
      stream TEXT NOT NULL,
      line TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS job_run_logs_run_id_idx ON job_run_logs(run_id, ts);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      agent_version TEXT,
      project_id TEXT REFERENCES projects(id),
      job_run_id TEXT REFERENCES job_runs(id),
      summary TEXT,
      events TEXT,
      snapshot TEXT,
      tokens_used INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS bridge_chats (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      username TEXT,
      display_name TEXT,
      mode TEXT NOT NULL DEFAULT 'direct',
      authorized INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      thread_id TEXT,
      working_dir TEXT,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE UNIQUE INDEX IF NOT EXISTS bridge_chats_platform_chat_idx ON bridge_chats(platform, chat_id);

    CREATE TABLE IF NOT EXISTS gateway_sessions (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES bridge_chats(id) ON DELETE CASCADE,
      backend TEXT NOT NULL,
      mode TEXT NOT NULL,
      runtime_session_id TEXT,
      execution_host TEXT,
      cwd TEXT,
      title TEXT,
      model TEXT,
      status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT,
      last_activity_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS gateway_sessions_chat_idx ON gateway_sessions(chat_id, updated_at);

    CREATE TABLE IF NOT EXISTS claude_limit_changes (
      runtime_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      state TEXT NOT NULL,
      resets_at INTEGER,
      PRIMARY KEY(runtime_id, observed_at)
    );
    CREATE INDEX IF NOT EXISTS claude_limit_latest ON claude_limit_changes(observed_at DESC);

    CREATE TABLE IF NOT EXISTS usage_events (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES gateway_sessions(id) ON DELETE CASCADE,
      event_key TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT,
      ts INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      other_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      requests INTEGER NOT NULL DEFAULT 1,
      estimated_requests INTEGER NOT NULL DEFAULT 0,
      resolution TEXT NOT NULL DEFAULT 'request',
      estimated INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE (session_id, event_key)
    );

    CREATE INDEX IF NOT EXISTS usage_events_ts_idx ON usage_events(ts DESC);
    CREATE INDEX IF NOT EXISTS usage_events_agent_ts_idx ON usage_events(agent, ts DESC);
    CREATE INDEX IF NOT EXISTS usage_events_model_ts_idx ON usage_events(model, ts DESC);
    CREATE INDEX IF NOT EXISTS usage_events_session_idx ON usage_events(session_id);
    CREATE INDEX IF NOT EXISTS usage_events_raw_ts_idx ON usage_events(ts)
      WHERE resolution = 'request';

    CREATE TABLE IF NOT EXISTS bridge_messages (
      id TEXT PRIMARY KEY,
      chat_id TEXT REFERENCES bridge_chats(id),
      direction TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      text TEXT,
      job_run_id TEXT REFERENCES job_runs(id),
      gateway_session_id TEXT REFERENCES gateway_sessions(id),
      platform_msg_id TEXT,
      thread_id TEXT,
      metadata TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS bridge_permissions (
      id TEXT PRIMARY KEY,
      chat_id TEXT,
      gateway_session_id TEXT REFERENCES gateway_sessions(id),
      job_run_id TEXT REFERENCES job_runs(id),
      tool TEXT NOT NULL,
      command TEXT,
      scope TEXT NOT NULL DEFAULT 'once',
      message TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      expires_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      resolved_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS webhooks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      secret TEXT NOT NULL,
      events TEXT NOT NULL DEFAULT '[]',
      actions TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      delivery_key TEXT NOT NULL,
      event TEXT NOT NULL,
      action TEXT,
      repository TEXT,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      job_run_id TEXT REFERENCES job_runs(id) ON DELETE SET NULL,
      error TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      UNIQUE(webhook_id, delivery_key)
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_webhook_idx
      ON webhook_deliveries(webhook_id, created_at);

    CREATE TABLE IF NOT EXISTS flow_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      flow_name TEXT NOT NULL,
      flow_source TEXT NOT NULL,
      definition TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      active TEXT,
      visits TEXT,
      joins TEXT,
      loops TEXT,
      vars TEXT,
      node_executions INTEGER NOT NULL DEFAULT 0,
      paused_secs INTEGER NOT NULL DEFAULT 0,
      halt_reason TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS flow_runs_task_idx ON flow_runs(task_id, status);
    CREATE INDEX IF NOT EXISTS flow_runs_status_idx ON flow_runs(status);

    CREATE TABLE IF NOT EXISTS flow_node_runs (
      id TEXT PRIMARY KEY,
      flow_run_id TEXT NOT NULL REFERENCES flow_runs(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      node_kind TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      retry INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      outcome TEXT,
      summary TEXT,
      error TEXT,
      skill_name TEXT,
      gateway_session_id TEXT REFERENCES gateway_sessions(id) ON DELETE SET NULL,
      command_owner_pid INTEGER,
      loop_position TEXT,
      resume_session INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER,
      ended_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE UNIQUE INDEX IF NOT EXISTS flow_node_runs_attempt_idx
      ON flow_node_runs(flow_run_id, node_id, attempt, retry);
    CREATE INDEX IF NOT EXISTS flow_node_runs_run_idx ON flow_node_runs(flow_run_id, created_at);
    CREATE INDEX IF NOT EXISTS flow_node_runs_status_idx ON flow_node_runs(status);

    CREATE TABLE IF NOT EXISTS standing_goals (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      spec TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      next_review INTEGER NOT NULL,
      evidence TEXT,
      pending INTEGER NOT NULL DEFAULT 0,
      reviews INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS standing_due ON standing_goals(owner,state,next_review);
    CREATE TABLE IF NOT EXISTS heartbeat_offers (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      topic TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      day TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS heartbeat_history ON heartbeat_offers(owner,sent_at);

    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      flow_run_id TEXT REFERENCES flow_runs(id) ON DELETE SET NULL,
      objective TEXT NOT NULL,
      spec TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS goals_task_idx ON goals(task_id);
    CREATE INDEX IF NOT EXISTS goals_status_idx ON goals(status);

    CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
      id UNINDEXED,
      title,
      body,
      tags,
      tokenize='porter ascii'
    );

    CREATE TRIGGER IF NOT EXISTS tasks_ai AFTER INSERT ON tasks BEGIN
      INSERT INTO tasks_fts(id, title, body, tags)
        VALUES (new.id, COALESCE(new.title, ''), COALESCE(new.body, ''), COALESCE(new.tags, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS tasks_ad AFTER DELETE ON tasks BEGIN
      DELETE FROM tasks_fts WHERE id = old.id;
    END;


    CREATE TABLE IF NOT EXISTS session_events (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type       TEXT NOT NULL,
      priority   INTEGER NOT NULL DEFAULT 3,
      data       TEXT NOT NULL,
      data_hash  TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id, priority, created_at DESC);

    CREATE TABLE IF NOT EXISTS session_snapshots (
      id         TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      xml        TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE INDEX IF NOT EXISTS idx_snapshots_session ON session_snapshots(session_id, created_at DESC);
  `);

  const migrations = [
    "ALTER TABLE gateway_sessions ADD COLUMN tokens_version INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE projects ADD COLUMN github_sync TEXT",
    "ALTER TABLE projects ADD COLUMN github_sync_state TEXT",
    "ALTER TABLE tasks ADD COLUMN github_issue_id TEXT",
    "ALTER TABLE tasks ADD COLUMN github_sync TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS tasks_github_issue_idx ON tasks(project_id, github_issue_id)",
    "ALTER TABLE tasks ADD COLUMN git_repo TEXT",
    "ALTER TABLE tasks ADD COLUMN git_branch TEXT",
    "ALTER TABLE tasks ADD COLUMN git_worktree TEXT",
    "ALTER TABLE tasks ADD COLUMN github_issue TEXT",
    "ALTER TABLE tasks ADD COLUMN github_pr TEXT",
    "ALTER TABLE session_events ADD COLUMN data_hash TEXT",
    "ALTER TABLE tasks ADD COLUMN progress INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE tasks ADD COLUMN claimed_by TEXT",
    "ALTER TABLE tasks ADD COLUMN claim_expires_at INTEGER",
    "ALTER TABLE sessions ADD COLUMN agent_version TEXT",
    "ALTER TABLE bridge_chats ADD COLUMN display_name TEXT",
    "ALTER TABLE bridge_chats ADD COLUMN thread_id TEXT",
    "ALTER TABLE bridge_chats ADD COLUMN working_dir TEXT",
    "ALTER TABLE bridge_chats ADD COLUMN updated_at INTEGER NOT NULL DEFAULT (unixepoch())",
    "ALTER TABLE bridge_messages ADD COLUMN role TEXT NOT NULL DEFAULT 'user'",
    "ALTER TABLE bridge_messages ADD COLUMN gateway_session_id TEXT REFERENCES gateway_sessions(id)",
    "ALTER TABLE bridge_messages ADD COLUMN thread_id TEXT",
    "ALTER TABLE bridge_messages ADD COLUMN metadata TEXT",
    "ALTER TABLE bridge_permissions ADD COLUMN gateway_session_id TEXT REFERENCES gateway_sessions(id)",
    "ALTER TABLE bridge_permissions ADD COLUMN scope TEXT NOT NULL DEFAULT 'once'",
    "ALTER TABLE bridge_permissions ADD COLUMN message TEXT",
    "ALTER TABLE bridge_permissions ADD COLUMN expires_at INTEGER",
    "ALTER TABLE gateway_sessions ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE gateway_sessions ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL",
    "UPDATE jobs SET enabled=0 WHERE trigger_type='repeat'",
    "ALTER TABLE jobs ADD COLUMN project_id TEXT REFERENCES projects(id)",
    "ALTER TABLE projects ADD COLUMN host TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS projects_name_idx ON projects(name)",
    "INSERT INTO comments (id, resource_type, resource_id, content, author, created_at) SELECT id, 'task', task_id, content, author, created_at FROM task_notes WHERE 1",
    "DROP TABLE IF EXISTS task_notes",
    "DROP TABLE IF EXISTS task_comments",
    "DROP TABLE IF EXISTS project_comments",
    "ALTER TABLE tasks ADD COLUMN prompt_id TEXT",
    "ALTER TABLE tasks ADD COLUMN required_review INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE tasks ADD COLUMN agent_backend TEXT",
    "ALTER TABLE tasks ADD COLUMN max_review_rounds INTEGER NOT NULL DEFAULT 3",
    "ALTER TABLE gateway_sessions ADD COLUMN role TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN pid INTEGER",
    "ALTER TABLE gateway_sessions ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL",
    "ALTER TABLE gateway_sessions ADD COLUMN review_rounds INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE projects ADD COLUMN max_workers INTEGER",
    "ALTER TABLE projects ADD COLUMN upload_directory TEXT",
    "ALTER TABLE projects ADD COLUMN git_remote_url TEXT",
    // JSON: setup script, dev script, port block and environment for agent worktrees.
    "ALTER TABLE projects ADD COLUMN workspace TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN acpx_agent TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN a2a_url TEXT",
    "ALTER TABLE tasks ADD COLUMN skill_name TEXT",
    "ALTER TABLE jobs ADD COLUMN skill_name TEXT",
    "ALTER TABLE jobs ADD COLUMN system_routine TEXT",
    "ALTER TABLE jobs ADD COLUMN action TEXT",
    "ALTER TABLE jobs ADD COLUMN settings TEXT",
    "ALTER TABLE jobs ADD COLUMN environment TEXT",
    "ALTER TABLE job_runs ADD COLUMN task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL",
    "ALTER TABLE job_runs ADD COLUMN session_id TEXT",
    "ALTER TABLE job_runs ADD COLUMN retry_of TEXT",
    "ALTER TABLE job_runs ADD COLUMN retry_at INTEGER",
    "ALTER TABLE tasks ADD COLUMN auto_start INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE tasks ADD COLUMN agent_model TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN permission_mode TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN summary TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN transcript_path TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN tokens_used INTEGER",
    "ALTER TABLE gateway_sessions ADD COLUMN execution_host TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN usage_version INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE gateway_sessions ADD COLUMN usage_synced_at INTEGER",
    // Housekeeping a re-sync must not overwrite: a human rename and a hidden row.
    "ALTER TABLE gateway_sessions ADD COLUMN display_title TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN hidden_at INTEGER",
    "ALTER TABLE gateway_sessions ADD COLUMN automatic INTEGER NOT NULL DEFAULT 0",
    // Drift fix: schema.ts has declared bridge_chats.project_id for a while, but
    // it was only ever added to existing DBs out-of-band — fresh installs never
    // got it, so any drizzle insert into bridge_chats failed. Skipped as a
    // duplicate-column no-op on DBs that already have it.
    "ALTER TABLE bridge_chats ADD COLUMN project_id TEXT REFERENCES projects(id)",
    // Flow graphs: which graph a task runs, or an inline graph for that task alone.
    "ALTER TABLE tasks ADD COLUMN flow_name TEXT",
    "ALTER TABLE tasks ADD COLUMN flow_override TEXT",
    // A retry re-runs one graph visit, so it needs its own coordinate: sharing
    // `attempt` with the engine's visit counter made a later visit to the same
    // node collide with the retry's row and strand the run.
    "ALTER TABLE flow_node_runs ADD COLUMN retry INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE flow_node_runs ADD COLUMN command_owner_pid INTEGER",
    "ALTER TABLE flow_node_runs ADD COLUMN loop_position TEXT",
    "ALTER TABLE flow_runs ADD COLUMN loops TEXT",
    "ALTER TABLE flow_runs ADD COLUMN paused_secs INTEGER NOT NULL DEFAULT 0",
    "DROP INDEX IF EXISTS flow_node_runs_attempt_idx",
    "CREATE UNIQUE INDEX IF NOT EXISTS flow_node_runs_attempt_idx ON flow_node_runs(flow_run_id, node_id, attempt, retry)",
    "ALTER TABLE webhooks ADD COLUMN name TEXT NOT NULL DEFAULT 'Webhook'",
    "ALTER TABLE webhooks ADD COLUMN provider TEXT NOT NULL DEFAULT 'generic'",
    "ALTER TABLE webhooks ADD COLUMN secret TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE tasks ADD COLUMN origin_session_id TEXT",
    "CREATE INDEX IF NOT EXISTS tasks_origin_session_idx ON tasks(origin_session_id)",
    "ALTER TABLE webhooks ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
    "ALTER TABLE webhooks ADD COLUMN actions TEXT NOT NULL DEFAULT '[]'",
    // SQLite only permits constant defaults when adding a column to an existing
    // table. Backfill from created_at after adding the compatibility column.
    "ALTER TABLE webhooks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0",
    "UPDATE webhooks SET updated_at=created_at WHERE updated_at=0",
    // Legacy rows predate signed receivers and have no usable secret. Keep them
    // disabled until an operator rotates the secret explicitly.
    "UPDATE webhooks SET enabled=0 WHERE secret=''",
    "ALTER TABLE usage_events ADD COLUMN billing TEXT",
    "ALTER TABLE usage_events ADD COLUMN tier TEXT NOT NULL DEFAULT 'standard'",
    "ALTER TABLE usage_events ADD COLUMN requests INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE usage_events ADD COLUMN estimated_requests INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE usage_events ADD COLUMN resolution TEXT NOT NULL DEFAULT 'request'",
    "UPDATE usage_events SET estimated_requests=1 WHERE estimated=1 AND estimated_requests=0",
    "UPDATE usage_events SET resolution='rollup' WHERE resolution IN ('day','model')",
    "CREATE INDEX IF NOT EXISTS usage_events_raw_ts_idx ON usage_events(ts) WHERE resolution='request'",
    "ALTER TABLE gateway_sessions ADD COLUMN parent_session_id TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN native_starter_id TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN spawned_from_session_id TEXT",
    "ALTER TABLE gateway_sessions ADD COLUMN notify TEXT",
    // Deleting a project archives it first; the maintenance sweep purges it once
    // delete_after passes, so an accidental delete stays recoverable for a while.
    "ALTER TABLE projects ADD COLUMN archived_at INTEGER",
    "ALTER TABLE projects ADD COLUMN delete_after INTEGER",
    "ALTER TABLE scratchpads ADD COLUMN archived_at INTEGER",
    "ALTER TABLE scratchpads ADD COLUMN delete_after INTEGER",
    "CREATE INDEX IF NOT EXISTS scratchpads_delete_after_idx ON scratchpads(delete_after) WHERE delete_after IS NOT NULL",
  ];
  for (const statement of migrations) {
    try {
      sqlite.exec(statement);
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
      // Idempotent migrations: a column/table/index already exists, or a legacy
      // source table for a data-copy migration was never created. Anything else
      // (disk full, locked DB, malformed SQL, corruption) is a real failure.
      const expected =
        msg.includes("duplicate column name") ||
        msg.includes("already exists") ||
        msg.includes("no such table") ||
        msg.includes("no such column");
      if (!expected) {
        throw new Error(`DB migration failed: ${statement}\n  → ${msg}`);
      }
    }
  }

  // Workflow-owned sessions use task_id for execution and review routing. Manual
  // associations use session_meta and must not be restored after detaching.
  sqlite
    .transaction(() => {
      sqlite.exec(`
      INSERT OR IGNORE INTO session_meta(session_id, kind, target_id)
        SELECT g.id, 'task', g.task_id FROM gateway_sessions g
        JOIN tasks t ON t.id = g.task_id
        WHERE g.chat_id IS NOT '__task-loop__';
      UPDATE gateway_sessions SET task_id = NULL
        WHERE task_id IS NOT NULL AND chat_id IS NOT '__task-loop__';
    `);
    })
    .immediate();
  mergeDuplicateLiveSessions(sqlite);
  sqlite.exec(INDEXES);
  installAutomaticSessions(sqlite);
  syncTaskSearchTrigger(sqlite);

  // FTS5 has no unique constraint on id: INSERT OR IGNORE appended another
  // copy on every open. Repair existing copies and backfill only missing tasks.
  // Serialize the repair/backfill with task writers and other initializers.
  sqlite
    .transaction(() => {
      sqlite.exec(`
      DELETE FROM tasks_fts
        WHERE rowid NOT IN (SELECT MIN(rowid) FROM tasks_fts GROUP BY id);
      INSERT INTO tasks_fts(id, title, body, tags)
        SELECT id, COALESCE(title, ''), COALESCE(body, ''), COALESCE(tags, '')
        FROM tasks
        WHERE id NOT IN (SELECT id FROM tasks_fts WHERE id IS NOT NULL);
    `);
    })
    .immediate();

  installReusableWebhooks(sqlite);

  try {
    sqlite.exec(`INSERT OR IGNORE INTO bridge_chats (id, platform, chat_id, mode, authorized, updated_at, created_at)
      VALUES ('__task-loop__', 'telegram', '__task-loop__', 'direct', 0, unixepoch(), unixepoch())`);
    sqlite.exec(`INSERT OR IGNORE INTO bridge_chats (id, platform, chat_id, mode, authorized, updated_at, created_at)
      VALUES ('__live-sessions__', 'telegram', '__live-sessions__', 'direct', 0, unixepoch(), unixepoch())`);
  } catch {}
}

// Runner and watcher write separate rows, in either order. Mark the native row
// only once so a subsequent "Show in list" survives resumes and restarts.
function installAutomaticSessions(sqlite: Database): void {
  sqlite
    .transaction(() => {
      if (
        sqlite
          .query(
            "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='automatic_session_insert'",
          )
          .get()
      )
        return;
      sqlite.exec(`
      CREATE INDEX IF NOT EXISTS gateway_sessions_runner_native_idx
        ON gateway_sessions(backend, IFNULL(execution_host, ''), runtime_session_id)
        WHERE chat_id = '__task-loop__' AND runtime_session_id IS NOT NULL;
    `);
      const mark = `UPDATE gateway_sessions SET automatic=1, hidden_at=COALESCE(hidden_at, unixepoch())
      WHERE chat_id='__live-sessions__' AND automatic=0 AND runtime_session_id IS NOT NULL`;
      const owned = `EXISTS (
      SELECT 1 FROM gateway_sessions runner WHERE runner.chat_id='__task-loop__'
        AND runner.backend=gateway_sessions.backend
        AND IFNULL(runner.execution_host,'')=IFNULL(gateway_sessions.execution_host,'')
        AND runner.runtime_session_id=gateway_sessions.runtime_session_id
    )`;
      sqlite.exec(`${mark} AND ${owned}`);
      for (const [name, event] of [
        ["insert", "INSERT"],
        ["update", "UPDATE OF runtime_session_id, execution_host, backend"],
      ]) {
        sqlite.exec(`
        CREATE TRIGGER automatic_session_${name} AFTER ${event} ON gateway_sessions
        WHEN NEW.chat_id IN ('__task-loop__','__live-sessions__') AND NEW.runtime_session_id IS NOT NULL
        BEGIN
          ${mark} AND backend=NEW.backend AND IFNULL(execution_host,'')=IFNULL(NEW.execution_host,'')
            AND runtime_session_id=NEW.runtime_session_id AND ${owned};
        END;
      `);
      }
    })
    .immediate();
}

const LIVE_SESSION_REFERENCES = [
  "UPDATE OR IGNORE usage_events SET session_id=$keep WHERE session_id=$drop",
  "DELETE FROM usage_events WHERE session_id=$drop",
  "UPDATE bridge_messages SET gateway_session_id=$keep WHERE gateway_session_id=$drop",
  "UPDATE bridge_permissions SET gateway_session_id=$keep WHERE gateway_session_id=$drop",
  "UPDATE flow_node_runs SET gateway_session_id=$keep WHERE gateway_session_id=$drop",
  "UPDATE session_handoffs SET live_session_id=$keep WHERE live_session_id=$drop",
  "UPDATE notifications SET source_id=$keep WHERE source_id=$drop",
  "UPDATE OR IGNORE notification_session_sources SET source_id=$keep WHERE source_id=$drop",
  "DELETE FROM notification_session_sources WHERE source_id=$drop",
  "UPDATE tasks SET origin_session_id=$keep WHERE origin_session_id=$drop",
  "UPDATE OR IGNORE session_meta SET session_id=$keep WHERE session_id=$drop",
  "DELETE FROM session_meta WHERE session_id=$drop",
  "UPDATE session_messages SET target_session_id=$keep WHERE target_session_id=$drop",
  "UPDATE session_messages SET sender_session_id=$keep WHERE sender_session_id=$drop",
  `UPDATE chat_threads SET data=json_set(data, '$.sourceId', $keep)
     WHERE json_valid(data) AND json_extract(data, '$.sourceId')=$drop`,
];

export function mergeDuplicateLiveSessions(sqlite: Database): number {
  if (
    sqlite
      .query("SELECT 1 FROM sqlite_master WHERE name = 'gateway_sessions_live_native_idx'")
      .get()
  )
    return 0;
  const twins = sqlite
    .query<{ keepId: string; dropId: string }, []>(
      `SELECT keep.id AS keepId, twin.id AS dropId FROM gateway_sessions twin
       JOIN gateway_sessions keep ON keep.id = (
         SELECT candidate.id FROM gateway_sessions candidate
         WHERE candidate.chat_id = twin.chat_id AND candidate.backend = twin.backend
           AND IFNULL(candidate.execution_host, '') = IFNULL(twin.execution_host, '')
           AND candidate.runtime_session_id = twin.runtime_session_id
         ORDER BY candidate.updated_at DESC, candidate.rowid ASC LIMIT 1)
       WHERE twin.chat_id = '__live-sessions__' AND twin.runtime_session_id IS NOT NULL
         AND twin.id <> keep.id`,
    )
    .all();
  if (!twins.length) return 0;
  sqlite
    .transaction(() => {
      for (const { keepId: keep, dropId: drop } of twins) {
        sqlite
          .query(
            `UPDATE gateway_sessions SET
             display_title = COALESCE(display_title, (SELECT display_title FROM gateway_sessions WHERE id = $drop)),
             hidden_at = COALESCE(hidden_at, (SELECT hidden_at FROM gateway_sessions WHERE id = $drop)),
             task_id = COALESCE(task_id, (SELECT task_id FROM gateway_sessions WHERE id = $drop))
           WHERE id = $keep`,
          )
          .run({ $keep: keep, $drop: drop });
        for (const statement of LIVE_SESSION_REFERENCES) {
          try {
            sqlite.query(statement).run({ $keep: keep, $drop: drop });
          } catch (err) {
            if (!String(err).toLowerCase().includes("no such table")) throw err;
          }
        }
        sqlite.query("DELETE FROM gateway_sessions WHERE id = $drop").run({ $drop: drop });
      }
    })
    .immediate();
  return twins.length;
}

// Foreign-key children and hot list filters. SQLite looks up FK children on every parent
// delete, so an unindexed child column means a full scan of that table per deleted row.
const INDEXES = `
  CREATE INDEX IF NOT EXISTS tasks_project_status_updated_idx ON tasks(project_id, status, updated_at);
  CREATE INDEX IF NOT EXISTS tasks_status_updated_idx ON tasks(status, updated_at);
  CREATE INDEX IF NOT EXISTS sessions_project_created_idx ON sessions(project_id, created_at);
  CREATE INDEX IF NOT EXISTS sessions_job_run_idx ON sessions(job_run_id);
  CREATE INDEX IF NOT EXISTS gateway_sessions_task_idx ON gateway_sessions(task_id, updated_at);
  CREATE INDEX IF NOT EXISTS gateway_sessions_activity_idx ON gateway_sessions(chat_id, last_activity_at);
  CREATE INDEX IF NOT EXISTS gateway_sessions_status_role_idx ON gateway_sessions(status, role);
  CREATE INDEX IF NOT EXISTS gateway_sessions_project_idx ON gateway_sessions(project_id);
  CREATE INDEX IF NOT EXISTS gateway_sessions_parent_idx ON gateway_sessions(backend, parent_session_id);
  CREATE INDEX IF NOT EXISTS gateway_sessions_native_starter_idx ON gateway_sessions(backend, native_starter_id);
  CREATE INDEX IF NOT EXISTS gateway_sessions_spawned_from_idx ON gateway_sessions(backend, spawned_from_session_id);
  CREATE UNIQUE INDEX IF NOT EXISTS gateway_sessions_live_native_idx
    ON gateway_sessions(backend, IFNULL(execution_host, ''), runtime_session_id)
    WHERE chat_id = '__live-sessions__' AND runtime_session_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS job_runs_task_idx ON job_runs(task_id);
  CREATE INDEX IF NOT EXISTS job_runs_created_idx ON job_runs(created_at);
  CREATE INDEX IF NOT EXISTS job_runs_status_idx ON job_runs(status);
  CREATE INDEX IF NOT EXISTS job_runs_retry_of_idx ON job_runs(retry_of);
  CREATE INDEX IF NOT EXISTS jobs_project_idx ON jobs(project_id);
  CREATE INDEX IF NOT EXISTS bridge_messages_chat_idx ON bridge_messages(chat_id);
  CREATE INDEX IF NOT EXISTS bridge_messages_run_idx ON bridge_messages(job_run_id);
  CREATE INDEX IF NOT EXISTS bridge_messages_gw_idx ON bridge_messages(gateway_session_id);
  CREATE INDEX IF NOT EXISTS bridge_permissions_gw_idx ON bridge_permissions(gateway_session_id);
  CREATE INDEX IF NOT EXISTS bridge_permissions_run_idx ON bridge_permissions(job_run_id);
  CREATE INDEX IF NOT EXISTS flow_node_runs_task_idx ON flow_node_runs(task_id);
  CREATE INDEX IF NOT EXISTS flow_node_runs_gw_idx ON flow_node_runs(gateway_session_id);
  CREATE INDEX IF NOT EXISTS webhook_deliveries_run_idx ON webhook_deliveries(job_run_id);
`;

// Re-index search only when searchable text changes: status, progress and claim updates
// are constant during agent work. Older databases have an unconditional trigger.
const TASKS_AU = `CREATE TRIGGER tasks_au AFTER UPDATE OF title, body, tags ON tasks BEGIN
    DELETE FROM tasks_fts WHERE id = old.id;
    INSERT INTO tasks_fts(id, title, body, tags)
      VALUES (new.id, COALESCE(new.title, ''), COALESCE(new.body, ''), COALESCE(new.tags, ''));
  END`;

function syncTaskSearchTrigger(sqlite: Database): void {
  const current = sqlite
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='tasks_au'",
    )
    .get();
  if (current?.sql === TASKS_AU) return;
  sqlite
    .transaction(() => {
      sqlite.exec("DROP TRIGGER IF EXISTS tasks_au");
      sqlite.exec(TASKS_AU);
    })
    .immediate();
}

// Tables of the removed wiki and knowledge digest; knowledge bases with digests replaced them.
const RETIRED_TABLES = [
  "evidence_fts",
  "evidence_embeddings",
  "evidence_passages",
  "evidence_versions",
  "evidence_sources",
  "wiki_contribution_attempts",
  "wiki_contributions",
  "wiki_fts",
  "wiki_revisions",
  "wiki_pages",
  "knowledge_digests",
  "skill_evaluation_jobs",
  "skill_evaluations",
  "skill_proposals",
  "skill_activations",
];

function dropRetiredTables(sqlite: Database): void {
  for (const table of RETIRED_TABLES) sqlite.exec(`DROP TABLE IF EXISTS ${table}`);
}

export function createDb(dbPath?: string): ReturnType<typeof drizzle<typeof schema>> {
  const config = loadConfig();
  const path = dbPath ?? config.db.path;

  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const sqlite = new Database(path);
  // Connection setup itself writes database metadata. A second process can
  // arrive before WAL setup, so install the busy handler before any pragma.
  sqlite.exec("PRAGMA busy_timeout=5000;");
  // New databases reclaim freed pages in bounded daily passes (see retention.ts).
  // An existing database keeps its current mode; switching it needs a one-time VACUUM.
  if (path !== ":memory:") sqlite.exec("PRAGMA auto_vacuum=INCREMENTAL;");
  sqlite.exec("PRAGMA journal_mode=WAL;");
  sqlite.exec("PRAGMA foreign_keys=ON;");
  sqlite.exec("PRAGMA synchronous=NORMAL;");
  // Auto-checkpoint the WAL every ~1000 pages. Continuous overlapping readers
  // can still defer it, so the scheduler also runs a periodic TRUNCATE
  // checkpoint (see checkpointWal) to stop the WAL growing unbounded.
  sqlite.exec("PRAGMA wal_autocheckpoint=1000;");

  try {
    backupBeforeChatActivity(sqlite, path);
  } catch (error) {
    sqlite.close();
    throw error;
  }
  setupDb(sqlite);
  sqlite.exec(`CREATE TABLE IF NOT EXISTS session_handoffs (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    request TEXT NOT NULL,
    session_id TEXT NOT NULL,
    execution_host TEXT,
    repo_root TEXT NOT NULL,
    token_hash TEXT,
    expires_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    cwd TEXT,
    live_session_id TEXT REFERENCES gateway_sessions(id) ON DELETE CASCADE,
    error TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS session_handoffs_live_idx ON session_handoffs(live_session_id)",
  );
  sqlite.exec(`CREATE TABLE IF NOT EXISTS session_sends (
    id TEXT PRIMARY KEY,
    live_session_id TEXT NOT NULL REFERENCES gateway_sessions(id) ON DELETE CASCADE,
    host_label TEXT NOT NULL,
    host_url TEXT NOT NULL,
    project TEXT NOT NULL,
    handoff_id TEXT,
    remote_session_id TEXT,
    branch TEXT,
    "commit" TEXT,
    left_behind TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  )`);
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS session_sends_live_idx ON session_sends(live_session_id, created_at)",
  );
  // Refreshes planner statistics for the indexes above; cheap when nothing changed.
  sqlite.exec("PRAGMA optimize=0x10002;");
  dropRetiredTables(sqlite);
  installAudit(sqlite);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS team_config (
      kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, credential TEXT,
      PRIMARY KEY(kind,id)
    );
    CREATE TABLE IF NOT EXISTS team_tasks (
      direction TEXT NOT NULL, peer TEXT NOT NULL, request_id TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE, origin TEXT NOT NULL, digest TEXT NOT NULL,
      state TEXT NOT NULL, result TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(direction,peer,request_id)
    );
    CREATE INDEX IF NOT EXISTS team_tasks_updated ON team_tasks(updated);
    CREATE TABLE IF NOT EXISTS orc_moves (
      dir TEXT NOT NULL, id TEXT NOT NULL, peer TEXT NOT NULL, peer_name TEXT NOT NULL,
      kind TEXT NOT NULL, ref TEXT, title TEXT NOT NULL, mode TEXT NOT NULL,
      digest TEXT NOT NULL, body TEXT, state TEXT NOT NULL, receipt TEXT, note TEXT,
      created INTEGER NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(dir,id)
    );
  `);
  installChat(sqlite);
  installFactoryEffects(sqlite);
  installFactory(sqlite);
  installKnowledgeBases(sqlite);
  installSessionArchive(sqlite);
  installSkillHistory(sqlite);
  installMemories(sqlite);
  upgradeMemoryDigests(sqlite);
  installRules(sqlite);
  installScratchpads(sqlite);
  installMcpPrompts(sqlite);
  installMcpTasks(sqlite);
  installWorkspaceEnvironments(sqlite);
  installProjectSecrets(sqlite);
  new HumanRequestStore(sqlite);
  new SessionMessageStore(sqlite);
  installMonitors(sqlite);
  new NotificationStore(sqlite);

  installChangeTracking(sqlite, path);

  return drizzle(sqlite, { schema });
}

export function getDb(): OrcDb {
  if (!_db) _db = createDb();
  return _db;
}

export function createTestDb(): OrcDb {
  _db = createDb(":memory:");
  return _db;
}

export function getSqlite(db?: OrcDb): Database {
  const d = db ?? getDb();
  return (d as unknown as { $client: Database }).$client;
}

export function projectFolder(projectId: string | null | undefined): string | null {
  if (!projectId) return null;
  return (
    getSqlite()
      .query<{ scope: string | null }, [string]>("SELECT scope FROM projects WHERE id = ?")
      .get(projectId)?.scope ?? null
  );
}

export type DbStorageStats = {
  path: string;
  database_bytes: number;
  wal_bytes: number;
  page_count: number;
  /** Pages allocated to the file but not used by a table or index. */
  freelist_count: number;
  /** 0 = none, 1 = full, 2 = incremental. */
  auto_vacuum: number;
};

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Size and page accounting for the open database. */
export function dbStorageStats(
  sqlite: Database = getSqlite(),
  path = loadConfig().db.path,
): DbStorageStats {
  const onDisk = path !== ":memory:";
  return {
    path,
    database_bytes: onDisk ? fileSize(path) : 0,
    wal_bytes: onDisk ? fileSize(`${path}-wal`) : 0,
    page_count:
      sqlite.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0,
    freelist_count:
      sqlite.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ??
      0,
    auto_vacuum:
      sqlite.query<{ auto_vacuum: number }, []>("PRAGMA auto_vacuum").get()?.auto_vacuum ?? 0,
  };
}

/**
 * Reads storage stats without creating or migrating the database, so `orc
 * doctor` can inspect an install that is not running. Returns null when the
 * file is absent or cannot be opened read-only.
 */
export function readDbStorageStats(path = loadConfig().db.path): DbStorageStats | null {
  if (path === ":memory:" || !existsSync(path)) return null;
  let sqlite: Database | null = null;
  try {
    sqlite = new Database(path, { readonly: true });
    return dbStorageStats(sqlite, path);
  } catch {
    return null;
  } finally {
    sqlite?.close();
  }
}

// Force a WAL checkpoint and truncate the -wal file. Safe to call periodically;
// TRUNCATE only shrinks the file when no reader is mid-transaction, otherwise
// it checkpoints what it can and leaves the rest.
export function checkpointWal(): void {
  getSqlite().exec("PRAGMA wal_checkpoint(TRUNCATE);");
}

export function closeDb(): void {
  if (_db) {
    try {
      const sqlite = getSqlite(_db);
      stopChangeTracking(sqlite);
      // Final checkpoint so the -wal file is folded back into the DB and doesn't
      // linger after shutdown, then release the handle.
      try {
        sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } catch {
        /* checkpoint is best-effort */
      }
      sqlite.close();
    } catch {
      /* already closed / nothing to release */
    }
  }
  _db = null;
}
