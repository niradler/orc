import type { LoopPosition } from "@orcai/core/flow";
import type { GithubSyncConfig, GithubSyncState, GithubTaskSync } from "@orcai/core/github-sync";
import { type JobAction, type Routine, upgradeJobAction } from "@orcai/core/job-actions";
import type { JobEnvironment, JobSettings } from "@orcai/core/job-settings";
import type { SessionHandoffRequest } from "@orcai/core/session-handoff";
import type { WorkspaceEnvironment } from "@orcai/core/workspace-settings";
import { sql } from "drizzle-orm";
import {
  customType,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { chatSummary } from "./chat-summary.js";

const jobAction = customType<{ data: JobAction | null; driverData: string | null }>({
  dataType: () => "text",
  toDriver: (value) => (value === null ? null : JSON.stringify(value)),
  fromDriver: (value) => (value === null ? null : upgradeJobAction(JSON.parse(value))),
});

const timestamps = {
  created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updated_at: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
};

export const chat_threads = sqliteTable(
  "chat_threads",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    updated_at: integer("updated_at").notNull(),
    data: text("data").notNull(),
  },
  (t) => [
    index("chat_threads_updated_idx").on(t.updated_at),
    index("chat_threads_summary_idx").on(
      t.updated_at,
      t.id,
      ...chatSummary.expressions.map((expression) => sql.raw(expression)),
    ),
    index("chat_threads_source_idx")
      .on(sql`json_extract(${t.data}, '$.sourceId')`)
      .where(sql`json_valid(${t.data})`),
    index("chat_threads_runtime_idx")
      .on(sql`json_extract(${t.data}, '$.runtimeId')`)
      .where(sql`json_valid(${t.data})`),
    index("chat_threads_parent_idx")
      .on(sql`json_extract(${t.data}, '$.spawnedBy.sessionId')`)
      .where(sql`json_valid(${t.data})`),
  ],
);

export const chat_activity = sqliteTable(
  "chat_activity",
  {
    thread_id: text("thread_id").notNull(),
    message_id: text("message_id").notNull(),
    kind: text("kind").notNull(),
    position: integer("position").notNull(),
    data: text("data").notNull(),
  },
  (t) => [primaryKey({ columns: [t.thread_id, t.message_id, t.kind, t.position] })],
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    status: text("status", { enum: ["active", "archived", "paused"] })
      .default("active")
      .notNull(),
    scope: text("scope"),
    host: text("host"),
    git_remote_url: text("git_remote_url"),
    github_sync: text("github_sync", { mode: "json" }).$type<GithubSyncConfig>(),
    github_sync_state: text("github_sync_state", { mode: "json" }).$type<GithubSyncState>(),
    tags: text("tags", { mode: "json" }).$type<string[]>(),
    obsidian_path: text("obsidian_path"),
    max_workers: integer("max_workers"),
    upload_directory: text("upload_directory"),
    workspace: text("workspace", { mode: "json" }).$type<WorkspaceEnvironment>(),
    /** When the project last moved to archived; null while active or paused. */
    archived_at: integer("archived_at", { mode: "timestamp" }),
    /** Scheduled permanent deletion; the maintenance sweep purges it once reached. */
    delete_after: integer("delete_after", { mode: "timestamp" }),
    ...timestamps,
  },
  (t) => [uniqueIndex("projects_name_idx").on(t.name)],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    project_id: text("project_id").references(() => projects.id),
    title: text("title").notNull(),
    body: text("body"),
    git_repo: text("git_repo"),
    git_branch: text("git_branch"),
    git_worktree: text("git_worktree"),
    github_issue: text("github_issue"),
    github_issue_id: text("github_issue_id"),
    github_sync: text("github_sync", { mode: "json" }).$type<GithubTaskSync>(),
    github_pr: text("github_pr"),
    status: text("status", {
      enum: [
        "todo",
        "queued",
        "doing",
        "review",
        "changes_requested",
        "blocked",
        "done",
        "paused",
        "cancelled",
      ],
    })
      .default("todo")
      .notNull(),
    priority: text("priority", { enum: ["low", "normal", "high", "critical"] })
      .default("normal")
      .notNull(),
    progress: integer("progress").default(0).notNull(),
    due_at: integer("due_at", { mode: "timestamp" }),
    tags: text("tags", { mode: "json" }).$type<string[]>(),
    author: text("author").default("human").notNull(),
    claimed_by: text("claimed_by"),
    claim_expires_at: integer("claim_expires_at", { mode: "timestamp" }),
    skill_name: text("skill_name"),
    required_review: integer("required_review", { mode: "boolean" }).default(true).notNull(),
    agent_backend: text("agent_backend"),
    agent_model: text("agent_model"),
    max_review_rounds: integer("max_review_rounds").default(3).notNull(),
    auto_start: integer("auto_start", { mode: "boolean" }).default(true).notNull(),
    flow_name: text("flow_name"),
    // An inline graph for this task alone, for work whose shape no named flow
    // covers. Takes precedence over flow_name.
    flow_override: text("flow_override", { mode: "json" }).$type<unknown>(),
    origin_session_id: text("origin_session_id"),
    ...timestamps,
  },
  (t) => [uniqueIndex("tasks_github_issue_idx").on(t.project_id, t.github_issue_id)],
);

