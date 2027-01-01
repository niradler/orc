import { afterAll, beforeAll, expect, test } from "bun:test";
import { resetConfig } from "@orcai/core/config";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { executeTool } from "../tools.js";

const saved = {
  base: process.env.ORC_API_BASE,
  db: process.env.ORC_DB_PATH,
  active: process.env.ORC_ACTIVE_PROJECT,
};
let server: ReturnType<typeof Bun.serve>;
let store: HumanRequestStore;
beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  process.env.ORC_ACTIVE_PROJECT = "";
  resetConfig();
  createTestDb();
  getSqlite().query("INSERT INTO projects(id,name) VALUES (?,?)").run("project-a", "human-a");
  store = new HumanRequestStore(getSqlite());
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const parts = new URL(request.url).pathname.split("/");
      if (request.method === "POST" && parts.at(-1) === "human-requests")
        return Response.json(store.create(await request.json()));
      if (parts.at(-1) === "acknowledge") {
        const body = (await request.json()) as { version: number };
        return Response.json(store.acknowledge(parts.at(-2) ?? "", body.version));
      }
      if (parts.at(-1) === "view") return Response.json(store.get(parts.at(-2) ?? ""));
      if (parts.at(-1) === "snooze" && request.method === "POST") {
        const body = (await request.json()) as {
          version: number;
          until?: number;
          after_seconds?: number;
        };
        const until = body.until ?? Date.now() + (body.after_seconds ?? 0) * 1000;
        return Response.json(store.snooze(parts.at(-2) ?? "", body.version, until));
      }
      if (parts.at(-1) === "snooze" && request.method === "DELETE") {
        const version = new URL(request.url).searchParams.get("version");
        return Response.json(
          store.unsnooze(parts.at(-2) ?? "", version ? Number(version) : undefined),
        );
      }
      return Response.json(store.get(parts.at(-1) ?? ""));
    },
  });
  process.env.ORC_API_BASE = String(server.url).replace(/\/$/, "");
});
afterAll(() => {
  server?.stop(true);
  for (const [key, value] of [
    ["ORC_API_BASE", saved.base],
    ["ORC_DB_PATH", saved.db],
    ["ORC_ACTIVE_PROJECT", saved.active],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
});

test("should continue explicit MCP requests with project and origin binding and acknowledge only after consumption", async () => {
  const options = {
    projectScopes: [{ id: "project-a", name: "human-a" }],
    agentSessionId: "origin",
  };
  const input = {
    kind: "question",
    prompt: "Pick",
    origin: { backend: "external", session_id: "origin", request_id: "mcp" },
  };
  const request = JSON.parse(await executeTool("human_request", input, options));
  expect(request.input.project_id).toBe("project-a");
  expect(
    JSON.parse(await executeTool("human_request_get", { id: request.id }, options)).status,
  ).toBe("pending");
  await expect(
    executeTool("human_request_get", { id: request.id }, { agentSessionId: "wrong" }),
  ).rejects.toThrow("another agent");
  expect(
    JSON.parse(
      await executeTool(
        "human_request_get",
        { id: request.id },
        { projectScopes: [{ id: "wrong", name: "other" }] },
      ),
    ).id,
  ).toBe(request.id);
  const waiting = executeTool("human_request_get", { id: request.id, wait_seconds: 2 }, options);
  store.respond(request.id, 1, { kind: "question", answer: "Blue" });
  expect(JSON.parse(await waiting).response).toEqual({ kind: "question", answer: "Blue" });
  expect(
    JSON.parse(
      await executeTool(
        "human_request_update",
        { action: "acknowledge", id: request.id, version: 2 },
        options,
      ),
    ).status,
  ).toBe("delivered");
  await expect(
    executeTool(
      "human_request",
      { ...input, origin: { ...input.origin, session_id: "wrong" } },
      options,
    ),
  ).rejects.toThrow("calling agent");
});

test("should deliver command results only to the requesting MCP workflow", async () => {
  const options = {
    agentSessionId: "command-session",
    projectScopes: [{ id: "project-a", name: "human-a" }],
  };
  const input = {
    title: "Connect to the service",
    prompt: "Run a user supplied command",
    origin: { backend: "external", session_id: "command-session", request_id: "mcp-command" },
    command: {
      host: null,
      cwd: "/tmp",
      script: 'printf "%s" "$ORC_INPUT_TOKEN"',
      arguments: [{ name: "TOKEN", label: "Token", description: "Used only by the login command" }],
    },
  };
  const request = JSON.parse(await executeTool("command_request", input, options));
  expect(
    JSON.parse(await executeTool("human_request", { ...input, kind: "command" }, options)).id,
  ).toBe(request.id);
  expect(request.input.title).toBe(input.title);
  expect(request.input.command.arguments[0].description).toContain("login command");
  expect(request.input.kind).toBe("command");
  expect(request.input.project_id).toBe("project-a");
  await expect(
    executeTool("human_request_get", { id: request.id }, { agentSessionId: "other-session" }),
  ).rejects.toThrow("another agent");
  const claimed = store.claimCommand(request.id, request.version);
  const waiting = executeTool("human_request_get", { id: request.id, wait_seconds: 2 }, options);
  store.completeCommand(request.id, claimed.version, {
    kind: "command",
    exit_code: 0,
    stdout: "[REDACTED]",
    stderr: "",
    truncated: false,
  });
  const delivered = JSON.parse(await waiting);
  expect(delivered.response.stdout).toBe("[REDACTED]");
  expect(
    JSON.parse(
      await executeTool(
        "human_request_update",
        { action: "acknowledge", id: request.id, version: delivered.version },
        options,
      ),
    ).status,
  ).toBe("delivered");
});

test("should let a chat session that is bound by its chat id ask and read with its native session id", async () => {
  const chatId = "5b8f4a52-1c1d-4a63-9f0e-0d8f1a0c2b11";
  getSqlite()
    .query("INSERT INTO chat_threads (id, title, updated_at, data) VALUES (?,?,?,?)")
    .run(
      chatId,
      "bound chat",
      Date.now(),
      JSON.stringify({
        id: chatId,
        backend: "claude",
        runtimeId: "native-chat-1",
        projectId: "project-a",
      }),
    );
  const options = { projectScopes: [{ id: "project-a", name: "human-a" }], agentSessionId: chatId };
  const request = JSON.parse(
    await executeTool(
      "human_request",
      {
        kind: "question",
        prompt: "Which branch?",
        origin: { backend: "claude", session_id: "native-chat-1", request_id: "chat-native" },
      },
      options,
    ),
  );
  expect(request.input.origin.session_id).toBe("native-chat-1");
  expect(JSON.parse(await executeTool("human_request_get", { id: request.id }, options)).id).toBe(
    request.id,
  );
  await expect(
    executeTool("human_request_get", { id: request.id }, { agentSessionId: "unrelated-chat" }),
  ).rejects.toThrow("another agent session");
});

test("should snooze and unsnooze pending human requests via MCP with session and project isolation", async () => {
  const options = {
    projectScopes: [{ id: "project-a", name: "human-a" }],
    agentSessionId: "snooze-session",
  };
  const request = JSON.parse(
    await executeTool(
      "human_request",
      {
        kind: "question",
        prompt: "Snooze via MCP?",
        origin: { backend: "external", session_id: "snooze-session", request_id: "mcp-snooze" },
      },
      options,
    ),
  );
  const snoozed = JSON.parse(
    await executeTool(
      "human_request_update",
      { action: "snooze", id: request.id, version: request.version, after_seconds: 3600 },
      options,
    ),
  );
  expect(snoozed.status).toBe("pending");
  expect(snoozed.snooze_until).toBeGreaterThan(Date.now());
  await expect(
    executeTool(
      "human_request_update",
      { action: "snooze", id: request.id, version: request.version, after_seconds: 600 },
      { agentSessionId: "wrong-session" },
    ),
  ).rejects.toThrow("another agent");
  const woken = JSON.parse(
    await executeTool(
      "human_request_update",
      { action: "unsnooze", id: request.id, version: snoozed.version },
      options,
    ),
  );
  expect(woken.snooze_until).toBeNull();
});
