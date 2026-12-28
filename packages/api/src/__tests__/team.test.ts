import { afterEach, beforeEach, expect, test } from "bun:test";
import { installationIdentity } from "@orcai/core/installation";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { currentAssistant } from "../routes/chat.js";
import { teamTool } from "../team/send.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
beforeEach(() => {
  app = setupTestApp();
  getSqlite().run("INSERT INTO projects(id,name) VALUES('demo','Atlas')");
});
afterEach(teardownTestApp);
const path = "/settings/team";
async function change(body: unknown) {
  const res = await req(app, "POST", path, body);
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toContain("no-store");
  return res.json();
}
const peer = crypto.randomUUID();
async function mint(purpose: "membership" | "a2a") {
  return change({
    op: "mint",
    purpose,
    peer,
    name: "Maya",
    expires: Math.floor(Date.now() / 1000) + 3600,
  });
}
function exchange(token: string, destination: string) {
  return app.request("/a2a/token", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ destination }),
  });
}
test("membership issues only destination-bound JWTs and revocation stops renewal", async () => {
  expect((await app.request("/api/settings/team")).status).toBe(401);
  const { settings } = await change({ op: "issuer" });
  const { credential, settings: issued } = await mint("membership");
  expect(JSON.stringify(issued)).not.toContain(credential);
  const response = await exchange(credential, settings.installation);
  expect(response.status).toBe(200);
  const { token } = (await response.json()) as { token: string };
  for (const value of [credential, token]) {
    expect(
      (await req(app, "GET", path, undefined, { Authorization: `Bearer ${value}` })).status,
    ).toBe(401);
  }
  expect((await exchange(token, settings.installation)).status).toBe(401);
  expect((await exchange((await mint("a2a")).credential, settings.installation)).status).toBe(401);
  await change({ op: "revoke", id: issued.tokens[0].id });
  expect((await exchange(credential, settings.installation)).status).toBe(401);
  expect(JSON.stringify(getSqlite().query("SELECT * FROM audit_log").all())).not.toContain(
    credential,
  );
});
function rpc(token: string, method: string, params: unknown) {
  return app.request("/a2a/jsonrpc", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: `Bearer ${token}`,
      "A2A-Version": "1.0",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: "test", method, params }),
  });
}
test("team authority verifies recipient, scope and active enrollment", async () => {
  const { settings } = await change({ op: "issuer" });
  const { credential, settings: issued } = await mint("membership");
  const grant = { peer, auth: "team", agent: "assistant", project: "demo", access: "status" };
  await change({ op: "grant", grant });
  async function card(destination: string) {
    const { token } = (await (await exchange(credential, destination)).json()) as { token: string };
    return () =>
      app.request("/a2a/agent-card.json", { headers: { Authorization: `Bearer ${token}` } });
  }
  const read = await card(settings.installation);
  expect((await read()).status).toBe(200);
  expect((await (await card(crypto.randomUUID()))()).status).toBe(401);
  await change({ op: "deny", grant });
  expect((await read()).status).toBe(403);
  await change({ op: "revoke", id: issued.tokens[0].id });
  expect((await read()).status).toBe(401);
});
test("direct grants reject other projects, agents, actions and hops", async () => {
  const { credential, settings } = await mint("a2a");
  const grant = {
    credentialId: settings.tokens[0].id,
    peer,
    auth: "direct",
    agent: "assistant",
    project: "demo",
    access: "status",
  };
  await change({ op: "grant", grant });
  const data = {
    agent: "assistant",
    source: peer,
    target: settings.installation,
    sender: "assistant",
    project: "Atlas",
    action: "status",
    hop: 1,
  };
  for (const patch of [
    { agent: "other" },
    { project: "unknown" },
    { action: "message", message: "hello" },
    { source: crypto.randomUUID() },
    { hop: 2 },
  ]) {
    const res = await rpc(credential, "SendMessage", {
      configuration: { returnImmediately: true },
      message: {
        messageId: crypto.randomUUID(),
        role: "ROLE_USER",
        parts: [{ data: { ...data, ...patch } }],
      },
    });
    expect(res.status).toBe("hop" in patch ? 400 : 403);
  }
  expect(getSqlite().query("SELECT * FROM team_tasks").all()).toHaveLength(0);
});

test("one peer can hold two tokens without sharing grants or saved results", async () => {
  const first = await mint("a2a");
  const second = await mint("a2a");
  const credentialId = first.settings.tokens[0].id;
  const grant = {
    peer,
    auth: "direct",
    agent: "assistant",
    project: "demo",
    access: "status",
    credentialId,
  };
  await change({ op: "grant", grant });
  const db = getSqlite();
  const revision = db
    .query<{ credential: string }, []>("SELECT credential FROM team_config WHERE kind='grant'")
    .get()?.credential;
  const origin = JSON.stringify({
    revision,
    id: credentialId,
    auth: "direct",
    target: first.settings.installation,
    agent: "assistant",
    project: "demo",
    action: "status",
  });
  db.run(
    "INSERT INTO team_tasks VALUES('in',?,?, 'saved',?,'sample','COMPLETED','Approved status',unixepoch(),unixepoch())",
    [peer, crypto.randomUUID(), origin],
  );
  const read = (value: string) => rpc(value, "GetTask", { id: "saved" });
  expect(await (await read(first.credential)).text()).toContain("Approved status");
  expect((await read(second.credential)).status).toBe(403);
  await change({
    op: "grantAgents",
    agents: ["assistant", "profile:orc-assistant/assistant"],
    grant: { peer, auth: "direct", project: "demo", access: "status", credentialId },
  });
  expect(await (await read(first.credential)).text()).toContain("Approved status");
  await change({ op: "grant", grant: { ...grant, access: "message" } });
  expect((await read(first.credential)).status).toBe(403);
  await change({ op: "grant", grant });
  expect((await read(first.credential)).status).toBe(403);

  await change({ op: "deny", grant });
  expect((await read(first.credential)).status).toBe(403);
  await change({ op: "grant", grant });
  expect((await read(first.credential)).status).toBe(403);
  await change({ op: "revoke", id: credentialId });
  expect((await read(first.credential)).status).toBe(401);
  expect((await (await req(app, "GET", path)).json()).grants).toHaveLength(0);
});

