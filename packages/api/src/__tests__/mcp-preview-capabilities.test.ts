import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { changes } from "@orcai/core/changes";
import { ChatThreadSchema } from "@orcai/core/chat";
import { resetConfig } from "@orcai/core/config";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { setSpecHome } from "api-spec-cli";
import { previewBroker } from "../desktop-preview/broker.js";
import { chatControl, registerChatControl } from "../sessions/turns.js";
import { setupTestApp, teardownTestApp } from "./helpers.js";

const session = crypto.randomUUID(),
  other = crypto.randomUUID();
const originalBase = process.env.ORC_API_BASE;
let server: ReturnType<typeof Bun.serve>;
// Meta search fans out across Spec connections; keep it off the machine's real registry.
const specHome = mkdtempSync(join(tmpdir(), "orc-preview-spec-home-"));
const connections: Client[] = [];
const desktops: { id: string; lease: string }[] = [];
beforeAll(() => {
  setSpecHome(specHome);
  const app = setupTestApp();
  for (const id of [session, other])
    new ChatStore(getSqlite()).save(
      ChatThreadSchema.parse({
        id,
        title: "Capability demo",
        config: {},
        cwd: process.cwd(),
        host: null,
        runtimeId: null,
        sourceId: null,
        backend: "codex",
        messages: [],
        updatedAt: Date.now(),
      }),
    );
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  process.env.ORC_API_BASE = `http://127.0.0.1:${server.port}`;
  resetConfig();
});
afterAll(async () => {
  for (const connection of connections) await connection.close();
  for (const desktop of desktops) {
    try {
      previewBroker.close(desktop.id, desktop.lease);
    } catch {
      /* Already disconnected by the test. */
    }
  }
  await server.stop(true);
  if (originalBase === undefined) delete process.env.ORC_API_BASE;
  else process.env.ORC_API_BASE = originalBase;
  teardownTestApp();
  setSpecHome(undefined);
  rmSync(specHome, { recursive: true, force: true });
});
async function connect(
  mode: "full" | "meta",
  bound = true,
  clientId?: string,
  headerSession?: string,
): Promise<Client> {
  const client = new Client({ name: "capability-demo", version: "1" });
  const url = new URL(`${process.env.ORC_API_BASE}/mcp`);
  url.searchParams.set("mode", mode);
  if (bound) url.searchParams.set("preview_session", session);
  else url.searchParams.set("session", session);
  if (clientId) url.searchParams.set("preview_client", clientId);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          Authorization: "Bearer test-secret",
          ...(headerSession ? { "X-ORC-Session": headerSession } : {}),
        },
      },
    }),
  );
  connections.push(client);
  return client;
}
const text = (value: unknown): string => JSON.stringify(value);
async function previewNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools
    .map((tool) => tool.name)
    .filter((name) => name.startsWith("preview_"));
}

async function expectDelivery(client: Client, id: string, lease: string, target?: string) {
  const queued = new Promise<void>((resolve) => {
    const unsubscribe = changes.subscribe(({ resources }) => {
      if (!resources.includes("desktop-preview")) return;
      unsubscribe();
      resolve();
    });
  });
  const targeted = client.callTool({
    name: "preview_open",
    arguments: { client_id: target, url: "https://example.test" },
  });
  await queued;
  const pending = previewBroker.pending(id, lease);
  expect(pending).toHaveLength(1);
  previewBroker.acknowledge(id, lease, pending[0]?.id as string, "opened", null);
  expect((await targeted).isError).not.toBe(true);
}