export const comments = sqliteTable(
  "comments",
  {
    id: text("id").primaryKey(),
    resource_type: text("resource_type", {
      enum: ["task", "project", "job", "memory"],
    }).notNull(),
    resource_id: text("resource_id").notNull(),
    content: text("content").notNull(),
    author: text("author").default("human").notNull(),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [index("comments_resource_idx").on(t.resource_type, t.resource_id)],
);

export const session_meta = sqliteTable(
  "session_meta",
  {
    session_id: text("session_id").notNull(),
    kind: text("kind", { enum: ["task", "github_issue", "github_pr"] }).notNull(),
    target_id: text("target_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.session_id, t.kind, t.target_id] }),
    index("session_meta_target_idx").on(t.kind, t.target_id),
  ],
);

export const task_links = sqliteTable(
  "task_links",
  {
    id: text("id").primaryKey(),
    from_task_id: text("from_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    to_task_id: text("to_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    link_type: text("link_type", {
      enum: [
        "blocks",
        "blocked_by",
        "relates_to",
        "duplicates",
        "clones",
        "subtask_of",
        "parent_of",
      ],
    }).notNull(),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    index("task_links_from_idx").on(t.from_task_id),
    index("task_links_to_idx").on(t.to_task_id),
  ],
);

// memories, memory_changes and memory_usage are raw SQL owned by MemoryStore (memories.ts).
// scratchpads is raw SQL owned by ScratchpadStore (scratchpads.ts).

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    project_id: text("project_id").references(() => projects.id),
    name: text("name").notNull(),
    description: text("description"),
    command: text("command").notNull(),
    action: jobAction("action"),
    system_routine: text("system_routine").$type<Routine>(),
    skill_name: text("skill_name"),
    prompt_vars: text("prompt_vars", { mode: "json" }).$type<Record<string, string>>(),
    inject_context: integer("inject_context", { mode: "boolean" }).default(true).notNull(),
    trigger_type: text("trigger_type", {
      enum: ["one-shot", "cron", "watch", "webhook", "task", "manual", "bridge-msg"],
    }).notNull(),
    cron_expr: text("cron_expr"),
    watch_path: text("watch_path"),
    run_at: integer("run_at", { mode: "timestamp" }),
    timeout_secs: integer("timeout_secs").default(300).notNull(),
    max_retries: integer("max_retries").default(0).notNull(),
    overlap: text("overlap", { enum: ["skip", "queue", "kill"] })
      .default("skip")
      .notNull(),
    settings: text("settings", { mode: "json" }).$type<JobSettings>(),
    environment: text("environment", { mode: "json" }).$type<JobEnvironment>(),
    env_vars: text("env_vars", { mode: "json" }).$type<Record<string, string>>(),
    working_dir: text("working_dir"),
    notify_on: text("notify_on", { enum: ["never", "failure", "always"] })
      .default("failure")
      .notNull(),
    notify_channel: text("notify_channel").default("telegram").notNull(),
    os_installed: integer("os_installed", { mode: "boolean" }).default(false).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
    last_run_at: integer("last_run_at", { mode: "timestamp" }),
    next_run_at: integer("next_run_at", { mode: "timestamp" }),
    run_count: integer("run_count").default(0).notNull(),
    ...timestamps,
  },
  (t) => [uniqueIndex("jobs_name_idx").on(t.name)],
);

export const job_runs = sqliteTable(
  "job_runs",
  {
    id: text("id").primaryKey(),
    job_id: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["pending", "running", "success", "failed", "cancelled", "skipped"],
    }).notNull(),
    task_id: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    session_id: text("session_id"),
    trigger_by: text("trigger_by"),
    started_at: integer("started_at", { mode: "timestamp" }),
    ended_at: integer("ended_at", { mode: "timestamp" }),
    exit_code: integer("exit_code"),
    stdout: text("stdout"),
    stderr: text("stderr"),
    error_msg: text("error_msg"),
    retry_num: integer("retry_num").default(0).notNull(),
    retry_of: text("retry_of"),
    retry_at: integer("retry_at", { mode: "timestamp" }),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [index("job_runs_job_id_idx").on(t.job_id), index("job_runs_retry_of_idx").on(t.retry_of)],
);

