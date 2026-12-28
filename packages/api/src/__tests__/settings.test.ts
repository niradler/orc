import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalConfigPath, loadConfig, resetConfig, updateGlobalConfig } from "@orcai/core/config";
import { OrcError } from "@orcai/core/errors";
import { ProviderSettingsSchema } from "@orcai/core/providers";
import { closeDb, createTestDb, getSqlite } from "@orcai/db/client";
import { Hono } from "hono";
import { bearerAuth } from "../middleware/auth";
import { portProxy } from "../port-proxy/manager";
import { mcpRouter } from "../routes/mcp";
import { settingsRouter } from "../routes/settings";

const originalHome = process.env.HOME;
const originalProfile = process.env.USERPROFILE;
const originalOrcHome = process.env.ORC_HOME;
const originalApiSecret = process.env.ORC_API_SECRET;
const privateHome = mkdtempSync(join(tmpdir(), "orc-settings-test-"));
const app = new Hono();
app.onError((error, c) =>
  c.json(
    { error: "Request failed" },
    error instanceof OrcError ? (error.statusCode as 400 | 401) : 500,
  ),
);
app.use("/api/*", bearerAuth("test-secret"));
app.route("/api", settingsRouter);
app.route("/", mcpRouter);
const headers = { Authorization: "Bearer test-secret", "Content-Type": "application/json" };

test("should authenticate, validate and persist proxy settings without changing runtime or secrets", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  const url = "/api/settings/port-proxy";
  const settings = {
    enabled: true,
    dashboard_origin: "https://orc.example.com",
    hostname_template: "https://p-{id}.example.com",
    allowed_ports: [5173, 3000],
    max_ttl_minutes: 90,
    max_forwards: 16,
  };
  try {
    for (const method of ["GET", "PUT"])
      expect(
        (
          await app.request(url, {
            method,
            body: method === "PUT" ? JSON.stringify(settings) : undefined,
          })
        ).status,
      ).toBe(401);
    expect(
      (await app.request(url, { method: "PUT", headers, body: JSON.stringify(settings) })).status,
    ).toBe(200);
    resetConfig();
    expect(await (await app.request(url, { headers })).json()).toEqual(settings);
    const persisted = readFileSync(globalConfigPath(), "utf8");
    for (const invalid of [
      { ...settings, allowed_ports: [22] },
      { ...settings, max_ttl_minutes: 0 },
      { ...settings, max_forwards: 257 },
      { ...settings, dashboard_origin: "http://example.com" },
      { ...settings, dashboard_origin: "not a URL" },
      { ...settings, hostname_template: "{id} is not a URL" },
      { ...settings, hostname_template: "https://example.com/{id}" },
      { ...settings, hostname_template: "https://test.example/{id}/.." },
      { ...settings, api: { port: 7777 } },
      { ...settings, secret: "unexpected" },
    ])
      expect(
        (await app.request(url, { method: "PUT", headers, body: JSON.stringify(invalid) })).status,
      ).toBe(400);
    expect(readFileSync(globalConfigPath(), "utf8")).toBe(persisted);
    expect(JSON.parse(persisted).api).toEqual(JSON.parse(previous).api);
    expect(JSON.parse(persisted).custom).toEqual({ keep: true });
    const markerTemplate = {
      ...settings,
      hostname_template: "https://orcmarker-preview-{id}.example",
    };
    expect(
      (await app.request(url, { method: "PUT", headers, body: JSON.stringify(markerTemplate) }))
        .status,
    ).toBe(200);
    resetConfig();
    expect(await (await app.request(url, { headers })).json()).toEqual(markerTemplate);
    const { hostname_template: _hostname, ...pathOnly } = settings;
    await app.request(url, { method: "PUT", headers, body: JSON.stringify(pathOnly) });
    resetConfig();
    expect(await (await app.request(url, { headers })).json()).toEqual(pathOnly);
    expect(
      getSqlite()
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE action='settings.port_proxy_changed'")
        .get(),
    ).toEqual({ count: 3 });
  } finally {
    portProxy.close();
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
  }
});