test("should reflect only the caller's session/client capabilities through real full and meta MCP, including reconnect and stale names", async () => {
  const full = await connect("full"),
    meta = await connect("meta"),
    unbound = await connect("full", false);
  expect(await previewNames(full)).toEqual([]);
  expect(
    text(await meta.callTool({ name: "tool_search", arguments: { query: "preview" } })),
  ).not.toContain("preview_open:");
  expect(
    (await meta.callTool({ name: "tool_describe", arguments: { name: "preview_open" } })).isError,
  ).toBe(true);
  const unrelated = crypto.randomUUID();
  const otherLease = previewBroker.register(unrelated, other, undefined, true);
  desktops.push({ id: unrelated, lease: otherLease.lease });
  expect(await previewNames(full)).toEqual([]);
  const id = crypto.randomUUID();
  const { lease } = previewBroker.register(id, session, undefined, true);
  desktops.push({ id, lease });
  expect(await previewNames(full)).toContain("preview_open");
  expect(await previewNames(full)).not.toContain("preview_browser_act");
  previewBroker.register(id, session, lease, true, true);
  expect(await previewNames(full)).toContain("preview_browser_act");
  expect(await previewNames(unbound)).toEqual([]);
  expect((await unbound.listTools()).tools.map((tool) => tool.name)).toContain("session_attach");
  const hook = await fetch(`${process.env.ORC_API_BASE}/api/mcp/tool`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret" },
    body: JSON.stringify({ name: "preview_status", args: { session_id: session } }),
  });
  expect(hook.status).toBe(400);
  expect(await hook.text()).toContain("Unknown MCP tool");
  const webMeta = await connect("meta", false);
  const desktopTarget = { session_id: session, client_id: id };
  expect(
    text(
      await webMeta.callTool({
        name: "tool_search",
        arguments: { query: "preview", ...desktopTarget },
      }),
    ),
  ).not.toContain("preview_read:");
  expect(
    (
      await webMeta.callTool({
        name: "tool_describe",
        arguments: { name: "preview_read", ...desktopTarget },
      })
    ).isError,
  ).toBe(true);
  expect(
    (
      await webMeta.callTool({
        name: "tool_invoke",
        arguments: { name: "preview_status", arguments: { session_id: session } },
      })
    ).isError,
  ).toBe(true);
  expect(
    (await unbound.callTool({ name: "preview_status", arguments: { session_id: session } }))
      .isError,
  ).toBe(true);
  expect(
    text(await meta.callTool({ name: "tool_search", arguments: { query: "preview_open" } })),
  ).toContain("preview_open:");
  expect(
    (await meta.callTool({ name: "tool_describe", arguments: { name: "preview_browser_act" } }))
      .isError,
  ).not.toBe(true);
  const script = text(
    await meta.callTool({
      name: "tool_execute",
      arguments: { code: 'return tools.call("preview_read", { format: "screenshot" });' },
    }),
  );
  expect(script).toContain("with these arguments is not callable from tool_execute");
  previewBroker.register(id, session, lease, false);
  expect(await previewNames(full)).toContain("preview_open");
  expect(await previewNames(full)).not.toContain("preview_browser_act");
  expect(
    (
      await full.callTool({
        name: "preview_browser_act",
        arguments: { session_id: session, command: { action: "snapshot" } },
      })
    ).isError,
  ).toBe(true);
  expect(
    (
      await meta.callTool({
        name: "tool_invoke",
        arguments: { name: "preview_read", arguments: { session_id: session } },
      })
    ).isError,
  ).toBe(true);
  previewBroker.register(id, session, lease, true, true);
  const second = crypto.randomUUID(),
    secondLease = previewBroker.register(second, session, undefined, true);
  desktops.push({ id: second, lease: secondLease.lease });
  const control = chatControl();
  registerChatControl({
    ...control,
    desktopClient: (thread) => (thread === session ? id : undefined),
  });
  try {
    const external = await connect("full", true, second);
    const differentCaller = await connect("full", true, second, other);
    expect(await previewNames(unbound)).toContain("preview_browser_act");
    expect(await previewNames(external)).toContain("preview_open");
    expect(await previewNames(external)).not.toContain("preview_browser_act");
    expect(await previewNames(differentCaller)).toEqual([]);
    await expectDelivery(external, second, secondLease.lease);
    expect(previewBroker.pending(id, lease)).toEqual([]);
  } finally {
    registerChatControl(control);
  }
  expect(await previewNames(full)).toEqual(["preview_status"]);
  expect(
    (
      await meta.callTool({
        name: "tool_describe",
        arguments: { name: "preview_open", client_id: id },
      })
    ).isError,
  ).not.toBe(true);
  await expectDelivery(full, id, lease, id);
  const pinned = await connect("full", true, id);
  expect(await previewNames(pinned)).toContain("preview_open");
  expect(
    (await pinned.callTool({ name: "preview_read", arguments: { session_id: other } })).isError,
  ).toBe(true);
  expect(
    (
      await pinned.callTool({
        name: "preview_read",
        arguments: { session_id: session, client_id: second },
      })
    ).isError,
  ).toBe(true);
  previewBroker.close(id, lease);
  expect(await previewNames(pinned)).toEqual([]);
  expect(
    (
      await pinned.callTool({
        name: "preview_open",
        arguments: { session_id: session, url: "https://example.com" },
      })
    ).isError,
  ).toBe(true);
  expect(await previewNames(full)).toContain("preview_open");
  const replacement = previewBroker.register(id, session, undefined, true);
  desktops.push({ id, lease: replacement.lease });
  // A stale lease must fail; reconnecting uses the newly returned lease.
  expect(replacement.lease).not.toBe(lease);
  expect(() => previewBroker.pending(id, lease)).toThrow();
  expect(await previewNames(pinned)).toContain("preview_open");
});
