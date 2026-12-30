import { expect, test } from "bun:test";
import { resolve } from "node:path";

const runScript = (script: string) => {
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15_000,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
};

test("Claude emits observed runtime model from assistant messages and ignores <synthetic>", () => {
  const script = `
import { mock } from "bun:test";
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: () => {
    const stream = (async function* () {
      yield { type: "system", subtype: "init", session_id: "m-1", model: "claude-opus-4-6" };
      yield { type:"rate_limit_event", session_id:"m-1", rate_limit_info:{status:"allowed", isUsingOverage:true, resetsAt:1900000000} };
      yield { type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: "ignored" }] } };
      yield { type: "assistant", message: { model: "qwen4-max", content: [{ type: "text", text: "Hello from Qwen" }] } };
      yield { type: "result", subtype: "success", session_id: "m-1", is_error: false, usage: { output_tokens: 10 }, duration_ms: 42 };
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: async () => stream.return() };
  },
}));
const { loadConfig } = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const {createTestDb,getSqlite}=await import("@orcai/db/client");
createTestDb();
const config = loadConfig();
loadConfig({ rules: { ...config.rules, enabled: false }, preferences: {} });
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const { createBackend } = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({ cwd: process.cwd(), orcMcp: false, executionHost: null });
try {
  await session.send("hi");
  const events = [];
  for await (const event of session.events()) events.push(event);
  console.log("LIMIT:"+JSON.stringify(getSqlite().query("SELECT state,resets_at FROM claude_limit_changes WHERE runtime_id=?").get("m-1")));
  console.log("OUT:" + JSON.stringify(events));
} finally { await session.close(); }
`;
  const res = runScript(script);
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain('LIMIT:{"state":"extra_usage","resets_at":1900000000}');
  const line = res.stdout.split("\n").find((l) => l.startsWith("OUT:"));
  const events = JSON.parse((line ?? "OUT:[]").slice(4)) as {
    type: string;
    data: unknown;
  }[];
  const models = events.filter((e) => e.type === "model").map((e) => e.data);
  expect(models).toEqual(["claude-opus-4-6", "qwen4-max"]);
  const result = events.find((e) => e.type === "result")?.data as { model?: string };
  expect(result?.model).toBe("qwen4-max");
});

test("One-shot Claude holds turn completion while local_bash background task is in flight and emits background_task updates", () => {
  const script = `
import { mock } from "bun:test";
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: () => {
    const stream = (async function* () {
      yield { type: "system", subtype: "init", session_id: "bg-1", model: "claude-sonnet-4-6" };
      yield {
        type: "assistant",
        message: {
          model: "claude-sonnet-4-6",
          content: [
            { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "bun run ci:pr", description: "Run PR validation gate", run_in_background: true } },
          ],
        },
      };
      yield { type: "system", subtype: "task_started", task_id: "bash-99", tool_use_id: "tu-bash", description: "Run PR validation gate", task_type: "local_bash" };
      yield { type: "result", subtype: "success", session_id: "bg-1", is_error: false, usage: { output_tokens: 5 }, duration_ms: 100 };
      await Bun.sleep(60);
      yield { type: "system", subtype: "task_notification", task_id: "bash-99", status: "completed", output_file: "/tmp/out.log", summary: "All checks passed" };
      yield { type: "assistant", message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "PR gate passed." }] } };
      yield { type: "result", subtype: "success", session_id: "bg-1", is_error: false, usage: { output_tokens: 8 }, duration_ms: 4500 };
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: async () => stream.return() };
  },
}));
const { loadConfig } = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({ rules: { ...config.rules, enabled: false }, preferences: {} });
const sdk=await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
sdk.setClaudeSteerContinuationGraceMs(10);
const { createBackend } = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({ cwd: process.cwd(), orcMcp: false, executionHost: null });
try {
  await session.send("validate");
  const events = [];
  for await (const event of session.events()) events.push(event);
  console.log("OUT:" + JSON.stringify(events));
} finally { await session.close(); }
`;
  const res = runScript(script);
  expect(res.exitCode).toBe(0);
  const line = res.stdout.split("\n").find((l) => l.startsWith("OUT:"));
  const events = JSON.parse((line ?? "OUT:[]").slice(4)) as {
    type: string;
    data: Record<string, unknown>;
  }[];
  const bgEvents = events.filter((e) => e.type === "background_task");
  expect(bgEvents).toHaveLength(2);
  expect(bgEvents[0]?.data).toMatchObject({
    id: "bash-99",
    kind: "shell",
    description: "Run PR validation gate",
    command: "bun run ci:pr",
    status: "running",
  });
  expect(bgEvents[1]?.data).toMatchObject({
    id: "bash-99",
    status: "completed",
    summary: "All checks passed",
  });
  const results = events.filter((e) => e.type === "result");
  expect(results).toHaveLength(1);
  expect(results[0]?.data.durationMs).toBe(4500);
  const texts = events.filter((e) => e.type === "text").map((e) => e.data as unknown);
  expect(texts).toEqual(["PR gate passed."]);
});

