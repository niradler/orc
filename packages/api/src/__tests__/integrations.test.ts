import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createSpecClient, setSpecHome, specHome } from "api-spec-cli";
import { useLegacySpecHome } from "../routes/integrations.js";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "orc-spec-home-"));
  setSpecHome(home);
  app = setupTestApp();
});
afterAll(() => {
  teardownTestApp();
  setSpecHome(undefined);
  rmSync(home, { recursive: true, force: true });
});

test("lists spec-cli connections without exposing their credentials", async () => {
  expect((await app.request("/api/integrations/connections")).status).toBe(401);
  expect(await (await req(app, "GET", "/integrations/connections")).json<unknown>()).toEqual({
    connections: [],
  });

  const client = createSpecClient();
  client.specs.add("github", {
    type: "http",
    url: "https://mcp.example.com/mcp",
    auth: "literal-secret-token",
    headers: { "X-Api-Key": "literal-header-secret" },
  });
  await client.close();

  const response = await req(app, "GET", "/integrations/connections");
  const body = await response.text();
  expect(JSON.parse(body)).toEqual({
    connections: [{ name: "github", type: "http", description: null, enabled: true }],
  });
  expect(body).not.toContain("literal-");
  expect(body).not.toContain("mcp.example.com");
});

test("labels legacy entries without a type by their registry section", async () => {
  writeFileSync(
    join(home, "registry.json"),
    JSON.stringify({
      mcp: {},
      openapi: {},
      graphql: { hashnode: { source: "https://gql.example.com", description: "Hashnode" } },
    }),
  );
  expect(await (await req(app, "GET", "/integrations/connections")).json<unknown>()).toEqual({
    connections: [{ name: "hashnode", type: "graphql", description: "Hashnode", enabled: true }],
  });
});

test("creates, edits, disables and removes a connection, keeping secrets on the server side", async () => {
  writeFileSync(join(home, "registry.json"), JSON.stringify({ mcp: {}, openapi: {}, graphql: {} }));
  const source = {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer literal-token" },
    description: "Example",
  };
  const created = await req(app, "POST", "/integrations/connections", { name: "example", source });
  expect(created.status).toBe(200);
  expect(await created.json<unknown>()).toEqual({ name: "example", enabled: true, source });
  expect(
    (await req(app, "POST", "/integrations/connections", { name: "example", source })).status,
  ).toBe(409);
  expect(
    (await req(app, "POST", "/integrations/connections", { name: "bad name", source })).status,
  ).toBe(400);

  expect(
    (await req(app, "PATCH", "/integrations/connections/example", { enabled: false })).status,
  ).toBe(200);
  const client = createSpecClient();
  client.specs.addLabels("example", ["work"]);
  mkdirSync(join(home, "tokens"), { recursive: true });
  writeFileSync(join(home, "tokens", "example.json"), JSON.stringify({ access_token: "old" }));
  const edited = { ...source, url: "https://mcp.example.com/v2" };
  const put = await req(app, "PUT", "/integrations/connections/example", { source: edited });
  // An edit keeps the connection disabled and its labels; `spec add` alone would drop both.
  expect(await put.json<unknown>()).toEqual({ name: "example", enabled: false, source: edited });
  expect(client.specs.get("example").labels).toEqual(["work"]);
  // Tokens issued for the old URL are not kept for the new one.
  expect(existsSync(join(home, "tokens", "example.json"))).toBe(false);
  await client.close();
  expect(
    await (await req(app, "GET", "/integrations/connections/example")).json<unknown>(),
  ).toEqual({ name: "example", enabled: false, source: edited });

  expect((await req(app, "DELETE", "/integrations/connections/example")).status).toBe(204);
  expect((await req(app, "GET", "/integrations/connections/example")).status).toBe(404);
  expect(
    (await req(app, "PUT", "/integrations/connections/example", { source: edited })).status,
  ).toBe(404);
});