beforeAll(() => {
  delete process.env.ORC_API_SECRET;
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
  process.env.HOME = privateHome;
  process.env.USERPROFILE = privateHome;
  delete process.env.ORC_HOME;
  expect(globalConfigPath()).toBe(join(privateHome, ".orc", "config.json"));
  mkdirSync(join(privateHome, ".orc"));
  writeFileSync(
    globalConfigPath(),
    JSON.stringify({ api: { secret: "private-server-secret" }, custom: { keep: true } }),
  );
  resetConfig();
});
afterAll(() => {
  if (originalApiSecret === undefined) delete process.env.ORC_API_SECRET;
  else process.env.ORC_API_SECRET = originalApiSecret;
  closeDb();
  delete process.env.ORC_DB_PATH;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalProfile;
  if (originalOrcHome === undefined) delete process.env.ORC_HOME;
  else process.env.ORC_HOME = originalOrcHome;
  resetConfig();
  rmSync(privateHome, { recursive: true, force: true });
});

test("should persist only validated provider executable paths without exposing credentials", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  const provider_paths = { codex: "C:\\Agent Tools\\codex.exe", claude: "~/bin/claude" };
  const saved = await app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ provider_paths }),
  });
  expect(saved.status).toBe(200);
  resetConfig();
  const read = await (await app.request("/api/settings", { headers })).json();
  expect(read).toMatchObject({ provider_paths });
  expect(JSON.stringify(read)).not.toContain("private-server-secret");
  for (const invalid of [
    { codex: "bad\0path" },
    { codex: "bad\npath" },
    { codex: "x".repeat(2049) },
    { api_key: "hidden" },
    { other: "tool" },
  ]) {
    const response = await app.request("/api/settings", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ provider_paths: invalid }),
    });
    expect(response.status).toBe(400);
  }
  writeFileSync(globalConfigPath(), previous);
  resetConfig();
});

const patchSettings = (body: unknown) =>
  app.request("/api/settings", { method: "PATCH", headers, body: JSON.stringify(body) });

test("should update global idle compaction while preserving scoped overrides", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  try {
    updateGlobalConfig((raw) => {
      raw.idle_compaction = { providers: { claude: { mode: "off" } } };
    });
    const saved = await patchSettings({ idle_compaction: { mode: "observe", idle_seconds: 90 } });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { idle_compaction: unknown }).idle_compaction).toEqual({
      mode: "observe",
      idle_seconds: 90,
    });
    expect(loadConfig().idle_compaction?.providers).toEqual({ claude: { mode: "off" } });
    expect((await patchSettings({ idle_compaction: { lead_seconds: 0 } })).status).toBe(400);
    expect((await patchSettings({ idle_compaction: { providers: {} } })).status).toBe(400);
  } finally {
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
  }
});

const profile = (id: string, name = id) => ({ id, name, agent: "claude", model: "opus" });

test("favorites and profiles saved from two tabs never drop a change", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  const read = async () =>
    (await (await app.request("/api/settings", { headers })).json()) as {
      composer_revision: string;
      composer_profiles?: { id: string }[];
      favorite_models?: { id: string }[];
    };
  const opened = await read();
  const first = await patchSettings({
    composer_profiles: [profile("a")],
    composer_revision: opened.composer_revision,
  });
  expect(first.status).toBe(200);
  const stale = await patchSettings({
    favorite_models: [{ agent: "claude", id: "sonnet" }],
    composer_revision: opened.composer_revision,
  });
  expect(stale.status).toBe(409);
  expect((await patchSettings({ composer_profiles: [] })).status).toBe(409);
  resetConfig();
  const reloaded = await read();
  expect(reloaded.composer_profiles?.map((item) => item.id)).toEqual(["a"]);
  expect(reloaded.favorite_models ?? []).toEqual([]);
  const retried = await patchSettings({
    favorite_models: [{ agent: "claude", id: "sonnet" }],
    composer_revision: reloaded.composer_revision,
  });
  expect(retried.status).toBe(200);
  resetConfig();
  const final = await read();
  expect(final.composer_profiles?.map((item) => item.id)).toEqual(["a"]);
  expect(final.favorite_models?.map((item) => item.id)).toEqual(["sonnet"]);
  expect(JSON.parse(readFileSync(globalConfigPath(), "utf8")).preferences.composer_revision).toBe(
    undefined,
  );
  writeFileSync(globalConfigPath(), previous);
  resetConfig();
});

