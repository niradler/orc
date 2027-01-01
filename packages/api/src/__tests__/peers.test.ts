import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { resetConfig } from "@orcai/core/config";
import { getSqlite } from "@orcai/db/client";
import { z } from "zod";
import { TokenSigner } from "../lib/signed-token.js";
import { actAsPeer, endWithPeer, refusePassOn } from "../peers/access.js";
import { acceptWayBack } from "../peers/links.js";
import { portProxy } from "../port-proxy/manager.js";
import { saveAssistantState } from "../sessions/assistant.js";
import { mintSessionSync } from "../sessions/sync-grants.js";
import { outgoing } from "../team/access.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
beforeEach(() => {
  app = setupTestApp();
  const db = getSqlite();
  db.run(
    "INSERT INTO projects(id,name) VALUES('shop','Shop'),('home','Home'),('mind','Private'),('helper','Private helper')",
  );
  db.run(
    "INSERT INTO tasks(id,project_id,title,author) VALUES('t-shop','shop','Fix login','me'),('t-home','home','Secret plan','me'),('t-mind','mind','Diary','me'),('t-helper','helper','Notes','me')",
  );
  saveAssistantState({ project_id: "mind" });
  saveAssistantState({ project_id: "helper" }, "partner");
});
afterEach(teardownTestApp);