test("lists, toggles, describes and invokes a connection's tools", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => Response.json({ pet: new URL(request.url).pathname }),
  });
  try {
    const specPath = join(home, "pets.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Pets", version: "1" },
        paths: {
          "/pets/{id}": {
            get: {
              operationId: "getPet",
              summary: "Get a pet",
              parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            },
            delete: { operationId: "deletePet", summary: "Delete a pet" },
          },
        },
      }),
    );
    const source = {
      type: "openapi",
      source: specPath,
      baseUrl: `http://127.0.0.1:${server.port}`,
    };
    expect(
      (await req(app, "POST", "/integrations/connections", { name: "pets", source })).status,
    ).toBe(200);

    const base = "/integrations/connections/pets/tools";
    expect(await (await req(app, "GET", base)).json<unknown>()).toEqual({
      tools: [
        { id: "getPet", description: "Get a pet", enabled: true },
        { id: "deletePet", description: "Delete a pet", enabled: true },
      ],
    });

    const client = createSpecClient();
    client.specs.addLabels("pets", ["work"]);
    expect(
      await (await req(app, "PATCH", `${base}/deletePet`, { enabled: false })).json<unknown>(),
    ).toEqual({ id: "deletePet", enabled: false });
    expect(client.specs.get("pets").labels).toEqual(["work"]);
    await client.close();
    const tools = await (await req(app, "GET", base)).json<{ tools: { enabled: boolean }[] }>();
    expect(tools.tools.map((tool) => tool.enabled)).toEqual([true, false]);
    const blocked = await req(app, "POST", `${base}/deletePet/invoke`, {
      args: { path: { id: "1" } },
    });
    expect(blocked.status).toBe(404);
    // A disabled tool can still be described, so it can be reviewed before re-enabling it.
    expect((await req(app, "GET", `${base}/deletePet`)).status).toBe(200);

    const described = await (await req(app, "GET", `${base}/getPet`)).json<unknown>();
    expect(described).toMatchObject({
      id: "getPet",
      description: "Get a pet",
      enabled: true,
      inputSchema: { properties: { path: { properties: { id: { type: "string" } } } } },
    });

    const result = await req(app, "POST", `${base}/getPet/invoke`, {
      args: { path: { id: "7" } },
    });
    expect(result.status).toBe(200);
    expect(JSON.stringify(await result.json<unknown>())).toContain("/pets/7");
  } finally {
    server.stop(true);
  }
});

test("tests an unsaved connection without registering it", async () => {
  const before = await (await req(app, "GET", "/integrations/connections")).json<unknown>();
  const test = (name: string, source: Record<string, unknown>) =>
    req(app, "POST", "/integrations/connections/test", { name, source }).then((response) =>
      response.json<{ status: string; count: number | null; message: string | null }>(),
    );

  const fixture = join(import.meta.dir, "fixtures", "mcp-features-server.ts");
  expect(
    await test("draft", { type: "stdio", command: process.execPath, args: [fixture] }),
  ).toEqual({ status: "connected", count: expect.any(Number), message: null });

  const missing = await test("draft", { type: "openapi", source: join(home, "missing.json") });
  expect(missing.status).toBe("failed");
  expect(missing.message).toBeTruthy();

  // An OAuth server without stored tokens: the test reports it instead of opening a browser.
  const oauth = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url);
      if (pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (pathname === "/register")
        return Response.json(
          { ...((await request.json()) as object), client_id: "draft-client" },
          { status: 201 },
        );
      if (pathname.startsWith("/.well-known")) return new Response(null, { status: 404 });
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    },
  });
  try {
    const result = await test("draft", {
      type: "http",
      url: `http://127.0.0.1:${oauth.port}/mcp`,
      oauthClientSecret: "never-stored",
    });
    expect(result.status).toBe("auth_required");
  } finally {
    oauth.stop(true);
  }

  expect(await (await req(app, "GET", "/integrations/connections")).json<unknown>()).toEqual(
    before,
  );
  expect(
    (await req(app, "POST", "/integrations/connections/test", { name: "bad name", source: {} }))
      .status,
  ).toBe(400);
}, 30_000);

test("a connection test fails fast on connect errors and caps an unreachable server", async () => {
  const timed = async (source: Record<string, unknown>) => {
    const started = Date.now();
    const response = await req(app, "POST", "/integrations/connections/test", {
      name: "draft",
      source,
    });
    const body = await response.json<{ status: string; message: string | null }>();
    return { ...body, ms: Date.now() - started };
  };
  const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = closed.port;
  closed.stop(true);

  const refused = await timed({ type: "http", url: `http://127.0.0.1:${port}/mcp` });
  expect(refused).toMatchObject({ status: "failed" });
  expect(refused.message).toContain(`Cannot reach http://127.0.0.1:${port}/mcp`);
  expect(refused.ms).toBeLessThan(2_000);

  const missing = await timed({ type: "stdio", command: "orc-no-such-command-832" });
  expect(missing).toMatchObject({
    status: "failed",
    message: "Command not found: orc-no-such-command-832",
  });
  expect(missing.ms).toBeLessThan(2_000);

  const unroutable = await timed({ type: "http", url: "http://10.255.255.1/mcp" });
  expect(unroutable.status).toBe("failed");
  expect(unroutable.ms).toBeLessThan(17_000);
}, 30_000);

