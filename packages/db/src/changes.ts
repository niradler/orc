import type { Database } from "bun:sqlite";
import { watch } from "node:fs";
import { basename, dirname } from "node:path";
import { type ChangeResource, changes } from "@orcai/core/changes";
import { createLogger } from "@orcai/core/logger";

const logger = createLogger("db:changes");
const TABLE_RESOURCES: Record<string, ChangeResource> = {
  notifications: "notifications",
  tasks: "tasks",
  comments: "tasks",
  task_links: "tasks",
  task_attachments: "tasks",
  factory_flows: "flows",
  factory_runs: "flows",
  factory_steps: "flows",
  flow_runs: "tasks",
  flow_node_runs: "tasks",
  goals: "tasks",
  projects: "projects",
  memories: "memories",
  memory_changes: "memories",
  memory_usage: "memory-usage",
  jobs: "jobs",
  webhooks: "webhooks",
  webhook_subscriptions: "webhooks",
  webhook_deliveries: "webhooks",
  webhook_delivery_runs: "webhooks",
  job_runs: "jobs",
  job_run_logs: "jobs",
  sessions: "sessions",
  gateway_sessions: "sessions",
  session_handoffs: "sessions",
  bridge_chats: "sessions",
  chat_threads: "sessions",
  bridge_messages: "session-messages",
  bridge_permissions: "sessions",
  audit_log: "audit",
  skill_changes: "skills",
  skill_usage: "skill-usage",
  skill_instructions: "skills",
  knowledge_collections: "knowledge",
  // Usage tables are left out: reads write them, and a refresh is a read.
  knowledge_bases: "knowledge",
  kb_sources: "knowledge",
  kb_documents: "knowledge",
  kb_document_revisions: "knowledge",
  kb_links: "knowledge",
  kb_jobs: "knowledge",
  kb_comments: "knowledge",
  kb_digests: "knowledge",
  rule_heads: "rules",
  rule_revisions: "rules",
  rule_decisions: "rules",
  rule_actions: "rules",
  human_requests: "human-requests",
  session_messages: "session-messages",
  scratchpads: "scratchpads",
  workspace_environments: "workspaces",
  project_secrets: "project-secrets",
  orc_moves: "moves",
};
const observers = new WeakMap<Database, () => void>();

