import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  commandLogRoot,
  getBackgroundJob,
  listBackgroundJobs,
  readBackgroundJobLog,
  retireCommandLog,
  startBackgroundJob,
  terminateManagedCommand,
} from "@orcai/core/background-jobs";
import type { Monitor } from "@orcai/core/monitors";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { SessionMessageStore } from "@orcai/db/session-messages";
import { checkMonitors, interruptMonitors } from "../monitors.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
let originalFetch: typeof fetch;
const owner = crypto.randomUUID();
const other = crypto.randomUUID();

beforeEach(() => {
  app = setupTestApp();
  originalFetch = globalThis.fetch;
  const db = getSqlite();
  db.run("INSERT INTO projects(id,name) VALUES('p1','sample')");
  const chats = new ChatStore(db);
  for (const id of [owner, other]) {
    chats.save({
      id,
      title: "Build session",
      cwd: process.cwd(),
      projectId: "p1",
      host: null,
      backend: "opencode",
      runtimeId: `ses_${id}`,
      sourceId: null,
      config: {
        agent: "opencode",
        model: "",
        models: [],
        permissionMode: "bypassPermissions",
        sendWhileRunning: "queue",
        autoApprove: false,
        mcp: "orc",
        system: "",
        agentOptions: {},
      },
      messages: [],
      updatedAt: Date.now(),
    });
  }
  // Keep the MCP server's authenticated daemon requests in the same isolated app.
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input));
    if (!path.pathname.startsWith("/api/")) throw new Error("Unexpected external request");
    return app.request(path.pathname + path.search, init);
  }) as typeof fetch;
});
afterEach(async () => {
  await interruptMonitors();
  globalThis.fetch = originalFetch;
  teardownTestApp();
});

async function call(session: string, name: string, args: object) {
  const response = await app.request(`/mcp?session=${session}&project=sample`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${process.env.ORC_API_SECRET}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(response.status).toBe(200);
  const raw = await response.text();
  const payload = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  expect(payload.error).toBeUndefined();
  return payload.result as { content: { text: string }[]; isError?: boolean };
}
const invoke = (session: string, name: string, args: object) =>
  call(session, "tool_invoke", { name, arguments: args });
async function run<T>(name: string, args: object) {
  const result = await invoke(owner, name, args);
  const text = result.content[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text) as T;
}

test("a bound agent discovers watches and links a PR through MCP before managing its watch", async () => {
  const search = await call(owner, "tool_search", { query: "monitor" });
  for (const name of ["monitor_create", "monitor_status", "monitor_stop"]) {
    expect(search.content[0]?.text).toContain(name);
  }
  const target = { kind: "github_pr", url: "https://github.com/sample/repo/pull/123" };
  expect(
    (
      await invoke(owner, "monitor_create", {
        type: "github_pr",
        url: target.url,
        timeout_secs: 90,
      })
    ).isError,
  ).toBe(true);
  expect(await run("session_associate", { target })).toMatchObject({ action: "attach", target });
  expect(await run("monitor_status", {})).toMatchObject({ monitors: [] });
  expect(
    (
      await invoke(owner, "monitor_create", {
        type: "github_pr",
        url: target.url,
        timeout_secs: 90,
        interval_secs: 10,
      })
    ).isError,
  ).toBe(true);
  expect(
    (await invoke(other, "session_associate", { session_id: owner, action: "detach", target }))
      .isError,
  ).toBe(true);
  const { monitor } = await run<{ monitor: Monitor }>("monitor_create", {
    type: "github_pr",
    url: target.url,
    timeout_secs: 90,
  });
  expect(await run("monitor_status", {})).toMatchObject({ monitors: [{ id: monitor.id }] });
  for (const name of ["monitor_stop", "monitor_status"])
    expect((await invoke(other, name, { id: monitor.id })).isError).toBe(true);
  expect(await run("monitor_stop", { id: monitor.id })).toMatchObject({
    monitor: { state: "stopped" },
  });
});

test("MCP keeps checks waits separate from command options and persistent agent wakes", async () => {
  const target = { kind: "github_pr", url: "https://github.com/sample/repo/pull/123" };
  await run("session_associate", { target });
  const args = {
    type: target.kind,
    url: target.url,
    wait_for: "checks",
    timeout_secs: 90,
    delivery: "queue",
  };
  for (const extra of [{ events: ["review"] }, { label: "build" }, { match: ["ready"] }]) {
    expect((await invoke(owner, "monitor_create", { ...args, ...extra })).isError).toBe(true);
  }
  const chats = new ChatStore(getSqlite());
  const main = chats.get(owner);
  if (!main) throw new Error("Missing test thread");
  chats.save({ ...main, assistant: { id: "assistant" } });
  const result = await invoke(owner, "monitor_create", args);
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain("Use notify");
  expect(new MonitorStore(getSqlite()).list(owner)).toHaveLength(0);
});

async function launch(command: string, options: object = {}) {
  const { monitor } = await run<{ monitor: Monitor }>("monitor_create", {
    type: "command",
    command,
    timeout_secs: 20,
    ...options,
  });
  return monitor.id;
}
type Details = {
  monitor: Monitor;
  command: { status: string; log_tail: string; exit_code: number | null };
};
async function inspect(id: string) {
  return run<Details>("monitor_status", { id });
}
async function until(id: string, condition: (d: Details) => boolean) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const d = await inspect(id);
    if (condition(d)) return d;
    await Bun.sleep(50);
  }
  throw new Error(`Monitor did not reach expected state: ${(await inspect(id)).monitor.state}`);
}

