import { expect, test } from "bun:test";
import { resetConfig } from "@orcai/core/config";
import { ScratchpadCreateSchema } from "@orcai/core/scratchpad";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { RuleStore } from "@orcai/db/rules";
import { ScratchpadStore } from "@orcai/db/scratchpads";
import { setupTestApp, teardownTestApp } from "./helpers.js";

async function verifyNestedRule(phase: string) {
  const previousBase = process.env.ORC_API_BASE;
  const previousRules = process.env.ORC_RULES_ENABLED;
  const app = setupTestApp();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  process.env.ORC_API_BASE = server.url.origin;
  process.env.ORC_RULES_ENABLED = "true";
  resetConfig();
  try {
    const db = getSqlite();
    const workspace = process.cwd();
    const session = crypto.randomUUID();
    db.run("INSERT INTO chat_threads(id,title,updated_at,data) VALUES(?,?,?,?)", [
      session,
      "Rule fixture",
      Date.now(),
      JSON.stringify({ cwd: workspace, config: { agent: "claude" } }),
    ]);
    const pads = new ScratchpadStore(db);
    const pad = pads.create(
      ScratchpadCreateSchema.parse({ kind: "doc", title: "Approval fixture" }),
    );
    const store = new RuleStore(db);
    const rule = {
      id: "review-pad",
      kind: "event",
      enabled: true,
      reason: "Review fixture pad",
      scope: { agents: ["claude"], events: [phase] },
      filter: {
        match: "all",
        conditions: [
          { predicate: { field: "tool", operator: "equals", value: "mcp__orc__pad_delete" } },
          { predicate: { field: "input.id", operator: "equals", value: pad.id } },
        ],
      },
    };
    const revision = store.activate(
      {
        workspace,
        project_id: null,
        rules: [
          {
            ...rule,
            target: { type: "ask_user", kind: "approval", prompt: "Review fixture pad?" },
          },
        ],
      },
      null,
      "Test",
    );
    async function call() {
      const response = await app.request(`/mcp?mode=meta&session=${session}`, {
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
          params: {
            name: "tool_execute",
            arguments: {
              code: `const name = ["pad", "delete"].join("_"); return await tools.call(name, {id: ${JSON.stringify(pad.id)}});`,
              timeout_ms: 1000,
            },
          },
        }),
      });
      const body = await response.text();
      const rpc = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
      return JSON.parse(rpc.result.content[0].text).result;
    }
    const requests = new HumanRequestStore(db);
    const waiting = call();
    const deadline = Date.now() + 4000;
    while (!requests.list().length && Date.now() < deadline) await Bun.sleep(30);
    const request = requests.list()[0];
    if (!request) throw new Error(`No approval raised: ${JSON.stringify(await waiting)}`);
    expect(request.input.origin.session_id).toBe(session);
    expect(request.input.rule_binding?.rule_id).toBe("review-pad");
    await Bun.sleep(1100);
    requests.respond(request.id, request.version, { kind: "approval", approved: false });
    expect(await waiting).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(pads.get(pad.id).delete_after).toBeNull();
    const approved = call();
    const until = Date.now() + 4000;
    while (requests.list().length < 2 && Date.now() < until) await Bun.sleep(30);
    const next = requests.list().find((r) => r.status === "pending");
    if (!next) throw new Error("Second approval missing");
    expect(pads.get(pad.id).delete_after).toBeNull();
    requests.respond(next.id, next.version, { kind: "approval", approved: true });
    expect(await approved).toMatchObject({ ok: true });
    expect(pads.get(pad.id).delete_after).not.toBeNull();
    store.activate(
      { workspace, project_id: null, rules: [{ ...rule, target: { type: "block" } }] },
      revision.id,
      "Block fixture",
    );
    expect(await call()).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    expect(requests.list()).toHaveLength(2);
  } finally {
    server.stop(true);
    if (previousBase === undefined) delete process.env.ORC_API_BASE;
    else process.env.ORC_API_BASE = previousBase;
    if (previousRules === undefined) delete process.env.ORC_RULES_ENABLED;
    else process.env.ORC_RULES_ENABLED = previousRules;
    teardownTestApp();
  }
}

test.each(["pre_tool", "runtime:permission_request"])(
  "a nested tool call awaits its target %s rule and a block prevents dispatch",
  verifyNestedRule,
  10000,
);

test("a block saved on a retired tool still refuses its merged use in scripts and native hooks", async () => {
  const previousRules = process.env.ORC_RULES_ENABLED;
  const app = setupTestApp();
  process.env.ORC_RULES_ENABLED = "true";
  resetConfig();
  try {
    const db = getSqlite();
    const workspace = process.cwd();
    const session = crypto.randomUUID();
    db.run("INSERT INTO chat_threads(id,title,updated_at,data) VALUES(?,?,?,?)", [
      session,
      "Rule fixture",
      Date.now(),
      JSON.stringify({ cwd: workspace, config: { agent: "claude" } }),
    ]);
    const store = new RuleStore(db);
    const conditions = [
      { predicate: { field: "tool", operator: "equals", value: "mcp__orc__memory_history" } },
    ];
    store.activate(
      {
        workspace,
        project_id: null,
        rules: [
          {
            id: "no-history",
            kind: "event",
            enabled: true,
            reason: "History is private",
            scope: { agents: ["claude"], events: ["pre_tool"] },
            filter: { match: "all", conditions },
            target: { type: "block" },
          },
        ],
      },
      null,
      "Saved before the merge",
    );
    const script = async (args: Record<string, unknown>, query: string) => {
      const response = await app.request(`/mcp?mode=meta${query}`, {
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
          params: {
            name: "tool_execute",
            arguments: { code: `return await tools.call("memory_read", ${JSON.stringify(args)});` },
          },
        }),
      });
      const body = await response.text();
      const rpc = JSON.parse(body.slice(body.indexOf("{"), body.lastIndexOf("}") + 1));
      return rpc.result.structuredContent.result;
    };
    const bound = `&session=${session}`;
    expect(await script({ id: "m", history: true }, bound)).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", message: expect.stringContaining("rule no-history covers") },
    });
    expect(await script({ id: "m", history: true }, "")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    for (const query of [bound, ""])
      expect((await script({ id: "m" }, query)).error?.code).not.toBe("FORBIDDEN");

    const native = (input: Record<string, unknown>) =>
      store.evaluateCommand({
        id: crypto.randomUUID(),
        session_id: session,
        backend: "claude",
        cwd: workspace,
        phase: "pre_tool",
        tool: "mcp__orc__memory_read",
        input,
        failed: false,
      }).decision;
    expect(native({ id: "m", history: true })).toBe("deny");
    expect(native({ id: "m" })).toBe("abstain");
    expect(store.active()[0]?.policy?.rules[0]).toMatchObject({ filter: { conditions } });
  } finally {
    if (previousRules === undefined) delete process.env.ORC_RULES_ENABLED;
    else process.env.ORC_RULES_ENABLED = previousRules;
    teardownTestApp();
  }
});