test("a connection test finds stdio commands on the source PATH and waits out a slow start", async () => {
  const bin = mkdtempSync(join(tmpdir(), "orc-mcp-bin-"));
  const fixture = join(import.meta.dir, "fixtures", "mcp-features-server.ts");
  const command = process.platform === "win32" ? "orc-slow-mcp.exe" : "orc-slow-mcp";
  try {
    // The unique executable must be resolvable only through the supplied PATH.
    copyFileSync(process.execPath, join(bin, command));
    const script = join(bin, "slow.ts");
    writeFileSync(
      script,
      `await Bun.sleep(Number(process.env.SLEEP)*1000); await import(${JSON.stringify(fixture)});`,
    );
    const test = (sleep: string) =>
      req(app, "POST", "/integrations/connections/test", {
        name: "draft",
        source: {
          type: "stdio",
          command,
          args: [script],
          env: { PATH: `${bin}${delimiter}${process.env.PATH}`, SLEEP: sleep },
        },
      }).then((response) => response.json<{ status: string; message: string | null }>());
    expect(await test("11")).toMatchObject({ status: "connected" });

    const leftovers = () =>
      existsSync(join(home, "cache"))
        ? readdirSync(join(home, "cache")).filter((file) => file.includes("orc-test-"))
        : [];
    const started = Date.now();
    expect(await test("17")).toMatchObject({
      status: "failed",
      message: "No response within 15 s. Check that the server is running.",
    });
    expect(Date.now() - started).toBeLessThan(17_000);
    await Bun.sleep(25_000 - (Date.now() - started));
    expect(leftovers()).toEqual([]);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}, 60_000);

test("signs a remote MCP connection in through the browser redirect and out again", async () => {
  const tokenRequests: URLSearchParams[] = [];
  const bearers: (string | null)[] = [];
  const oauth = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname, origin } = new URL(request.url);
      if (pathname === "/mcp") bearers.push(request.headers.get("authorization"));
      if (pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (pathname === "/register")
        return Response.json(
          { ...((await request.json()) as object), client_id: "orc-client" },
          { status: 201 },
        );
      if (pathname === "/token") {
        tokenRequests.push(new URLSearchParams(await request.text()));
        return Response.json({ access_token: "access", token_type: "Bearer", expires_in: 3600 });
      }
      if (pathname.startsWith("/.well-known")) return new Response(null, { status: 404 });
      return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    },
  });
  try {
    const source = { type: "http", url: `http://127.0.0.1:${oauth.port}/mcp` };
    expect(
      (await req(app, "POST", "/integrations/connections", { name: "remote", source })).status,
    ).toBe(200);
    const base = "/integrations/connections/remote/authorize";
    const redirectUrl = "https://orc.example.com/integrations/oauth/remote/callback";
    const start = await req(app, "POST", base, { redirectUrl });
    const { status, authorizationUrl } = await start.json<{
      status: string;
      authorizationUrl: string;
    }>();
    expect(status).toBe("redirect");
    const authorize = new URL(authorizationUrl).searchParams;
    expect(authorize.get("redirect_uri")).toBe(redirectUrl);
    expect(authorize.get("client_id")).toBe("orc-client");
    const state = authorize.get("state") ?? "";

    expect(
      (await req(app, "POST", `${base}/callback`, { code: "c", state: "forged" })).status,
    ).toBe(400);
    expect((await req(app, "POST", `${base}/callback`, { code: "c", state })).status).toBe(204);
    expect(tokenRequests.at(-1)?.get("code")).toBe("c");
    expect(tokenRequests.at(-1)?.get("redirect_uri")).toBe(redirectUrl);
    // The state is single-use.
    expect((await req(app, "POST", `${base}/callback`, { code: "c", state })).status).toBe(400);

    // A test of the saved server uses the sign-in; a draft pointing elsewhere never receives it.
    const testDraft = (url: string) =>
      req(app, "POST", "/integrations/connections/test", {
        name: "remote",
        source: { type: "http", url },
      });
    await testDraft(source.url);
    expect(bearers).toContain("Bearer access");
    const otherBearers: (string | null)[] = [];
    const other = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        otherBearers.push(request.headers.get("authorization"));
        return new Response(null, { status: 404 });
      },
    });
    try {
      expect((await testDraft(`http://127.0.0.1:${other.port}/mcp`)).status).toBe(200);
    } finally {
      other.stop(true);
    }
    expect(otherBearers.length).toBeGreaterThan(0);
    expect(otherBearers).not.toContain("Bearer access");
    expect(readdirSync(join(home, "tokens"))).toEqual(["remote.json"]);

    expect((await req(app, "DELETE", base)).status).toBe(204);
    expect((await req(app, "POST", base, { redirectUrl: "not a url" })).status).toBe(400);
    expect(
      (await req(app, "POST", "/integrations/connections/missing/authorize", { redirectUrl }))
        .status,
    ).toBe(404);
    expect((await req(app, "DELETE", "/integrations/connections/remote")).status).toBe(204);
  } finally {
    oauth.stop(true);
  }
}, 30_000);