export function installChangeTracking(sqlite: Database, path: string): void {
  sqlite.exec(
    "CREATE TABLE IF NOT EXISTS orc_change_versions (resource TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0)",
  );
  const tables = new Set(
    sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const revisions = new Map<string, number>();
  const readChanges = (): void => {
    timer = undefined;
    if (stopped) return;
    if (sqlite.inTransaction) return;
    const dirty: ChangeResource[] = [];
    for (const row of sqlite
      .query<{ resource: ChangeResource; revision: number }, []>(
        "SELECT resource, revision FROM orc_change_versions",
      )
      .all()) {
      if (revisions.has(row.resource) && revisions.get(row.resource) !== row.revision)
        dirty.push(row.resource);
      revisions.set(row.resource, row.revision);
    }
    changes.publish(...dirty);
  };
  const schedule = (): void => {
    if (!stopped && !timer) {
      timer = setTimeout(readChanges, 25);
      timer.unref();
    }
  };
  for (const [table, resource] of Object.entries(TABLE_RESOURCES)) {
    if (!tables.has(table)) continue;
    const all = sqlite
      .query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
      .all()
      .map((column) => column.name)
      .filter((name) => table !== "chat_threads" || name === "title")
      .filter((name) => table !== "orc_moves" || name !== "updated")
      .filter(
        (name) =>
          ![
            "updated_at",
            "accessed_at",
            "access_count",
            "last_accessed_at",
            "owner_heartbeat_at",
          ].includes(name),
      );
    const activity =
      table === "gateway_sessions"
        ? all.filter((name) =>
            [
              "last_activity_at",
              "tokens_used",
              "tokens_version",
              "usage_version",
              "usage_synced_at",
            ].includes(name),
          )
        : [];
    const changed = (columns: string[]) =>
      columns.map((name) => `OLD."${name}" IS NOT NEW."${name}"`).join(" OR ");
    const triggers: [string, string, string, ChangeResource][] = [
      ["INSERT", "INSERT", "", resource],
      [
        "UPDATE",
        "UPDATE",
        `WHEN ${changed(all.filter((name) => !activity.includes(name)))}`,
        resource,
      ],
      ["DELETE", "DELETE", "", resource],
    ];
    if (activity.length)
      triggers.push(["ACTIVITY", "UPDATE", `WHEN ${changed(activity)}`, "session-activity"]);
    if (activity.includes("tokens_used"))
      triggers.push([
        "TOKENS",
        "UPDATE",
        `WHEN (OLD."tokens_used" = 0) IS NOT (NEW."tokens_used" = 0)`,
        resource,
      ]);
    for (const [, , , target] of triggers)
      sqlite.query("INSERT OR IGNORE INTO orc_change_versions(resource) VALUES (?)").run(target);
    for (const [suffix, operation, guard, target] of triggers) {
      const name = `orc_change_${table}_${suffix}`;
      const trigger = `CREATE TRIGGER ${name} AFTER ${operation} ON "${table}" ${guard} BEGIN UPDATE orc_change_versions SET revision=revision+1 WHERE resource='${target}'; END`;
      const existing = sqlite
        .query<{ sql: string }, [string]>(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
        )
        .get(name);
      if (existing?.sql === trigger) continue;
      sqlite.transaction(() => {
        sqlite.exec(`DROP TRIGGER IF EXISTS ${name}`);
        sqlite.exec(trigger);
      })();
    }
  }
  readChanges();
  const wrapped = new WeakSet<object>();
  for (const method of ["prepare", "query"] as const) {
    const original = sqlite[method].bind(sqlite);
    sqlite[method] = ((...args: Parameters<typeof original>) => {
      const statement: ReturnType<typeof sqlite.prepare> = Reflect.apply(original, sqlite, args);
      if (!/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(args[0]) || wrapped.has(statement))
        return statement;
      wrapped.add(statement);
      for (const execute of ["run", "get", "all", "values"] as const) {
        const run = statement[execute].bind(statement);
        Object.defineProperty(statement, execute, {
          configurable: true,
          value: (...bindings: unknown[]) => {
            try {
              return Reflect.apply(run, statement, bindings);
            } finally {
              schedule();
            }
          },
        });
      }
      return statement;
    }) as (typeof sqlite)[typeof method];
  }
  for (const method of ["exec", "run"] as const) {
    const original = sqlite[method].bind(sqlite);
    sqlite[method] = ((...args: Parameters<typeof original>) => {
      try {
        return Reflect.apply(original, sqlite, args);
      } finally {
        if (/\b(?:INSERT|UPDATE|DELETE|REPLACE|COMMIT|ROLLBACK)\b/i.test(args[0])) schedule();
      }
    }) as (typeof sqlite)[typeof method];
  }
  const close = sqlite.close.bind(sqlite);
  sqlite.close = (...args: Parameters<typeof close>) => {
    stopChangeTracking(sqlite);
    return close(...args);
  };
  let watcher: ReturnType<typeof watch> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  if (path !== ":memory:") {
    const name = basename(path);
    const attach = (): void => {
      if (stopped) return;
      watcher?.close();
      const recover = (error: Error): void => {
        logger.error("Database change watcher failed", error);
        watcher?.close();
        clearTimeout(retry);
        if (!stopped) {
          retry = setTimeout(attach, 1000);
          retry.unref();
        }
      };
      try {
        watcher = watch(dirname(path), { persistent: false }, (_event, file) => {
          if (!file || [name, `${name}-wal`, `${name}-journal`].includes(String(file))) schedule();
        });
        watcher.on("error", recover);
        if (retry) {
          retry = undefined;
          schedule();
        }
      } catch (error) {
        recover(error instanceof Error ? error : new Error("Cannot watch database"));
      }
    };
    attach();
  }
  const poll =
    path !== ":memory:" && process.platform === "darwin" ? setInterval(schedule, 500) : undefined;
  poll?.unref();
  observers.set(sqlite, () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(retry);
    clearInterval(poll);
    watcher?.close();
  });
}

export function stopChangeTracking(sqlite: Database): void {
  observers.get(sqlite)?.();
  observers.delete(sqlite);
}
