import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { createLogger } from "@orcai/core/logger";

const logger = createLogger("db:chat");

function hasTable(sqlite: Database, name: string): boolean {
  return !!sqlite.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

export function chatActivityBackupPath(dbPath: string): string {
  const name = basename(dbPath, extname(dbPath));
  return join(dirname(dbPath), "backups", `${name}-before-chat-activity.db`);
}

/** Copies an existing database once, before chats start moving their activity to its own table. */
export function backupBeforeChatActivity(sqlite: Database, path: string): void {
  if (path === ":memory:" || path === "") return;
  if (!hasTable(sqlite, "chat_threads") || hasTable(sqlite, "chat_activity")) return;
  if (!sqlite.query("SELECT 1 FROM chat_threads LIMIT 1").get()) return;
  const target = chatActivityBackupPath(path);
  const partial = `${target}.${process.pid}-${crypto.randomUUID()}.partial`;
  logger.info(`Backing up the database to ${target} before changing how chats are stored`);
  try {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    sqlite.query("VACUUM INTO ?").run(partial);
    chmodSync(partial, 0o600);
    // Another process may have started the change meanwhile; its own backup is the right one.
    if (!isBeforeChange(partial)) return;
    renameSync(partial, target);
  } catch (error) {
    throw new Error(
      `ORC could not back up its database to ${target}, so it did not start and changed nothing. Free some disk space or fix access to that folder, then start ORC again. Cause: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    rmSync(partial, { force: true });
  }
}

function isBeforeChange(path: string): boolean {
  const copy = new Database(path, { readonly: true });
  try {
    return !hasTable(copy, "chat_activity");
  } finally {
    copy.close();
  }
}