test("direct credentials and connections are redacted and reject nonlocal plaintext", async () => {
  const { credential } = await mint("a2a");
  const connection = { name: "Maya", url: "http://example.com", peer, auth: "direct" };
  expect((await req(app, "POST", path, { op: "connect", connection, credential })).status).toBe(
    400,
  );
  await change({
    op: "connect",
    connection: { ...connection, url: "https://example.com" },
    credential,
  });
  expect(await (await req(app, "GET", path)).text()).not.toContain(credential);
  expect(JSON.stringify(getSqlite().query("SELECT * FROM team_config").all())).not.toContain(
    credential,
  );
});

test("a cloned installation starts without issuer, grants or credentials", async () => {
  await change({ op: "issuer" });
  const { credential, settings } = await mint("a2a");
  const member = await mint("membership");
  await change({
    op: "grant",
    grant: {
      peer,
      auth: "direct",
      credentialId: settings.tokens[0].id,
      agent: "assistant",
      project: "demo",
      access: "status",
    },
  });
  await change({
    op: "connect",
    connection: { name: "Demo", peer, url: "https://example.org", auth: "direct" },
    credential,
  });
  const card = () =>
    app.request("/a2a/agent-card.json", { headers: { Authorization: `Bearer ${credential}` } });
  expect(installationIdentity().id).toBe(settings.installation);
  expect((await card()).status).toBe(200);
  const clone = installationIdentity(settings.installation);
  expect(await (await req(app, "GET", path)).json()).toEqual({
    installation: clone.id,
    issuer: null,
    trust: null,
    connections: [],
    tokens: [],
    grants: [],
  });
  expect((await card()).status).toBe(401);
  expect((await exchange(member.credential, clone.id)).status).toBe(401);
  expect((await change({ op: "issuer" })).settings.issuer.issuer).toBe(clone.id);
});

for (const broadFirst of [true, false]) {
  test(`cross-project messaging requires explicit * (broad first ${broadFirst})`, async () => {
    const { credential, settings } = await mint("a2a");
    const base = { peer, auth: "direct", credentialId: settings.tokens[0].id, agent: "assistant" };
    const grants = [
      { ...base, project: "*", access: "full" },
      { ...base, project: "demo", access: "status" },
    ];
    for (const grant of broadFirst ? grants : grants.reverse())
      await change({ op: "grant", grant });
    for (const extra of [
      { project: "Atlas", action: "message", message: "Question" },
      { project: "*", action: "status" },
    ]) {
      const data = {
        ...extra,
        agent: "assistant",
        source: peer,
        target: settings.installation,
        sender: "assistant",
        hop: 1,
      };
      const res = await rpc(credential, "SendMessage", {
        configuration: { returnImmediately: true },
        message: { messageId: crypto.randomUUID(), role: "ROLE_USER", parts: [{ data }] },
      });
      expect(res.status).toBe(403);
    }
    expect(getSqlite().query("SELECT * FROM team_tasks").all()).toHaveLength(0);
  });
}

test("multi-agent grants are atomic, limited to selected agents and individually revocable", async () => {
  const { credential, settings } = await mint("a2a");
  const grant = {
    auth: "direct",
    peer,
    credentialId: settings.tokens[0].id,
    project: "demo",
    access: "status",
  };
  const batch = {
    op: "grantAgents",
    grant,
    agents: ["assistant", "profile:orc-assistant/assistant"],
  };
  for (const body of [
    { ...batch, agents: [] },
    { ...batch, agents: ["assistant", "assistant"] },
    { ...batch, agents: ["assistant", "missing"] },
    { ...batch, grant: { ...grant, project: "*", access: "full" } },
  ])
    expect((await req(app, "POST", path, body)).status).toBe(400);
  expect((await (await req(app, "GET", path)).json()).grants).toHaveLength(0);
  const result = await change(batch);
  expect(result.settings.grants).toHaveLength(2);
  const card = async () => {
    const response = await app.request("/a2a/agent-card.json", {
      headers: { Authorization: `Bearer ${credential}` },
    });
    expect(response.status).toBe(200);
    const data = (await response.json()) as { skills: { name: string }[] };
    return data.skills.map((entry) => entry.name);
  };
  expect(await card()).toEqual(batch.agents);
  await change({ op: "deny", grant: { ...grant, agent: "assistant" } });
  expect(await card()).toEqual(batch.agents.slice(1));
});

test("side sessions cannot delegate even with the same Assistant identity", async () => {
  const { credential } = await mint("a2a");
  await change({
    op: "connect",
    connection: { name: "Demo", peer, url: "https://example.org", auth: "direct" },
    credential,
  });
  const primary = currentAssistant();
  const side = { ...primary, id: crypto.randomUUID(), assistant: { id: "assistant" } };
  new ChatStore(getSqlite()).save(side);
  expect(teamTool(side.id)).toBeUndefined();
  const ask = teamTool(primary.id);
  expect(ask).toBeDefined();
  if (!ask) throw new Error("Private tool missing");
  await expect(
    ask(
      { agent: "team", action: "status", peer: "Demo", project: "Atlas" },
      new AbortController().signal,
    ),
  ).rejects.toThrow("turn");
});