test.each(["throw", "eof"])(
  "resident Claude reuses the query and reports work lost on %s",
  (exit) => {
    const script = `
import { mock } from "bun:test";
let queryCount = 0;
let activeHandle = null;
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: ({ prompt, options }) => {
    queryCount++;
    const out = [];
    let wake = null;
    let ended = false;
    const handle = {
      emit: (m) => { out.push(m); wake?.(); wake = null; },
      crash: (errText) => { options.stderr?.(errText); ended = true; wake?.(); wake = null; },
      finish: () => { ended = true; wake?.(); wake = null; },
    };
    activeHandle = handle;
    options.abortController?.signal.addEventListener("abort", () => handle.finish(), { once: true });
    const iter = prompt[Symbol.asyncIterator]();
    (async () => {
      let turnNo = 0;
      while (true) {
        const next = await iter.next();
        if (next.done) break;
        turnNo++;
        if (turnNo === 1) {
          handle.emit({ type: "system", subtype: "init", session_id: "res-1", model: "qwen4-max" });
          handle.emit({ type: "assistant", message: { model: "qwen4-max", content: [{ type: "text", text: "turn1:" + next.value.message.content }] } });
          handle.emit({ type: "result", subtype: "success", session_id: "res-1", is_error: false, usage: { output_tokens: 4 }, duration_ms: 10 });
        } else {
          handle.emit({ type: "assistant", message: { model: "qwen4-max", content: [{ type: "text", text: "turn2:" + next.value.message.content }] } });
          handle.emit({ type: "result", subtype: "success", session_id: "res-1", is_error: false, usage: { output_tokens: 4 }, duration_ms: 12 });
        }
      }
      handle.finish();
    })().catch(() => {});
    const stream = (async function* () {
      while (true) {
        while (out.length > 0) yield out.shift();
        if (ended) { if (${JSON.stringify(exit)} === "throw") throw Error("process exited"); return; }
        await new Promise((r) => { wake = r; });
      }
    })();
    return {
      [Symbol.asyncIterator]: () => stream,
      return: async () => { handle.finish(); await stream.return(); return { value: undefined, done: true }; },
    };
  },
}));
const { loadConfig } = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({ rules: { ...config.rules, enabled: false }, preferences: {} });
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const { createBackend } = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({ cwd: process.cwd(), orcMcp: false, executionHost: null, resident: true });
const exits = [];
session.onUnexpectedExit?.((info) => exits.push(info));
try {
  await session.send("first");
  const e1 = [];
  for await (const ev of session.events()) e1.push(ev);
  const aliveAfterTurn1 = session.alive();
  const canStopIdle = session.canStopRuntime?.();

  await session.send("second");
  const e2 = [];
  for await (const ev of session.events()) e2.push(ev);

  // Start a background task while resident & idle, verify canStopRuntime veto, then crash.
  activeHandle.emit({ type: "system", subtype: "task_started", task_id: "bg-live", description: "long gate", task_type: "local_bash" });
  await Bun.sleep(20);
  const canStopDuringBg = session.canStopRuntime?.();
  activeHandle.crash("fatal: OOM killed");
  await Bun.sleep(30);

  console.log("OUT:" + JSON.stringify({
    queryCount,
    aliveAfterTurn1,
    canStopIdle,
    canStopDuringBg,
    t1: e1.filter((e) => e.type === "text").map((e) => e.data),
    t2: e2.filter((e) => e.type === "text").map((e) => e.data),
    exits,
  }));
} finally { await session.close(); }
`;
    const res = runScript(script);
    expect({ exitCode: res.exitCode, stderr: res.stderr }).toMatchObject({ exitCode: 0 });
    const line = res.stdout.split("\n").find((l) => l.startsWith("OUT:"));
    const out = JSON.parse((line ?? "OUT:{}").slice(4)) as {
      queryCount: number;
      aliveAfterTurn1: boolean;
      canStopIdle: boolean;
      canStopDuringBg: boolean;
      t1: string[];
      t2: string[];
      exits: {
        stderr: string;
        lostBackgroundWork: { kind: string; id: string; label: string }[];
      }[];
    };
    expect(out.queryCount).toBe(1);
    expect(out.aliveAfterTurn1).toBe(true);
    expect(out.canStopIdle).toBe(true);
    expect(out.canStopDuringBg).toBe(false);
    expect(out.t1).toEqual(["turn1:first"]);
    expect(out.t2).toEqual(["turn2:second"]);
    expect(out.exits).toHaveLength(1);
    expect(out.exits[0]?.stderr).toContain("fatal: OOM killed");
    expect(out.exits[0]?.lostBackgroundWork).toEqual([
      { kind: "shell", id: "bg-live", label: "long gate" },
    ]);
  },
);