test("lists, toggles, reads and renders an MCP connection's resources and prompts", async () => {
  const fixture = join(import.meta.dir, "fixtures", "mcp-features-server.ts");
  const source = { type: "stdio", command: process.execPath, args: [fixture] };
  expect(
    (await req(app, "POST", "/integrations/connections", { name: "docs", source })).status,
  ).toBe(200);
  const base = "/integrations/connections/docs";

  expect(await (await req(app, "GET", `${base}/tools`)).json<unknown>()).toEqual({
    tools: [{ id: "ping", description: "Ping", enabled: true }],
  });
  expect(await (await req(app, "GET", `${base}/resources`)).json<unknown>()).toEqual({
    resources: [
      {
        uri: "docs://readme",
        name: "readme",
        description: "The readme",
        mimeType: "text/markdown",
        enabled: true,
      },
      {
        uri: "docs://secret",
        name: "secret",
        description: "Hidden by a filter",
        mimeType: null,
        enabled: true,
      },
    ],
    templates: [
      {
        uriTemplate: "docs://pages/{slug}",
        name: "page",
        description: "A page by slug",
        mimeType: null,
        enabled: true,
      },
    ],
    error: null,
  });
  expect(await (await req(app, "GET", `${base}/prompts`)).json<unknown>()).toEqual({
    prompts: [
      {
        name: "summarize",
        description: "Summarize a topic",
        arguments: [{ name: "topic", description: "The topic", required: true }],
        enabled: true,
      },
    ],
    error: null,
  });

  const read = await req(app, "POST", `${base}/resources/read`, { uri: "docs://readme" });
  expect(await read.json<unknown>()).toEqual({
    contents: [{ uri: "spec://docs/docs://readme", mimeType: "text/markdown", text: "# Docs" }],
  });
  const page = await req(app, "POST", `${base}/resources/read`, {
    uri: "docs://pages/{slug}",
    vars: { slug: "intro" },
  });
  expect(JSON.stringify(await page.json<unknown>())).toContain("page intro");
  const rendered = await req(app, "POST", `${base}/prompts/get`, {
    prompt: "summarize",
    arguments: { topic: "billing" },
  });
  expect(await rendered.json<unknown>()).toEqual({
    messages: [{ role: "user", content: { type: "text", text: "Summarize billing" } }],
  });

  // Resources and prompts toggle through the tool filter under their spec-cli IDs.
  const secret = encodeURIComponent("resource:docs://secret");
  expect((await req(app, "PATCH", `${base}/tools/${secret}`, { enabled: false })).status).toBe(200);
  expect(
    (await req(app, "PATCH", `${base}/tools/prompt%3Asummarize`, { enabled: false })).status,
  ).toBe(200);
  const resources = await (await req(app, "GET", `${base}/resources`)).json<{
    resources: { enabled: boolean }[];
  }>();
  expect(resources.resources.map((resource) => resource.enabled)).toEqual([true, false]);
  const prompts = await (await req(app, "GET", `${base}/prompts`)).json<{
    prompts: { enabled: boolean }[];
  }>();
  expect(prompts.prompts[0]?.enabled).toBe(false);
  expect((await req(app, "POST", `${base}/resources/read`, { uri: "docs://secret" })).status).toBe(
    404,
  );
  expect(
    (await req(app, "POST", `${base}/prompts/get`, { prompt: "summarize", arguments: {} })).status,
  ).toBe(404);
  expect((await req(app, "DELETE", base)).status).toBe(204);
}, 30_000);

