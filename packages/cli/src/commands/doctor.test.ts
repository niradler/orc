import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseChatThread } from "@orcai/core/chat";
import { ChatStore } from "@orcai/db/chat";
import { createDb, getSqlite } from "@orcai/db/client";

const home = mkdtempSync(join(tmpdir(), "orc-doctor-"));
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

async function restore(...args: string[]) {
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "../index.ts"),
      ...args,
      "doctor",
      "restore-chat-format",
    ],
    {
      env: { ...process.env, ORC_HOME: home, ORC_DB_PATH: join(home, "orc.db") },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
      windowsHide: true,
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

test("restore-chat-format refuses while ORC runs, then puts activity back into the chats", async () => {
  const db = getSqlite(createDb(join(home, "orc.db")));
  const id = crypto.randomUUID();
  const activity = [{ type: "tool" as const, id: "t1", name: "Read", input: "{}", result: "ok" }];
  new ChatStore(db).save(
    parseChatThread({
      id,
      title: "Chat",
      updatedAt: 1,
      config: { agent: "claude" },
      cwd: "/work",
      host: null,
      runtimeId: null,
      backend: "claude",
      sourceId: null,
      messages: [{ id: "a", role: "assistant", content: "Done", timestamp: 1, activity }],
    }),
  );
  const busy = await restore();
  expect(busy.code).toBe(1);
  expect(busy.stderr).toContain("Stop ORC");
  db.close();

  const done = await restore("--json");
  expect(done.stderr).toBe("");
  expect(JSON.parse(done.stdout)).toMatchObject({ restored: 1, items: 1, failed: [] });
  expect((await restore()).stdout).toContain("No chats need changing.");

  const after = getSqlite(createDb(join(home, "orc.db")));
  const row = after
    .query<{ data: string }, [string]>("SELECT data FROM chat_threads WHERE id = ?")
    .get(id);
  expect(JSON.parse(row?.data ?? "").messages[0].activity).toEqual(activity);
  after.close();
}, 60_000);
