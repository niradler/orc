import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostRuntime, LOCAL_HOST } from "@orcai/core/exec-host";
import type { SessionHandoffRequest } from "@orcai/core/session-handoff";
import {
  exportOpenCodeSession,
  installOpenCodeSession,
  validateOpenCodeBundle,
} from "../handoffs/opencode-store.js";
import { opencodeTranscriptBytes } from "../sessions/opencode.js";
import { readTranscriptBytes } from "../sessions/transcript.js";

const dir = mkdtempSync(join(tmpdir(), "orc-opencode-handoff-"));
const runtime = hostRuntime(LOCAL_HOST);
const request = {
  project: "handoff-fixture",
  agent: "opencode",
  session_id: "ses_source",
  source_cwd: "/work/source",
  repository: "origin",
  remote: "origin",
  branch: "main",
  commit: "0123456789abcdef0123456789abcdef01234567",
} as SessionHandoffRequest;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function schema(db: Database) {
  db.run(
    `CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT, vcs TEXT, time_created INTEGER, time_updated INTEGER, sandboxes TEXT)`,
  );
  db.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, parent_id TEXT,
    directory TEXT NOT NULL, path TEXT, title TEXT, share_url TEXT, time_created INTEGER, time_updated INTEGER,
    time_archived INTEGER, time_compacting INTEGER, fork_session_id TEXT)`);
  db.run(
    "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)",
  );
  db.run(
    "CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal))",
  );
}

test("should carry OpenCode session_part rows through export and install", async () => {
  const sourcePath = join(dir, "source.db");
  const source = new Database(sourcePath);
  schema(source);
  source.run(
    "INSERT INTO session_v2 VALUES ('ses_source', 'proj_src', NULL, NULL, '/work/source', 'work/source', 'Long task', NULL, 1000, 2000, NULL, NULL, NULL)",
  );
  source.run(
    "INSERT INTO session_message VALUES ('msg_1', 'ses_source', 'user', 1, 1000, 1000, ?)",
    [JSON.stringify({ text: "explain the change" })],
  );
  source.run(
    "INSERT INTO session_message VALUES ('msg_2', 'ses_source', 'assistant', 2, 1500, 1500, ?)",
    [JSON.stringify({ content: [] })],
  );
  source.run(
    "INSERT INTO session_part VALUES ('msg_2', 'ses_source', 0, 'text', NULL, 1500, 1500, ?)",
    [JSON.stringify({ type: "text", text: "The change is safe." })],
  );
  source.run(
    "INSERT INTO session_part VALUES ('msg_2', 'ses_source', 1, 'tool', 'call_1', 1600, 1600, ?)",
    [
      JSON.stringify({
        type: "tool",
        id: "call_1",
        name: "read",
        state: { status: "completed", input: { file: "a.ts" }, output: "ok" },
      }),
    ],
  );
  source.close();

  const bundle = await exportOpenCodeSession(runtime, sourcePath, "ses_source");
  expect(() => validateOpenCodeBundle(bundle, request)).not.toThrow();
  const lines = (bundle.files[0]?.content ?? "")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines.filter((line) => line.type === "session_part")).toHaveLength(2);

  const destPath = join(dir, "dest.db");
  const dest = new Database(destPath);
  schema(dest);
  dest.close();
  await installOpenCodeSession(LOCAL_HOST, destPath, bundle, request, "ses_dest", "/work/dest");

  const installed = new Database(destPath, { readonly: true });
  const session = installed
    .query<{ directory: string; path: string; project_id: string }, []>(
      "SELECT directory, path, project_id FROM session_v2 WHERE id = 'ses_dest'",
    )
    .get();
  expect(session).toEqual({
    directory: "/work/dest",
    path: "work/dest",
    project_id: "proj_src",
  });
  const messages = installed
    .query<{ id: string; type: string }, []>(
      "SELECT id, type FROM session_message WHERE session_id = 'ses_dest' ORDER BY seq",
    )
    .all();
  expect(messages.map((message) => message.type)).toEqual(["user", "assistant"]);
  expect(messages.every((message) => message.id !== "msg_1" && message.id !== "msg_2")).toBe(true);
  const parts = installed
    .query<{ message_id: string; ordinal: number; type: string; data: string }, []>(
      "SELECT message_id, ordinal, type, data FROM session_part WHERE session_id = 'ses_dest' ORDER BY ordinal",
    )
    .all();
  expect(parts.map((part) => [part.ordinal, part.type])).toEqual([
    [0, "text"],
    [1, "tool"],
  ]);
  expect(parts.every((part) => part.message_id === messages[1]?.id)).toBe(true);
  installed.close();

  const bytes = await opencodeTranscriptBytes(runtime, destPath, "ses_dest");
  const page = await readTranscriptBytes(bytes, "opencode", "opencode-handoff-test", {});
  expect(page.turns.map((turn) => [turn.role, turn.blocks])).toEqual([
    ["user", [{ type: "text", text: "explain the change" }]],
    [
      "assistant",
      [
        { type: "text", text: "The change is safe." },
        { type: "tool_use", id: "call_1", name: "read", input: '{"file":"a.ts"}', result: "ok" },
      ],
    ],
  ]);
});