test("a managed exit cannot precede its final output", async () => {
  const root = commandLogRoot();
  const id = "finaloutput1";
  startBackgroundJob({ command: "echo final-output", cwd: process.cwd() }, root, id);
  try {
    // Hold the event loop until the shell has exited but pipe callbacks have not run.
    const marker = join(root, id, "exit.json");
    const shellDeadline = Date.now() + 15000;
    while (!existsSync(marker) && Date.now() < shellDeadline) Bun.sleepSync(5);
    expect(existsSync(marker)).toBe(true);
    // Pipe callbacks only get to run now. Shell launch time is independent of draining.
    const deadline = Date.now() + 3000;
    while (getBackgroundJob(id, root)?.status === "running" && Date.now() < deadline)
      await Bun.sleep(10);
    expect(getBackgroundJob(id, root)?.status).toBe("completed");
    expect(readBackgroundJobLog(id, {}, root).text).toContain("final-output");
  } finally {
    await terminateManagedCommand(id);
  }
}, 20000);

for (const exit of [0, 1])
  test(`monitor_create queues exit ${exit} once and scopes logs to owner`, async () => {
    const id = await launch(`echo fixture-${exit} && exit ${exit}`);
    const details = await until(id, (d) => d.command.status !== "running");
    expect(details.command.exit_code).toBe(exit);
    expect(details.command.log_tail).toContain(`fixture-${exit}`);
    expect((await invoke(other, "monitor_status", { id })).isError).toBe(true);
    await checkMonitors();
    await checkMonitors();
    expect((await inspect(id)).monitor.state).toBe("fired");
    const queued = new SessionMessageStore(getSqlite()).queued(owner);
    expect(queued).toHaveLength(1);
    expect(queued[0]?.body).toContain(`exit ${exit}`);
  }, 15000);

const slow =
  process.platform === "win32" ? "echo ready & ping -n 25 127.0.0.1 >nul" : "echo ready; sleep 25";