test("resident shell releases the reply before notification and wakes a separate response", () => {
  const script = `
import { mock } from "bun:test";
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: () => {
    const stream = (async function* () {
      yield { type: "system", subtype: "init", session_id: "bg-grace-1", model: "claude-sonnet-4-6" };
      yield { type: "system", subtype: "task_started", task_id: "foreground", task_type: "local_bash", is_backgrounded: false };
      yield { type: "system", subtype: "task_started", task_id: "bg-g1", description: "quick check", task_type: "local_bash" };
      yield { type: "result", subtype: "success", session_id: "bg-grace-1", is_error: false, usage: { output_tokens: 4 }, duration_ms: 10 };
      await released;
      yield { type: "system", subtype: "task_notification", task_id: "bg-g1", status: "completed", summary: "ok" };
      yield { type: "system", subtype: "init", session_id: "bg-grace-1" };
      yield { type: "assistant", message: { content: [{type:"text",text:"finished"}] } };
      yield { type: "result", subtype: "success", session_id: "bg-grace-1", is_error: false, usage: { output_tokens: 2 }, duration_ms: 25 };
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: async () => stream.return() };
  },
}));
const { loadConfig } = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({ rules: { ...config.rules, enabled: false }, preferences: {} });
const sdk = await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
let release;
const released=new Promise(resolve=>{ release=resolve; });
const { createBackend } = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({ cwd: process.cwd(), orcMcp: false, executionHost: null, resident: true });
try {
  await session.send("run quick check");
  const events = [];
  for await (const event of session.events()) events.push(event);
  if(session.canStopRuntime() || session.runningBackgroundTasks().length !== 1) throw Error("lost shell or included foreground command");
  const wake=new Promise(resolve=>session.onResidentEvent(event=>{if(event==="turn")resolve();}));
  release();
  await wake;
  const follow=[];
  for await (const event of session.events()) follow.push(event);
  console.log("OUT:" + JSON.stringify({events,follow}));
} finally { release(); await session.close(); }
`;
  const res = runScript(script);
  expect({ exitCode: res.exitCode, stderr: res.stderr }).toMatchObject({ exitCode: 0 });
  const line = res.stdout.split("\n").find((l) => l.startsWith("OUT:"));
  type Frame = { type: string; data: unknown };
  const { events, follow } = JSON.parse((line ?? "OUT:{}").slice(4)) as {
    events: Frame[];
    follow: Frame[];
  };
  expect(events.filter((e) => e.type === "background_task")).toMatchObject([
    { data: { id: "bg-g1", status: "running" } },
  ]);
  expect(events.at(-1)).toMatchObject({ type: "result", data: { durationMs: 10 } });
  expect(follow.filter((e) => e.type === "text")).toEqual([{ type: "text", data: "finished" }]);
  expect(follow.at(-1)).toMatchObject({ type: "result", data: { durationMs: 25 } });
});

