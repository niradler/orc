import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { executeTool } from "@orcai/mcp/tools";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
let projectId: string;
const originalAgent = process.env.ORC_AGENT;

beforeAll(async () => {
  app = setupTestApp();
  process.env.ORC_AGENT = "claude";
  projectId = (await (await req(app, "POST", "/projects", { name: "pad-mcp" })).json()).id;
  await req(app, "POST", "/projects", { name: "pad-other" });
});

afterAll(() => {
  if (originalAgent === undefined) delete process.env.ORC_AGENT;
  else process.env.ORC_AGENT = originalAgent;
  teardownTestApp();
});

const options = { agentSessionId: "native-mcp", publicApiBaseUrl: "http://orc.test" };
const idOf = (result: string) => /scratchpad (\w+)/.exec(result)?.[1] as string;

async function tool(name: string, args: Record<string, unknown>) {
  const res = await req(app, "POST", "/mcp/tool", { name, args });
  const body = await res.json();
  return { status: res.status, result: body.result as string, error: body.error as string };
}

describe("scratchpad MCP tools", () => {
  test("patch changes only supplied chat data fields and respects revision checks", async () => {
    const doc = {
      kind: "doc",
      title: "Release",
      content: '{"activeStage":"build","checks":[1,2]}',
    };
    const id = idOf(await executeTool("pad_create", { ...doc, tags: ["chat-data"] }, options));
    const patch = { activeStage: "test" };
    expect((await tool("pad_update", { id, patch, if_revision: 1 })).status).toBe(200);
    expect(await executeTool("pad_get", { id }, options)).toContain(
      '{"activeStage":"test","checks":[1,2]}',
    );
    expect((await tool("pad_update", { id, patch, if_revision: 1 })).status).not.toBe(200);
    for (const invalid of [
      { patch: {} },
      { patch, content: "{}" },
      { patch, via: "url" },
      { patch: { nested: { constructor: "bad" } } },
    ])
      expect((await tool("pad_update", { id, ...invalid })).status).toBe(400);
    const plain = idOf(await executeTool("pad_create", doc, options));
    expect((await tool("pad_update", { id: plain, patch })).status).toBe(400);
  });
  test("human links use the dashboard URL even when forwarding is disabled", async () => {
    const path = "/settings/port-proxy";
    const before = await (await req(app, "GET", path)).json();
    const dashboard = "https://orc.example.com";
    try {
      const saved = await req(app, "PUT", path, {
        ...before,
        enabled: false,
        dashboard_origin: dashboard,
      });
      expect(saved.status).toBe(200);
      const created = await tool("pad_create", {
        kind: "doc",
        title: "Shared notes",
        project: "pad-mcp",
      });
      expect(created.status).toBe(200);
      const id = idOf(created.result);
      const link = `${dashboard}/knowledge/scratchpads/${id}`;
      expect(created.result).toContain(link);
      expect(await executeTool("pad_get", { id }, options)).toContain(link);
      const project = await tool("project_create", { name: "link-example" });
      expect(project.result).toContain(`${dashboard}/tasks?project=link-example`);
    } finally {
      expect((await req(app, "PUT", path, before)).status).toBe(200);
    }
  });

  test("should create a pad linked to the agent session and return a deep link", async () => {
    const created = await executeTool(
      "pad_create",
      { kind: "doc", title: "Design notes", content: "# Notes", project: "pad-mcp" },
      options,
    );
    const id = idOf(created);
    expect(created).toContain(`http://orc.test/knowledge/scratchpads/${id}`);

    const read = await executeTool("pad_get", { id }, options);
    expect(read).toContain("# Design notes");
    expect(read).toContain("revision: 1 | author: claude");
    expect(read).toContain("project: pad-mcp | session: native-mcp");
    expect(read.endsWith("---\n# Notes")).toBe(true);

    const unlinked = idOf(
      await executeTool(
        "pad_create",
        { kind: "diagram", title: "Loose", link_session: false },
        options,
      ),
    );
    expect(await executeTool("pad_list", { session: "current" }, options)).not.toContain(unlinked);
    expect(await executeTool("pad_list", { session: "current" }, options)).toContain(id);
    expect(await executeTool("pad_list", { unassigned: true }, options)).toContain(unlinked);
  });

  test("should set, list and clear a pad expiry", async () => {
    const created = await executeTool(
      "pad_create",
      { kind: "doc", title: "Scratch TTL", ttl: "1h" },
      options,
    );
    const id = idOf(created);
    const listed = await executeTool("pad_list", { q: "Scratch TTL" }, options);
    expect(listed).toContain(id);
    expect(listed).toContain("expires ");
    expect(
      await executeTool("pad_list", { expiry: "expiring", q: "Scratch TTL" }, options),
    ).toContain(id);
    expect(await executeTool("pad_get", { id }, options)).toContain("expiry: expires ");

    await executeTool("pad_update", { id, expires_at: null }, options);
    expect(await executeTool("pad_get", { id }, options)).not.toContain("expiry:");
    await executeTool("pad_delete", { id, ttl_days: 0 }, options);

    const pinned = idOf(
      await executeTool(
        "pad_create",
        { kind: "doc", title: "Pinned TTL", ttl: "1h", pinned: true },
        options,
      ),
    );
    expect(await executeTool("pad_list", { pinned: true, q: "Pinned TTL" }, options)).toContain(
      pinned,
    );
    await executeTool("pad_delete", { id: pinned, ttl_days: 0 }, options);
  });

  test("should update with if_revision, unlink a project and delete", async () => {
    const id = idOf(
      await executeTool("pad_create", { kind: "html", title: "Page", project: "pad-mcp" }, options),
    );
    expect(
      await executeTool("pad_update", { id, content: "<p>v2</p>", if_revision: 1 }, options),
    ).toContain("revision 2");
    await expect(
      executeTool("pad_update", { id, content: "<p>stale</p>", if_revision: 1 }, options),
    ).rejects.toThrow("expected 1");
    await executeTool("pad_update", { id, project: null }, options);
    expect((await (await req(app, "GET", `/scratchpads/${id}`)).json()).project_id).toBeNull();

    const scheduled = await executeTool("pad_delete", { id }, options);
    expect(scheduled).toContain("Scheduled deletion of scratchpad");
    expect(await executeTool("pad_get", { id }, options)).toContain("deletes:");
    expect(await executeTool("pad_list", {}, options)).toContain(`deletes `);
    expect(await executeTool("pad_delete", { id, restore: true }, options)).toContain("Restored");
    expect(await executeTool("pad_delete", { id, ttl_days: 0 }, options)).toBe(
      `Deleted scratchpad ${id}`,
    );
    await expect(executeTool("pad_get", { id }, options)).rejects.toThrow("not found");
  });

  test("default projects filter pad_list but never block direct pads", async () => {
    const mine = idOf(
      await executeTool("pad_create", { kind: "doc", title: "Mine", project: "pad-mcp" }, options),
    );
    const theirs = idOf(
      await executeTool(
        "pad_create",
        { kind: "doc", title: "Theirs", project: "pad-other" },
        options,
      ),
    );
    const inScope = { ...options, projectScopes: [{ id: projectId, name: "pad-mcp" }] };
    const scoped = await executeTool("pad_list", {}, inScope);
    expect(scoped).toContain(mine);
    expect(scoped).not.toContain(theirs);

    // Direct ids and other projects are reachable; only the default list is filtered.
    expect(await executeTool("pad_get", { id: theirs }, inScope)).toContain("revision: 1");
    expect(
      await executeTool("pad_update", { id: theirs, content: "# Mine now" }, inScope),
    ).toContain("revision 2");
    expect(
      await executeTool(
        "pad_create",
        { kind: "doc", title: "Escape", project: "pad-other" },
        inScope,
      ),
    ).toContain("scratchpad");
    expect(await executeTool("pad_get", { id: theirs }, options)).toContain("revision: 2");
  });

  test("should move large content through signed URLs minted by the API", async () => {
    const created = await tool("pad_create", { kind: "doc", title: "Big" });
    const id = idOf(created.result);

    const refused = await tool("pad_update", { id, via: "url", content: "x" });
    expect(refused.status).toBe(400);
    for (const field of [{ title: "Renamed" }, { tags: ["x"] }, { project: null }])
      expect((await tool("pad_update", { id, via: "url", ...field })).status).toBe(400);
    expect((await tool("pad_update", { id, project: "" })).status).toBe(400);

    const upload = JSON.parse(
      (await tool("pad_update", { id, via: "url", if_revision: 1 })).result,
    );
    const big = `# Big\n\n${"line\n".repeat(50_000)}`;
    const put = await app.request(upload.upload_url, { method: "PUT", body: big });
    expect(put.status).toBe(200);

    const download = JSON.parse((await tool("pad_get", { id, via: "url" })).result);
    expect(download.revision).toBe(2);
    expect(await (await app.request(download.download_url)).text()).toBe(big);

    const stale = await tool("pad_update", { id, via: "url", if_revision: 1 });
    expect(stale.status).toBe(409);
  });
});
