import { afterEach, beforeEach, expect, test } from "bun:test";
import { listBackgroundJobs } from "@orc/core/background-jobs";
import type { Monitor } from "@orc/core/monitors";
import { ChatStore } from "@orc/db/chat";
import { getSqlite } from "@orc/db/client";
import { SessionMessageStore } from "@orc/db/session-messages";
import { checkMonitors } from "../monitors.js";
import { setupTestApp, teardownTestApp } from "./helpers.js";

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
        permissionMode: "default",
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
afterEach(() => {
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

async function watch(source: object) {
  const { monitor } = await run<{ monitor: Monitor }>("monitor_create", { source });
  expect(monitor).toMatchObject({
    session_id: owner,
    project_id: "p1",
    source,
    state: "active",
    delivery: "notify",
  });
  const { id } = monitor;
  expect(await run("monitor_get", { id })).toMatchObject({ monitor: { id, state: "active" } });
  expect(await run("monitor_list", {})).toMatchObject({ monitors: [{ id }] });
  for (const [name, args] of [
    ["monitor_create", { session_id: owner, source }],
    ["monitor_list", { session_id: owner }],
    ["monitor_get", { id }],
    ["monitor_stop", { id }],
  ] as const) {
    const denial = await invoke(other, name, args);
    expect(denial.isError).toBe(true);
    expect(denial.content[0]?.text).toContain("owner or an ancestor");
  }
  expect(await run("monitor_get", { id })).toMatchObject({ monitor: { id, state: "active" } });
  expect(await run("monitor_stop", { id })).toMatchObject({ monitor: { id, state: "stopped" } });
  expect(await run("monitor_get", { id })).toMatchObject({ monitor: { id, state: "stopped" } });
}

test("a bound agent discovers watches and links a PR through MCP before managing its watch", async () => {
  const search = await call(owner, "tool_search", { query: "monitor" });
  for (const name of ["monitor_create", "monitor_get", "monitor_list", "monitor_stop"]) {
    expect(search.content[0]?.text).toContain(name);
  }
  const target = { kind: "github_pr", url: "https://github.com/sample/repo/pull/123" };
  expect((await invoke(owner, "monitor_create", { source: target })).isError).toBe(true);
  expect(await run("session_associate", { target })).toMatchObject({ action: "attach", target });
  expect(
    (await invoke(owner, "monitor_create", { source: target, interval_secs: 10 })).isError,
  ).toBe(true);
  expect(
    (await invoke(other, "session_associate", { session_id: owner, action: "detach", target }))
      .isError,
  ).toBe(true);
  await watch(target);
});

function shellInput() {
  const cwd = process.env.ORC_HOME;
  if (!cwd) throw new Error("Missing test home");
  return { cwd, command: "echo build-complete", label: "Build fixture" };
}

async function finished(id: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const status = await run<{ status: string }>("shell_status", { job_id: id, logs: false });
    if (status.status !== "running" || Date.now() > deadline) return status;
    await Bun.sleep(25);
  }
}

test("a bound agent watches a real detached build through MCP and another session cannot adopt it", async () => {
  const { cwd, command, label } = shellInput();
  const job = await run<{ id: string }>("shell_run", { command, cwd, label });
  const source = { kind: "background_job", job_id: job.id };
  let id: string;
  try {
    expect(job).toMatchObject({ session_id: owner, project_id: "p1", label });
    expect(job).not.toHaveProperty("monitor");
    expect(
      (await invoke(owner, "monitor_create", { source: { ...source, command } })).isError,
    ).toBe(true);
    await watch(source);
    expect((await invoke(other, "monitor_create", { source })).isError).toBe(true);
    const { monitor } = await run<{ monitor: Monitor }>("monitor_create", { source });
    id = monitor.id;
    expect(monitor.state).toBe("active");
  } finally {
    expect(await finished(job.id)).toMatchObject({ status: "completed", exit_code: 0, label });
  }
  await checkMonitors();
  await checkMonitors();
  const summary = `Command ${job.id} completed (exit 0)`;
  expect(await run("monitor_get", { id })).toMatchObject({
    monitor: { id, label, state: "fired", last_event: summary },
  });
  expect(getSqlite().query("SELECT body FROM notifications WHERE source_id=?").all(id)).toEqual([
    { body: summary },
  ]);
}, 10000);

for (const exit of [0, 1]) {
  test(`shell_run queue delivers exit ${exit} once for a normal bound agent`, async () => {
    const input = shellInput();
    const job = await run<{ id: string; monitor: Monitor }>("shell_run", {
      ...input,
      command: `echo fixture-result-${exit} && exit ${exit}`,
      monitor: "queue",
    });
    const status = exit === 0 ? "completed" : "failed";
    expect(await finished(job.id)).toMatchObject({ status, exit_code: exit });
    const output = { job_id: job.id, logs: true, tail_lines: 5 };
    const details = await run<{ log_tail: string }>("shell_status", output);
    expect(details).toMatchObject({ status, exit_code: exit });
    expect(details.log_tail).toContain(`fixture-result-${exit}`);
    const unrelated = await invoke(other, "shell_status", output);
    expect(JSON.parse(unrelated.content[0]?.text ?? "{}").log_tail).toContain(
      `fixture-result-${exit}`,
    );
    expect(job.monitor).toMatchObject({
      state: "active",
      label: input.label,
      session_id: owner,
      delivery: "queue",
      interval_secs: 10,
      max_checks: 8641,
      source: { kind: "background_job", job_id: job.id },
    });
    await checkMonitors();
    await checkMonitors();
    expect(listBackgroundJobs()).toHaveLength(1);
    const messages = new SessionMessageStore(getSqlite()).list(owner);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body).toStartWith(`Command ${job.id} ${status} (exit ${exit})`);
    expect(messages[0]?.body).toContain(`shell_status with job_id ${job.id}`);
    expect(messages[0]?.body).not.toContain("fixture-result-");
    expect(await run("monitor_get", { id: job.monitor.id })).toMatchObject({
      monitor: { state: "fired" },
    });
  }, 10000);
}