test("independent stop and restart terminate owned trees and retain logs", async () => {
  const first = await launch(slow, { match: ["ready"] });
  const second = await launch(slow);
  await until(first, (d) => d.command.log_tail.includes("ready"));
  await checkMonitors();
  expect((await inspect(first)).monitor.last_event).toContain("matched");
  await run("monitor_stop", { id: first });
  expect((await inspect(first)).monitor.state).toBe("stopped");
  expect((await inspect(second)).command.status).toBe("running");
  await interruptMonitors();
  expect((await inspect(second)).monitor.state).toBe("interrupted");
  expect((await inspect(second)).command.status).not.toBe("running");
  expect((await inspect(first)).command.log_tail).toContain("ready");
  expect(new SessionMessageStore(getSqlite()).queued(owner)).toHaveLength(0);
}, 15000);
test("timeout ends execution without a scheduler tick", async () => {
  const id = await launch(slow, { timeout_secs: 2 });
  expect((await until(id, (d) => d.monitor.state === "expired")).command.status).not.toBe(
    "running",
  );
  await checkMonitors();
  expect(new SessionMessageStore(getSqlite()).queued(owner)).toHaveLength(1);
}, 12000);
test("invalid launch, missing timeout, unrelated session and Assistant queue fail before execution", async () => {
  const input = { type: "command", command: "echo test", timeout_secs: 10 };
  expect(
    (await invoke(owner, "monitor_create", { type: "command", command: input.command })).isError,
  ).toBe(true);
  expect((await invoke(other, "monitor_create", { ...input, session_id: owner })).isError).toBe(
    true,
  );
  const chats = new ChatStore(getSqlite());
  const main = chats.get(owner);
  if (!main) throw new Error("Missing test thread");
  chats.save({ ...main, config: { ...main.config, permissionMode: "default" } });
  expect((await invoke(owner, "monitor_create", input)).isError).toBe(true);
  chats.save({ ...main, assistant: { id: "assistant" } });
  expect((await invoke(owner, "monitor_create", { ...input, delivery: "queue" })).isError).toBe(
    true,
  );
  expect(listBackgroundJobs({}, commandLogRoot())).toHaveLength(0);
  const id = await launch(input.command);
  expect((await inspect(id)).monitor.delivery).toBe("notify");
});

test("a command completed before its deadline wins even before the first poll", async () => {
  const id = await launch("echo done", { timeout_secs: 2 });
  const result = await until(id, (d) => d.monitor.state !== "active");
  expect(result.monitor.state).toBe("fired");
  await checkMonitors();
  expect(new SessionMessageStore(getSqlite()).queued(owner)[0]?.body).toContain("completed");
}, 12000);

test("authenticated limits rotate live command output and retire both generations", async () => {
  const home = process.env.ORC_HOME;
  if (!home) throw new Error("Expected isolated test home");
  for (const patch of [
    { monitor_log_limit_mb: 0 },
    { monitor_event_limit: 0 },
    { monitor_retention_days: 3651 },
  ]) {
    expect((await req(app, "PATCH", "/settings", patch)).status).toBe(400);
  }
  const preferences = {
    monitor_log_limit_mb: 1,
    monitor_event_limit: 2,
    monitor_retention_days: 1,
  };
  expect((await req(app, "PATCH", "/settings", preferences)).status).toBe(200);
  expect(await (await req(app, "GET", "/settings")).json()).toMatchObject(preferences);
  writeFileSync(
    join(home, "output.ts"),
    // Wait for the pipe write so stderr cannot overtake buffered stdout on POSIX.
    `await new Promise((resolve, reject) => {
   process.stdout.write("start"+"a".repeat(2*1024*1024-12)+"before!", err => err ? reject(err) : resolve());
 });
 console.error("after!");
 const deadline=Date.now()+7000;
 while(!await Bun.file("release").exists() && Date.now()<deadline)await Bun.sleep(25);
 console.log("done");`,
  );
  const id = await launch("bun output.ts", { cwd: home, delivery: "notify" });
  const details = await until(id, (d) => d.command.log_tail.includes("after!"));
  expect(details.command.status).toBe("running");
  expect(details.command.log_tail).toContain("before!after!");
  expect(details.command.log_tail).not.toContain("start");
  if (details.monitor.source.kind !== "command") throw new Error("Expected command");
  const directory = join(commandLogRoot(), details.monitor.source.job_id);
  const bytes = () =>
    statSync(join(directory, "output.log")).size + statSync(join(directory, "output.log.1")).size;
  expect(bytes()).toBeLessThanOrEqual(1024 * 1024);
  writeFileSync(join(home, "release"), "");
  const done = await until(id, (d) => d.command.status === "completed");
  expect(done.command.log_tail).toContain("done");
  await checkMonitors();
  expect(bytes()).toBeLessThanOrEqual(1024 * 1024);
  const store = new MonitorStore(getSqlite(), () => Math.floor(Date.now() / 1000) + 2 * 86400);
  expect(store.prune(retireCommandLog, 1).removed).toBe(1);
  expect(existsSync(directory)).toBe(false);
}, 15000);