test("invalid favorites and profiles are rejected", async () => {
  const { composer_revision } = (await (
    await app.request("/api/settings", { headers })
  ).json()) as {
    composer_revision: string;
  };
  const before = readFileSync(globalConfigPath(), "utf8");
  for (const invalid of [
    { composer_profiles: Array.from({ length: 51 }, (_, index) => profile(`p${index}`)) },
    {
      favorite_models: Array.from({ length: 101 }, (_, index) => ({
        agent: "claude",
        id: `m${index}`,
      })),
    },
    { composer_profiles: [{ ...profile("a"), agent: "Not An Agent!" }] },
    { favorite_models: [{ agent: "-bad", id: "opus" }] },
    { composer_profiles: [profile("a", "x".repeat(61))] },
    { composer_profiles: [profile("a"), profile("a", "other")] },
    { composer_profiles: [{ ...profile("a"), permissionMode: "yolo" }] },
  ]) {
    const response = await patchSettings({ ...invalid, composer_revision });
    expect(response.status).toBe(400);
  }
  expect(readFileSync(globalConfigPath(), "utf8")).toBe(before);
});

test("should require authentication for reading and writing preferences", async () => {
  for (const method of ["GET", "PATCH"]) {
    expect((await app.request("/api/settings", { method })).status).toBe(401);
  }
  for (const method of ["GET", "PATCH"]) {
    expect((await app.request("/api/settings/mcp", { method })).status).toBe(401);
    expect((await app.request("/api/settings/security", { method })).status).toBe(401);
  }
});