export const job_run_logs = sqliteTable(
  "job_run_logs",
  {
    id: integer("id", { mode: "number" }).primaryKey({ autoIncrement: true }),
    run_id: text("run_id")
      .notNull()
      .references(() => job_runs.id, { onDelete: "cascade" }),
    ts: integer("ts", { mode: "timestamp" }).notNull(),
    stream: text("stream", { enum: ["stdout", "stderr"] }).notNull(),
    line: text("line").notNull(),
  },
  (t) => [index("job_run_logs_run_id_idx").on(t.run_id, t.ts)],
);

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  agent: text("agent").notNull(),
  agent_version: text("agent_version"),
  project_id: text("project_id").references(() => projects.id),
  job_run_id: text("job_run_id").references(() => job_runs.id, {
    onDelete: "set null",
  }),
  summary: text("summary"),
  events: text("events", { mode: "json" }).$type<unknown[]>(),
  snapshot: text("snapshot"),
  tokens_used: integer("tokens_used"),
  created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

export const bridge_chats = sqliteTable(
  "bridge_chats",
  {
    id: text("id").primaryKey(),
    platform: text("platform", {
      enum: ["telegram", "slack", "slack-user", "github", "discord", "feishu"],
    }).notNull(),
    chat_id: text("chat_id").notNull(),
    username: text("username"),
    display_name: text("display_name"),
    mode: text("mode").default("direct").notNull(),
    authorized: integer("authorized", { mode: "boolean" }).default(false).notNull(),
    session_id: text("session_id"),
    thread_id: text("thread_id"),
    working_dir: text("working_dir"),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    updated_at: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [uniqueIndex("bridge_chats_platform_chat_idx").on(t.platform, t.chat_id)],
);

export const bridge_messages = sqliteTable("bridge_messages", {
  id: text("id").primaryKey(),
  chat_id: text("chat_id").references(() => bridge_chats.id),
  direction: text("direction", { enum: ["in", "out"] }).notNull(),
  role: text("role", { enum: ["system", "user", "assistant"] })
    .default("user")
    .notNull(),
  text: text("text"),
  job_run_id: text("job_run_id").references(() => job_runs.id, {
    onDelete: "set null",
  }),
  gateway_session_id: text("gateway_session_id").references(() => gateway_sessions.id),
  platform_msg_id: text("platform_msg_id"),
  thread_id: text("thread_id"),
  metadata: text("metadata", { mode: "json" }).$type<Record<string, unknown>>(),
  created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

export const bridge_permissions = sqliteTable("bridge_permissions", {
  id: text("id").primaryKey(),
  chat_id: text("chat_id"),
  gateway_session_id: text("gateway_session_id").references(() => gateway_sessions.id),
  job_run_id: text("job_run_id").references(() => job_runs.id, {
    onDelete: "set null",
  }),
  tool: text("tool").notNull(),
  command: text("command"),
  scope: text("scope", { enum: ["once", "session"] })
    .default("once")
    .notNull(),
  message: text("message"),
  status: text("status", { enum: ["pending", "approved", "denied", "expired"] })
    .default("pending")
    .notNull(),
  expires_at: integer("expires_at", { mode: "timestamp" }),
  created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  resolved_at: integer("resolved_at", { mode: "timestamp" }),
});

export const gateway_sessions = sqliteTable(
  "gateway_sessions",
  {
    id: text("id").primaryKey(),
    chat_id: text("chat_id").references(() => bridge_chats.id, {
      onDelete: "cascade",
    }),
    backend: text("backend").notNull(),
    mode: text("mode").notNull(),
    runtime_session_id: text("runtime_session_id"),
    parent_session_id: text("parent_session_id"),
    native_starter_id: text("native_starter_id"),
    spawned_from_session_id: text("spawned_from_session_id"),
    notify: text("notify", { enum: ["auto", "all", "final", "none"] }),
    execution_host: text("execution_host"),
    cwd: text("cwd"),
    acpx_agent: text("acpx_agent"),
    a2a_url: text("a2a_url"),
    title: text("title"),
    // A human's name wins over the title the agent store reports, which a re-sync rewrites.
    display_title: text("display_title"),
    automatic: integer("automatic", { mode: "boolean" }).default(false).notNull(),
    hidden_at: integer("hidden_at", { mode: "timestamp" }),
    model: text("model"),
    status: text("status", { enum: ["idle", "running", "stopped", "error"] })
      .default("idle")
      .notNull(),
    auto_approve: integer("auto_approve", { mode: "boolean" }).default(false).notNull(),
    permission_mode: text("permission_mode"),
    summary: text("summary"),
    transcript_path: text("transcript_path"),
    tokens_used: integer("tokens_used"),
    tokens_version: integer("tokens_version").notNull().default(0),
    usage_version: integer("usage_version").notNull().default(0),
    usage_synced_at: integer("usage_synced_at"),
    task_id: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    last_error: text("last_error"),
    role: text("role", { enum: ["main", "worker", "reviewer"] }),
    pid: integer("pid"),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    review_rounds: integer("review_rounds").default(0).notNull(),
    last_activity_at: integer("last_activity_at", { mode: "timestamp" }),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
    updated_at: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    index("gateway_sessions_chat_idx").on(t.chat_id, t.updated_at),
    index("gateway_sessions_parent_idx").on(t.backend, t.parent_session_id),
    index("gateway_sessions_native_starter_idx").on(t.backend, t.native_starter_id),
    index("gateway_sessions_spawned_from_idx").on(t.backend, t.spawned_from_session_id),
  ],
);

export const usage_events = sqliteTable(
  "usage_events",
  {
    id: text("id").primaryKey(),
    session_id: text("session_id")
      .notNull()
      .references(() => gateway_sessions.id, { onDelete: "cascade" }),
    billing: text("billing"),
    tier: text("tier").notNull().default("standard"),
    event_key: text("event_key").notNull(),
    agent: text("agent").notNull(),
    model: text("model"),
    ts: integer("ts").notNull(),
    input_tokens: integer("input_tokens").notNull().default(0),
    output_tokens: integer("output_tokens").notNull().default(0),
    cache_read_tokens: integer("cache_read_tokens").notNull().default(0),
    cache_write_tokens: integer("cache_write_tokens").notNull().default(0),
    reasoning_tokens: integer("reasoning_tokens").notNull().default(0),
    other_tokens: integer("other_tokens").notNull().default(0),
    total_tokens: integer("total_tokens").notNull().default(0),
    requests: integer("requests").notNull().default(1),
    estimated_requests: integer("estimated_requests").notNull().default(0),
    resolution: text("resolution", { enum: ["request", "rollup"] })
      .notNull()
      .default("request"),
    estimated: integer("estimated", { mode: "boolean" }).notNull().default(false),
    created_at: integer("created_at").notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    index("usage_events_ts_idx").on(t.ts),
    index("usage_events_agent_ts_idx").on(t.agent, t.ts),
    index("usage_events_model_ts_idx").on(t.model, t.ts),
    index("usage_events_session_idx").on(t.session_id),
  ],
);

export const session_handoffs = sqliteTable("session_handoffs", {
  id: text("id").primaryKey(),
  project_id: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  request: text("request", { mode: "json" }).notNull().$type<SessionHandoffRequest>(),
  session_id: text("session_id").notNull(),
  execution_host: text("execution_host"),
  repo_root: text("repo_root").notNull(),
  token_hash: text("token_hash"),
  expires_at: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  status: text("status", {
    enum: ["pending", "uploading", "uploaded", "preparing", "ready", "resumed", "error"],
  }).notNull(),
  cwd: text("cwd"),
  live_session_id: text("live_session_id").references(() => gateway_sessions.id, {
    onDelete: "cascade",
  }),
  error: text("error"),
  ...timestamps,
});

/**
 * A session this installation sent to another ORC installation. Credentials for
 * the destination travel with the send request only and are never stored here.
 */
export const session_sends = sqliteTable(
  "session_sends",
  {
    id: text("id").primaryKey(),
    live_session_id: text("live_session_id")
      .notNull()
      .references(() => gateway_sessions.id, { onDelete: "cascade" }),
    host_label: text("host_label").notNull(),
    host_url: text("host_url").notNull(),
    project: text("project").notNull(),
    handoff_id: text("handoff_id"),
    remote_session_id: text("remote_session_id"),
    branch: text("branch"),
    commit: text("commit"),
    left_behind: text("left_behind", { mode: "json" }).$type<string[]>().notNull(),
    status: text("status", { enum: ["preparing", "ready", "error"] }).notNull(),
    error: text("error"),
    ...timestamps,
  },
  (t) => [index("session_sends_live_idx").on(t.live_session_id, t.created_at)],
);

/**
 * Durable inbox for messages sent to a live or exited agent session. Rows are
 * delivered at the next hook safe point, or by a bounded resume for idle sessions.
 */
export const session_messages = sqliteTable(
  "session_messages",
  {
    id: text("id").primaryKey(),
    project_id: text("project_id"),
    target_session_id: text("target_session_id").notNull(),
    target_native_id: text("target_native_id"),
    target_backend: text("target_backend").notNull(),
    sender_kind: text("sender_kind", {
      enum: ["session", "human", "channel", "system"],
    }).notNull(),
    sender_session_id: text("sender_session_id"),
    sender_native_id: text("sender_native_id"),
    sender_backend: text("sender_backend"),
    sender_label: text("sender_label").notNull(),
    sender_key: text("sender_key").notNull(),
    body: text("body").notNull(),
    delivery: text("delivery"),
    position: integer("position").notNull(),
    hop: integer("hop").notNull().default(0),
    state: text("state", {
      enum: ["queued", "delivering", "delivered", "cancelled", "interrupted", "failed"],
    }).notNull(),
    delivered_via: text("delivered_via", { enum: ["hook", "chat", "resume", "steer"] }),
    delivery_error: text("delivery_error"),
    request_id: text("request_id"),
    reply_to: text("reply_to"),
    created_at: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updated_at: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    delivered_at: integer("delivered_at", { mode: "timestamp_ms" }),
  },
  (t) => [
    index("session_messages_target_idx").on(t.target_session_id, t.state, t.position),
    index("session_messages_native_idx").on(t.target_native_id, t.target_backend, t.state),
  ],
);

/** One durable result (explicit reply or automatic fallback) per source request. */
export const session_result_reservations = sqliteTable(
  "session_result_reservations",
  {
    request_id: text("request_id").primaryKey(),
    message_id: text("message_id").notNull(),
    kind: text("kind", { enum: ["reply", "fallback", "held"] }).notNull(),
    superseded_message_id: text("superseded_message_id"),
    created_at: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("session_result_reservations_message_idx").on(t.message_id)],
);

/**
 * `definition` is a frozen snapshot of the graph as it was when the run
 * started: editing a flow file (or a user shadowing a builtin) must not change
 * the shape of a run already in flight.
 */
export const flow_runs = sqliteTable(
  "flow_runs",
  {
    id: text("id").primaryKey(),
    task_id: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    flow_name: text("flow_name").notNull(),
    flow_source: text("flow_source", {
      enum: ["builtin", "user", "project", "task"],
    }).notNull(),
    definition: text("definition", { mode: "json" }).$type<unknown>().notNull(),
    status: text("status", {
      enum: ["running", "completed", "halted", "cancelled"],
    })
      .default("running")
      .notNull(),
    // Engine state, persisted so a daemon restart resumes mid-graph.
    active: text("active", { mode: "json" }).$type<unknown>(),
    visits: text("visits", { mode: "json" }).$type<Record<string, number>>(),
    joins: text("joins", { mode: "json" }).$type<unknown>(),
    loops: text("loops", { mode: "json" }).$type<unknown>(),
    vars: text("vars", { mode: "json" }).$type<Record<string, unknown>>(),
    node_executions: integer("node_executions").default(0).notNull(),
    // Seconds spent awaiting a human, excluded from execution_timeout_secs.
    paused_secs: integer("paused_secs").default(0).notNull(),
    halt_reason: text("halt_reason"),
    started_at: integer("started_at", { mode: "timestamp" }).notNull(),
    ended_at: integer("ended_at", { mode: "timestamp" }),
    ...timestamps,
  },
  (t) => [
    index("flow_runs_task_idx").on(t.task_id, t.status),
    index("flow_runs_status_idx").on(t.status),
  ],
);

/**
 * A goal (#173): a durable objective whose flow loops worker → check until the
 * check passes or the budget/stall ladder halts it. Passed/halted status is
 * derived from the flow run at read time; `status` here records only the
 * lifecycle override a human applied (stop).
 */
export const goals = sqliteTable(
  "goals",
  {
    id: text("id").primaryKey(),
    task_id: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    flow_run_id: text("flow_run_id").references(() => flow_runs.id, {
      onDelete: "set null",
    }),
    objective: text("objective").notNull(),
    spec: text("spec", { mode: "json" }).$type<unknown>().notNull(),
    status: text("status", { enum: ["active", "stopped"] })
      .default("active")
      .notNull(),
    ...timestamps,
  },
  (t) => [index("goals_task_idx").on(t.task_id), index("goals_status_idx").on(t.status)],
);

/**
 * One visit to one node. This is the ledger: a durable, inspectable record of
 * what each node was asked to do and what verdict it came back with, readable
 * by a later node (or a human) without replaying anyone's context.
 */
export const flow_node_runs = sqliteTable(
  "flow_node_runs",
  {
    id: text("id").primaryKey(),
    flow_run_id: text("flow_run_id")
      .notNull()
      .references(() => flow_runs.id, { onDelete: "cascade" }),
    task_id: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    node_id: text("node_id").notNull(),
    node_kind: text("node_kind", {
      enum: ["agent", "command", "gate", "human", "terminal"],
    }).notNull(),
    // The graph visit this row belongs to (the engine's attempt number).
    attempt: integer("attempt").default(1).notNull(),
    // Which session for that visit. An infrastructure retry re-runs the same
    // visit, so it must not consume an attempt number the engine will later
    // hand out itself.
    retry: integer("retry").default(0).notNull(),
    status: text("status", {
      enum: ["pending", "running", "awaiting_human", "succeeded", "failed", "cancelled", "skipped"],
    })
      .default("pending")
      .notNull(),
    outcome: text("outcome"),
    summary: text("summary"),
    error: text("error"),
    skill_name: text("skill_name"),
    gateway_session_id: text("gateway_session_id").references(() => gateway_sessions.id, {
      onDelete: "set null",
    }),
    resume_session: integer("resume_session", { mode: "boolean" }).default(false).notNull(),
    command_owner_pid: integer("command_owner_pid"),
    loop_position: text("loop_position", { mode: "json" }).$type<LoopPosition>(),
    started_at: integer("started_at", { mode: "timestamp" }),
    ended_at: integer("ended_at", { mode: "timestamp" }),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    uniqueIndex("flow_node_runs_attempt_idx").on(t.flow_run_id, t.node_id, t.attempt, t.retry),
    index("flow_node_runs_run_idx").on(t.flow_run_id, t.created_at),
    index("flow_node_runs_status_idx").on(t.status),
  ],
);

export const webhooks = sqliteTable("webhooks", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  provider: text("provider", { enum: ["generic", "github"] }).notNull(),
  project_id: text("project_id").references(() => projects.id, { onDelete: "set null" }),
  job_id: text("job_id").references(() => jobs.id, { onDelete: "set null" }),
  token: text("token").notNull().unique(),
  secret: text("secret").notNull(),
  events: text("events", { mode: "json" }).$type<string[]>().notNull(),
  actions: text("actions", { mode: "json" }).$type<string[]>().notNull(),
  enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
  created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  updated_at: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
});

export const webhook_deliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    webhook_id: text("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    delivery_key: text("delivery_key").notNull(),
    event: text("event").notNull(),
    action: text("action"),
    repository: text("repository"),
    payload_hash: text("payload_hash").notNull(),
    status: text("status", { enum: ["ignored", "running", "success", "failed"] }).notNull(),
    job_run_id: text("job_run_id").references(() => job_runs.id, { onDelete: "set null" }),
    error: text("error"),
    created_at: integer("created_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
    updated_at: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    uniqueIndex("webhook_deliveries_key_idx").on(t.webhook_id, t.delivery_key),
    index("webhook_deliveries_webhook_idx").on(t.webhook_id, t.created_at),
  ],
);

export const project_secrets = sqliteTable(
  "project_secrets",
  {
    id: text("id").primaryKey(),
    project_id: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    encrypted_value: text("encrypted_value").notNull(),
    description: text("description"),
    check_config: text("check_config"),
    created_at: integer("created_at").notNull(),
    updated_at: integer("updated_at").notNull(),
    last_used_at: integer("last_used_at"),
  },
  (t) => [
    uniqueIndex("project_secrets_project_name_idx").on(t.project_id, t.name),
    index("project_secrets_project_idx").on(t.project_id),
  ],
);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type ProjectSecret = typeof project_secrets.$inferSelect;
export type NewProjectSecret = typeof project_secrets.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type Comment = typeof comments.$inferSelect;
export type TaskLink = typeof task_links.$inferSelect;
export type NewTaskLink = typeof task_links.$inferInsert;
export type Job = typeof jobs.$inferSelect;
export type NewJob = typeof jobs.$inferInsert;
export type JobRun = typeof job_runs.$inferSelect;
export type JobRunLog = typeof job_run_logs.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type BridgeChat = typeof bridge_chats.$inferSelect;
export type BridgeMessage = typeof bridge_messages.$inferSelect;
export type BridgePermission = typeof bridge_permissions.$inferSelect;
export type GatewaySession = typeof gateway_sessions.$inferSelect;
export type GatewaySessionNew = typeof gateway_sessions.$inferInsert;
export type Webhook = typeof webhooks.$inferSelect;
export type WebhookDelivery = typeof webhook_deliveries.$inferSelect;
export type FlowRun = typeof flow_runs.$inferSelect;
export type NewFlowRun = typeof flow_runs.$inferInsert;
export type FlowNodeRun = typeof flow_node_runs.$inferSelect;
export type NewFlowNodeRun = typeof flow_node_runs.$inferInsert;

export const webhook_subscriptions = sqliteTable(
  "webhook_subscriptions",
  {
    webhook_id: text("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    job_id: text("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    events: text("events", { mode: "json" }).$type<string[]>().notNull().default([]),
    actions: text("actions", { mode: "json" }).$type<string[]>().notNull().default([]),
  },
  (table) => [uniqueIndex("webhook_subscriptions_pair_idx").on(table.webhook_id, table.job_id)],
);
export const webhook_delivery_runs = sqliteTable("webhook_delivery_runs", {
  delivery_id: text("delivery_id")
    .notNull()
    .references(() => webhook_deliveries.id, { onDelete: "cascade" }),
  job_id: text("job_id")
    .notNull()
    .references(() => jobs.id, { onDelete: "cascade" }),
  job_run_id: text("job_run_id")
    .notNull()
    .references(() => job_runs.id, { onDelete: "cascade" }),
});