test("reads the pre-0.6 spec-cli registry in place when ~/.spec-cli does not exist", () => {
  const user = mkdtempSync(join(tmpdir(), "orc-spec-user-"));
  const previous = process.env.SPEC_HOME;
  const configured = () => process.env.SPEC_HOME;
  try {
    delete process.env.SPEC_HOME;
    useLegacySpecHome(user);
    expect(configured()).toBeUndefined();
    mkdirSync(join(user, "spec-cli-config"));
    useLegacySpecHome(user);
    expect(configured()).toBe(join(user, "spec-cli-config"));
    setSpecHome(undefined);
    expect(specHome()).toBe(join(user, "spec-cli-config"));
    expect(existsSync(join(user, "spec-cli-config"))).toBe(true);
    mkdirSync(join(user, ".spec-cli"));
    useLegacySpecHome(user);
    expect(configured()).toBeUndefined();
    process.env.SPEC_HOME = join(user, "explicit");
    useLegacySpecHome(user);
    expect(configured()).toBe(join(user, "explicit"));
  } finally {
    if (previous === undefined) delete process.env.SPEC_HOME;
    else process.env.SPEC_HOME = previous;
    setSpecHome(home);
    rmSync(user, { recursive: true, force: true });
  }
});

test("should use the same meta discovery and enabled Spec bindings for direct calls and filtered scripts", async () => {
  const page = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        "<html><title>Fixture release notes</title><body>omit this page body</body></html>",
        {
          headers: { "Content-Type": "text/html" },
        },
      ),
  });
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  const previousBase = process.env.ORC_API_BASE;
  process.env.ORC_API_BASE = `http://127.0.0.1:${api.port}`;
  try {
    const specPath = join(home, "page-fixture.json");
    writeFileSync(
      specPath,
      JSON.stringify({
        openapi: "3.0.0",
        info: { title: "Page fixture", version: "1" },
        paths: {
          "/page": { get: { operationId: "getPage", summary: "Read the fixture HTML page" } },
          "/disabled": { get: { operationId: "disabledPage", summary: "Disabled operation" } },
        },
      }),
    );
    const client = createSpecClient();
    try {
      client.specs.add("page-fixture", {
        type: "openapi",
        source: specPath,
        baseUrl: `http://127.0.0.1:${page.port}`,
        disabledTools: ["disabledPage"],
      });
    } finally {
      await client.close();
    }
    async function call(name: string, args: Record<string, unknown>) {
      const response = await fetch(`http://127.0.0.1:${api.port}/mcp?mode=meta`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: "Bearer test-secret",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      expect(response.status).toBe(200);
      const content = await response.text();
      return JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)).result;
    }
    const discovery = await call("tool_describe", {
      names: ["spec_tools", "spec_invoke", "task_list"],
    });
    expect(
      discovery.structuredContent.tools.map((tool: { scriptable: boolean }) => tool.scriptable),
    ).toEqual([true, true, true]);
    const direct = await call("tool_search", { connection: "page-fixture" });
    expect(direct.content[0].text).toContain("getPage");
    expect(direct.content[0].text).not.toContain("disabledPage");
    const described = await call("tool_describe", { connection: "page-fixture", name: "getPage" });
    expect(described.content[0].text).toContain("inputSchema");
    const scripted = await call("tool_execute", {
      code: `const target = {connection: "page-fixture"};
        const hits = await tools.search("getPage", target);
        const tool = await tools.describe(hits.tools[0].name, target);
        const page = await tools.call(tool.id, {}, target);
        return page.ok ? page.data.body.match(/<title>([^<]*)<\\/title>/)?.[1] : null;`,
    });
    expect(scripted.structuredContent.result).toBe("Fixture release notes");
    expect(JSON.stringify(scripted)).not.toContain("omit this page body");
    const denied = await call("tool_execute", {
      code: 'return await tools.call("disabledPage", {}, {connection:"page-fixture"});',
    });
    expect(denied.isError).toBeUndefined();
    expect(denied.structuredContent.result).toMatchObject({
      ok: false,
      error: { code: expect.any(String), message: expect.any(String) },
    });
  } finally {
    if (previousBase === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = previousBase;
    api.stop(true);
    page.stop(true);
  }
});