test("should persist MCP defaults and serve DB prompts over HTTP and MCP", async () => {
  const settings = {
    default_mode: "meta",
    code_execution: false,
    prompts: [
      {
        name: "render-ui",
        title: "Live components",
        description: "Test prompt",
        content: "Use real entity ids for {{request}}\n\n{{ui_catalog}}",
      },
    ],
  };
  const saved = await app.request("/api/settings/mcp", {
    method: "PATCH",
    headers,
    body: JSON.stringify(settings),
  });
  expect(saved.status).toBe(200);
  resetConfig();
  expect(await (await app.request("/api/settings/mcp", { headers })).json()).toEqual(settings);
  const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8"));
  expect(raw.api.secret).toBe("private-server-secret");
  expect(raw.mcp.default_mode).toBe("meta");
  expect(raw.mcp.code_execution).toBe(false);
  expect(raw.mcp.prompts).toBeUndefined();
  async function rpc(method: string, params = {}, query = "") {
    const response = await app.request(`/mcp${query}`, {
      method: "POST",
      headers: {
        ...headers,
        Authorization: "Bearer private-server-secret",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    const text = await response.text();
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  }
  const tools = (await rpc("tools/list", {}, "?mode=full")).result.tools.map(
    (tool: { name: string }) => tool.name,
  );
  expect(tools).not.toContain("ui_catalog");
  expect((await rpc("tools/list")).result.tools.map((tool: { name: string }) => tool.name)).toEqual(
    ["tool_search", "tool_describe", "tool_invoke"],
  );
  expect(
    (await rpc("tools/call", { name: "tool_execute", arguments: { code: "return 42;" } })).result
      .isError,
  ).toBe(true);
  expect(
    (await rpc("tools/list", {}, "?mode=meta")).result.tools.map(
      (tool: { name: string }) => tool.name,
    ),
  ).toEqual(["tool_search", "tool_describe", "tool_invoke"]);
  // Resources exist for Skills over MCP; the UI catalog is not one of them.
  const resources = (await rpc("resources/list")).result.resources as { uri: string }[];
  expect(resources.every((resource) => resource.uri.startsWith("skill://"))).toBe(true);
  expect((await rpc("prompts/list")).result.prompts).toEqual([
    {
      name: "render-ui",
      title: "Live components",
      description: "Test prompt",
      arguments: [
        { name: "request", description: "What you need, in your own words", required: false },
      ],
    },
  ]);
  const prompt = (
    await rpc("prompts/get", { name: "render-ui", arguments: { request: "the release board" } })
  ).result.messages[0].content.text;
  expect(prompt).toContain("Use real entity ids for the release board");
  expect(prompt).toContain("# ORC chat UI components");
  expect(prompt).toContain("## Examples");
  expect((await rpc("prompts/get", { name: "missing" })).error).toBeDefined();
  expect(
    (await rpc("prompts/get", { name: "render-ui", arguments: { unexpected: "x" } })).error,
  ).toBeDefined();
  for (const body of [
    { default_mode: "bad" },
    { ...settings, api_secret: "bad" },
    { ...settings, prompts: [...settings.prompts, ...settings.prompts] },
    { ...settings, prompts: [{ ...settings.prompts[0], name: "../bad" }] },
    { ...settings, prompts: [{ ...settings.prompts[0], include_ui_catalog: true }] },
  ]) {
    expect(
      (
        await app.request("/api/settings/mcp", {
          method: "PATCH",
          headers,
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(400);
  }
  const plain = {
    default_mode: "meta",
    prompts: [{ ...settings.prompts[0], content: "Use real entity ids" }],
  };
  expect(
    (
      await app.request("/api/settings/mcp", {
        method: "PATCH",
        headers,
        body: JSON.stringify(plain),
      })
    ).status,
  ).toBe(200);
  expect((await rpc("prompts/get", { name: "render-ui" })).result.messages[0].content.text).toBe(
    "Use real entity ids",
  );
});

test("should read and write browser session security settings", async () => {
  expect(await (await app.request("/api/settings/security", { headers })).json()).toEqual({
    session_days: 30,
    cors_origins: [],
  });
  const body = { session_days: 7, cors_origins: ["https://ui.example.com/path"] };
  const saved = await app.request("/api/settings/security", {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
  expect(saved.status).toBe(200);
  resetConfig();
  expect(await (await app.request("/api/settings/security", { headers })).json()).toEqual({
    session_days: 7,
    cors_origins: ["https://ui.example.com"],
  });
  expect(JSON.parse(readFileSync(globalConfigPath(), "utf8")).api.secret).toBe(
    "private-server-secret",
  );
  for (const bad of [{ session_days: 0 }, { cors_origins: ["not a url"] }, { secret: "x" }]) {
    const res = await app.request("/api/settings/security", {
      method: "PATCH",
      headers,
      body: JSON.stringify(bad),
    });
    expect(res.status).toBe(400);
  }
  await app.request("/api/settings/security", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ session_days: 30, cors_origins: [] }),
  });
});

test("should persist selected settings without changing or exposing credentials", async () => {
  const saved = await app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ theme: "light", terminal_font: "Test Mono" }),
  });
  expect(saved.status).toBe(200);
  resetConfig();
  const result = await app.request("/api/settings", { headers });
  expect(await result.json()).toEqual({
    theme: "light",
    terminal_font: "Test Mono",
    composer_revision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8"));
  expect(raw.api.secret).toBe("private-server-secret");
  expect(raw.custom).toEqual({ keep: true });
  expect(raw.preferences).toEqual({ theme: "light", terminal_font: "Test Mono" });
});

test("should reject unknown settings, credential writes and invalid values", async () => {
  for (const body of [
    { secret: "bad" },
    { theme: "pink" },
    { terminal_font: "x".repeat(201) },
    ...[0, -1, 1.5, 8761, "72"].map((value) => ({ attention_retention_hours: value })),
  ]) {
    expect(
      (await app.request("/api/settings", { method: "PATCH", headers, body: JSON.stringify(body) }))
        .status,
    ).toBe(400);
  }
});

test("should patch one setting while preserving the other", async () => {
  const result = await app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ theme: "dark" }),
  });
  expect(await result.json()).toEqual({
    theme: "dark",
    terminal_font: "Test Mono",
    composer_revision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

test("should persist validated chat defaults without exposing server credentials", async () => {
  const chat = {
    agent: "claude",
    model: "fixture-model",
    system: "Test operator instructions",
    autoApprove: false,
    mcp: "orc",
    models: [{ agent: "claude", id: "fixture-model" }],
  };
  const saved = await app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ chat }),
  });
  expect(saved.status).toBe(200);
  resetConfig();
  const result = await app.request("/api/settings", { headers });
  const text = await result.text();
  expect(JSON.parse(text).chat).toEqual({ ...chat, agentOptions: {}, sendWhileRunning: "steer" });
  expect(text).not.toContain("private-server-secret");
  for (const patch of [
    { ...chat, api_key: "secret" },
    { ...chat, model: "--help" },
    { ...chat, models: [{ agent: "claude", id: "bad\nmodel" }] },
  ]) {
    expect(
      (
        await app.request("/api/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ chat: patch }),
        })
      ).status,
    ).toBe(400);
  }
});