test("monitored launch rejects missing owners and Assistant queue delivery before execution, then allows notify", async () => {
  const input = { ...shellInput(), monitor: "queue" };
  expect((await invoke(crypto.randomUUID(), "shell_run", input)).isError).toBe(true);
  const db = getSqlite();
  const chats = new ChatStore(db);
  const main = chats.get(owner);
  if (!main) throw new Error("Missing test thread");
  chats.save({ ...main, assistant: { id: "assistant" } });
  const denial = await invoke(owner, "shell_run", input);
  expect(denial.isError).toBe(true);
  expect(denial.content[0]?.text).toContain("Use notify");
  expect(listBackgroundJobs()).toHaveLength(0);
  const job = await run<{ id: string; monitor: Monitor }>("shell_run", {
    ...input,
    monitor: "notify",
  });
  expect(await finished(job.id)).toMatchObject({ status: "completed" });
  await checkMonitors();
  expect(new SessionMessageStore(db).list(owner)).toHaveLength(0);
  expect(
    db.query("SELECT body FROM notifications WHERE source_id=?").all(job.monitor.id),
  ).toHaveLength(1);
}, 10000);

test("a rejected watch registration returns the launched job and never retries the command", async () => {
  getSqlite().exec(
    "CREATE TEMP TRIGGER reject_watch BEFORE INSERT ON monitors BEGIN SELECT RAISE(ABORT,'unavailable'); END",
  );
  const job = await run<{ id: string; monitor_error: string }>("shell_run", {
    ...shellInput(),
    monitor: "notify",
  });
  expect(await finished(job.id)).toMatchObject({ status: "completed" });
  expect(job).toMatchObject({ monitor: null });
  expect(job.monitor_error).toContain(`Job ${job.id} started. Do not rerun`);
  expect(job.monitor_error).not.toContain("unavailable");
  expect(listBackgroundJobs()).toHaveLength(1);
}, 10000);