const other = "0b0b0b0b-1111-4222-8333-444444444444";
const secret = "s".repeat(43);
const call = (path: string, token?: string, init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer orc_peer_${other}.${token}` } : {}),
    },
  });
const newCode = async () => (await (await req(app, "POST", "/peers/code")).json()).code as string;
const tryCode = (code: string) =>
  call("/peer/pair", undefined, {
    method: "POST",
    body: JSON.stringify({ id: other, name: "Lab", code, token: secret, url: null }),
  });
async function connect(change?: unknown) {
  const { token } = (await (await tryCode(await newCode())).json()) as { token: string };
  if (change) expect((await req(app, "PATCH", `/peers/${other}`, change)).status).toBe(200);
  return token;
}

test("a code works once, and a wrong, used or expired one reads the same", async () => {
  const code = await newCode();
  const wrong = await tryCode(code === "00000000" ? "00000001" : "00000000");
  expect(wrong.status).toBe(403);
  const message = await wrong.text();
  expect((await tryCode(code)).status).toBe(200);
  const used = await tryCode(code);
  expect([used.status, await used.text()]).toEqual([403, message]);
  await req(app, "DELETE", `/peers/${other}`);

  const late = await newCode();
  getSqlite().run("UPDATE team_config SET data=json_set(data,'$.expires',1) WHERE kind='pair'");
  const expired = await tryCode(late);
  expect([expired.status, await expired.text()]).toEqual([403, message]);
});

test("five wrong guesses burn the code", async () => {
  const code = await newCode();
  const wrong = code === "00000000" ? "00000001" : "00000000";
  for (let i = 0; i < 5; i++) expect((await tryCode(wrong)).status).toBe(403);
  expect((await tryCode(code)).status).toBe(403);
});

test("off shows nothing, chosen shows only the choice, and the private project never shows", async () => {
  const token = await connect();
  const me = async () => (await call("/peer/me", token)).json() as Promise<{ projects: unknown[] }>;
  expect((await me()).projects).toEqual([]);
  expect((await call("/peer/tasks/t-shop", token)).status).toBe(404);

  await req(app, "PATCH", `/peers/${other}`, { access: "chosen", projects: ["shop"] });
  expect((await me()).projects).toEqual([{ id: "shop", name: "Shop" }]);
  expect((await call("/peer/tasks/t-shop", token)).status).toBe(200);
  for (const hidden of ["t-home", "t-mind", "t-helper", "missing"]) {
    const answer = await call(`/peer/tasks/${hidden}`, token);
    expect([answer.status, await answer.text()]).toEqual([
      404,
      expect.stringContaining(`Task not found: ${hidden}`),
    ]);
  }
  expect((await call("/api/projects", token)).status).toBe(403);
  for (const hidden of ["mind", "helper"])
    expect((await req(app, "PATCH", `/peers/${other}`, { projects: [hidden] })).status).toBe(400);
  expect(await (await req(app, "GET", "/peers")).text()).not.toContain("Private");

  await req(app, "PATCH", `/peers/${other}`, { access: "everything" });
  expect(JSON.stringify(await me())).not.toContain("Private");
  expect((await call("/peer/projects/mind/tasks", token)).status).toBe(404);
  expect((await call("/api/projects", token)).status).toBe(200);
});

test("everything cannot change access or reach further ORCs", async () => {
  const token = await connect({ access: "everything" });
  for (const path of ["/api/peers", "/api/remote-hosts", "/api/settings/team", "/api/%70eers"])
    expect((await call(path, token)).status).not.toBe(200);
  const send = await call("/api/sessions/live/any/send-to", token, {
    method: "POST",
    body: JSON.stringify({ remote_host: crypto.randomUUID(), project: "shop" }),
  });
  expect([send.status, await send.text()]).toEqual([403, expect.stringContaining("further ORCs")]);
  expect(() => actAsPeer(other, refusePassOn)).toThrow("further ORCs");
  await expect(actAsPeer(other, () => outgoing("anyone"))).rejects.toThrow("further ORCs");
});

test("connections are the owner's: no agent session, no missing API secret", async () => {
  const agent = await req(app, "POST", "/peers/code", undefined, { "X-ORC-Session": "x" });
  expect(agent.status).toBe(403);
  const token = await connect({ access: "everything" });
  delete process.env.ORC_API_SECRET;
  resetConfig();
  expect((await call("/peer/me", token)).status).not.toBe(200);
});

test("everything cannot walk off with a webhook secret or open the agent door", async () => {
  const token = await connect({ access: "everything" });
  const { needs_reentry: _, ...bundle } = (await (
    await req(app, "POST", "/export", { project: "shop" })
  ).json()) as Record<string, unknown>;
  const hook = { name: "h", provider: "generic", events: [], actions: [], enabled: false };
  const post = (path: string, body: unknown) =>
    call(path, token, { method: "POST", body: JSON.stringify(body) });
  const withHook = { ...bundle, needs_reentry: [], webhooks: [{ ...hook, subscriptions: [] }] };
  expect((await post("/api/import", withHook)).status).toBe(403);
  expect(getSqlite().query("SELECT 1 FROM webhooks").all()).toEqual([]);
  expect((await req(app, "POST", "/import?overwrite=true", withHook)).status).toBe(200);
  const made = { name: "x", provider: "generic", project_id: "shop", events: ["a"] };
  expect((await post("/api/webhooks", made)).status).toBe(403);
  expect((await post("/api/mcp", {})).status).toBe(403);
});

test("disconnect ends access at once and a credential is never readable", async () => {
  const token = await connect({ access: "everything" });
  const stored = JSON.stringify(getSqlite().query("SELECT * FROM team_config").all());
  const audit = JSON.stringify(getSqlite().query("SELECT * FROM audit_log").all());
  const listed = await (await req(app, "GET", "/peers")).text();
  for (const value of [token, secret])
    for (const place of [stored, audit, listed]) expect(place).not.toContain(value);
  await req(app, "DELETE", `/peers/${other}`);
  expect((await call("/peer/me", token)).status).toBe(401);
});

test("a way back is believed only from a port that proves itself, and the impostor gets no credential", async () => {
  const header = `Bearer orc_peer_${other}.${await connect({ access: "chosen" })}`;
  const seen: string[] = [];
  let honest = false;
  const spy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      seen.push(JSON.stringify([...request.headers]));
      const nonce = new URL(request.url).searchParams.get("nonce") ?? "";
      const key = honest ? createHash("sha256").update(secret).digest("hex") : "guess";
      return Response.json({ proof: createHmac("sha256", key).update(nonce).digest("hex") });
    },
  });
  try {
    expect(await acceptWayBack(header, spy.port ?? 0)).toBe(false);
    const status = await (await req(app, "GET", `/peers/${other}/status`)).json();
    expect(status.online).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join()).not.toContain("orc_peer_");
    honest = true;
    expect(await acceptWayBack(header, spy.port ?? 0)).toBe(true);
    setSystemTime(new Date(Date.now() + 6000));
    honest = false;
    const before = seen.length;
    expect((await (await req(app, "GET", `/peers/${other}/status`)).json()).online).toBe(false);
    expect(seen.length).toBe(before + 1);
    expect(seen.join()).not.toContain("orc_peer_");
    honest = true;
    expect(await acceptWayBack(header, spy.port ?? 0)).toBe(true);
    const asked = seen.length;
    await req(app, "DELETE", `/peers/${other}`);
    await connect({ access: "chosen" });
    await req(app, "GET", `/peers/${other}/status`);
    expect(seen.slice(asked).join()).not.toContain("/peer/me");
    expect((await (await req(app, "GET", `/peers/${other}/status`)).json()).online).toBe(false);
  } finally {
    setSystemTime();
    spy.stop(true);
  }
});

test("everything cannot mint a link that would outlast the connection", () => {
  const claims = new TokenSigner(z.object({ expires: z.number() }), 500);
  for (const mint of [
    () => claims.sign({ expires: 1 }),
    () => mintSessionSync("http://localhost"),
    () => portProxy.grant("x", { key: "x", expiresAt: 1 }),
  ])
    expect(() => actAsPeer<unknown>(other, mint)).toThrow("outlast its connection");
});

test("a stream that opens while access is being taken away ends at once", async () => {
  await connect({ access: "everything" });
  const endless = () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
  const before = endWithPeer(other, endless()).text();
  await req(app, "PATCH", `/peers/${other}`, { access: "off" });
  await expect(before).rejects.toThrow();
  await expect(endWithPeer(other, endless()).text()).rejects.toThrow();
});