test("should save and reload attention retention without exposing credentials", async () => {
  const result = await app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ attention_retention_hours: 48 }),
  });
  expect(result.status).toBe(200);
  resetConfig();
  const reloaded = await app.request("/api/settings", { headers });
  const body = await reloaded.text();
  expect(JSON.parse(body).attention_retention_hours).toBe(48);
  expect(body).not.toContain("private-server-secret");
});

test("should save enabled coding agents and reject malformed agent ids", async () => {
  const saved = await app.request("/api/settings", {
    method: "PATCH",
    headers,
    body: JSON.stringify({ agents: ["claude", "opencode", "my-acp-agent"] }),
  });
  expect(saved.status).toBe(200);
  resetConfig();
  const reloaded = await app.request("/api/settings", { headers });
  expect(((await reloaded.json()) as { agents?: string[] }).agents).toEqual([
    "claude",
    "opencode",
    "my-acp-agent",
  ]);
  for (const agents of [["Bad Id"], ["--help"], ["x".repeat(40)], "claude"]) {
    expect(
      (
        await app.request("/api/settings", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ agents }),
        })
      ).status,
    ).toBe(400);
  }
});

test("named provider API authenticates, masks secrets and preserves them on edit", async () => {
  const previous = readFileSync(globalConfigPath(), "utf8");
  try {
    for (const method of ["GET", "PUT"])
      expect((await app.request("/api/settings/providers", { method })).status).toBe(401);
    const initial = ProviderSettingsSchema.parse(
      await (await app.request("/api/settings/providers", { headers })).json(),
    );
    const profile = {
      id: "claude-gateway",
      name: "Claude gateway",
      agent: "claude",
      enabled: true,
      executable: "",
      model: "gateway-model",
      environment: [
        { name: "ANTHROPIC_AUTH_TOKEN", value: "private-fixture-token", secret: true },
        { name: "ANTHROPIC_BASE_URL", value: "http://127.0.0.1:4000", secret: false },
      ],
    };
    const put = async (value: unknown) =>
      app.request("/api/settings/providers", {
        method: "PUT",
        headers,
        body: JSON.stringify(value),
      });
    const response = await put({
      ...initial,
      default_provider_id: profile.id,
      providers: [...initial.providers, profile],
    });
    expect(response.status).toBe(200);
    const saved = ProviderSettingsSchema.parse(await response.json());
    expect(
      saved.providers.find((item) => item.id === profile.id)?.environment[0]?.value,
    ).toBeNull();
    expect(JSON.stringify(saved)).not.toContain("private-fixture-token");
    expect(readFileSync(globalConfigPath(), "utf8")).not.toContain("private-fixture-token");
    const prefs = (await (await app.request("/api/settings", { headers })).json()) as {
      chat: unknown;
    };
    expect(prefs.chat).toMatchObject({
      providerId: profile.id,
      agent: "claude",
      model: "gateway-model",
    });
    expect(JSON.stringify(prefs)).not.toMatch(/private-fixture-token|enc:v1:/);
    expect((await put(saved)).status).toBe(200);
    expect((await put(initial)).status).toBe(409);
    const invalid = await put({
      ...saved,
      providers: saved.providers.map((item: { id: string }) =>
        item.id === profile.id
          ? {
              ...item,
              environment: [
                { name: "ANTHROPIC_AUTH_TOKEN", value: "never-echo-input", secret: false },
              ],
            }
          : item,
      ),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain("never-echo-input");
  } finally {
    writeFileSync(globalConfigPath(), previous);
    resetConfig();
  }
});

test("should audit changed preferences with the actor and omit unchanged ones", async () => {
  const patch = (body: unknown) =>
    app.request("/api/settings", {
      method: "PATCH",
      headers: { ...headers, "X-Orc-Actor-Name": "ui-test" },
      body: JSON.stringify(body),
    });
  expect((await patch({ terminal_font: "Audit Mono" })).status).toBe(200);
  expect((await patch({ terminal_font: "Audit Mono" })).status).toBe(200);
  const rows = getSqlite()
    .query<{ actor: string; snapshot: string }, []>(
      "SELECT actor, snapshot FROM audit_log WHERE action='settings.preferences_changed' AND actor='ui-test'",
    )
    .all();
  expect(rows).toHaveLength(1);
  expect(rows[0]?.actor).toBe("ui-test");
  expect(JSON.parse(rows[0]?.snapshot ?? "{}")).toMatchObject({
    changed: ["terminal_font"],
    values: { terminal_font: { after: "Audit Mono" } },
  });
});