test.each([
  [false, true, false, false],
  [true, true, false, false],
  [false, false, false, false],
  [false, true, true, false],
  [false, true, false, true],
  [true, true, false, true],
])(
  "resumed Claude (resident %p, answers %p, notification error %p, origin only %p) ends the turn on the result that answers its prompt, not on a self-initiated notification turn",
  (resident, answers, notificationError, originOnly) => {
    const script = `
import { mock } from "bun:test";
const seen = { resume: undefined };
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: ({ prompt, options }) => {
    seen.resume = options.resume;
    const out = [];
    let wake = null;
    let ended = false;
    const emit = (m) => { out.push(m); wake?.(); wake = null; };
    const finish = () => { ended = true; wake?.(); wake = null; };
    options.abortController?.signal.addEventListener("abort", finish, { once: true });
    (async () => {
      for await (const user of prompt) {
        const echo = ${originOnly} ? { origin: { kind: "unclassified" } } : { user_message_uuid: user.uuid, user_message_uuids: [user.uuid] };
        const version = ${originOnly} ? "2.1.200" : "2.1.311";
        const self = ${originOnly} ? { origin: { kind: "task-notification" } } : {};
        emit({ type: "system", subtype: "init", session_id: "nt-1", model: "claude-sonnet-4-6", claude_code_version: version });
        emit({ type: "assistant", message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "No response requested." }] } });
        emit(${notificationError} ? { type: "result", subtype: "error_during_execution", session_id: "nt-1", is_error: true, errors: ["Overloaded"], usage: { output_tokens: 0 }, duration_ms: 7, ...self } : { type: "result", subtype: "success", session_id: "nt-1", is_error: false, usage: { output_tokens: 4 }, duration_ms: 7, ...self });
        await Bun.sleep(30);
        if (!${answers}) continue;
        emit({ type: "system", subtype: "init", session_id: "nt-1", model: "claude-sonnet-4-6", claude_code_version: version });
        emit({ type: "assistant", ...echo, message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "Real reply to " + user.message.content }] } });
        emit({ type: "result", subtype: "success", session_id: "nt-1", is_error: false, usage: { output_tokens: 9 }, duration_ms: 99, ...echo });
      }
      finish();
    })().catch(() => {});
    const stream = (async function* () {
      while (true) {
        while (out.length > 0) yield out.shift();
        if (ended) return;
        await new Promise((r) => { wake = r; });
      }
    })();
    return { [Symbol.asyncIterator]: () => stream, close: finish, return: async () => { finish(); return stream.return(); } };
  },
}));
const { loadConfig } = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({ rules: { ...config.rules, enabled: false }, preferences: {} });
const sdk = await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
sdk.setClaudeSteerContinuationGraceMs(200);
const { createBackend } = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").resumeSession("nt-1", { cwd: process.cwd(), orcMcp: false, executionHost: null, resident: ${resident} });
try {
  await session.send("the delivered message");
  const events = [];
  for await (const event of session.events()) events.push(event);
  console.log("OUT:" + JSON.stringify({ resume: seen.resume, events }));
} finally { await session.close(); }
`;
    const res = runScript(script);
    expect({ exitCode: res.exitCode, stderr: res.stderr }).toMatchObject({ exitCode: 0 });
    const line = res.stdout.split("\n").find((l) => l.startsWith("OUT:"));
    const out = JSON.parse((line ?? "OUT:{}").slice(4)) as {
      resume?: string;
      events: { type: string; data: Record<string, unknown> }[];
    };
    expect(out.resume).toBe("nt-1");
    const results = out.events.filter((e) => e.type === "result");
    expect(out.events.some((e) => e.type === "error")).toBe(false);
    expect(results).toHaveLength(1);
    expect(results[0]?.data).toMatchObject({
      runtimeSessionId: "nt-1",
      durationMs: answers ? 99 : 7,
    });
    expect(out.events.some((e) => e.type === "system_status")).toBe(!answers);
    if (answers)
      expect(out.events.filter((e) => e.type === "text").map((e) => e.data)).toContain(
        "Real reply to the delivered message" as never,
      );
  },
);
