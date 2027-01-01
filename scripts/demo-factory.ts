/**
 * Opt-in live demo. Uses configured Claude credentials and a paid Assistant.
 * Run with the development env file and a fresh ORC home. Only the generated
 * local project is changed. No remote repository or public listener is needed.
 *
 * Run bun --env-file=<development env> scripts/demo-factory.ts <action>.
 * serve [generated folder name] starts or resumes a 90-minute isolated demo.
 * author <task> → revise <draft> → finalize <draft> each ask the Assistant.
 * Inspect with draft <draft> before start <task> <approved draft>.
 * status shows progress. verify <run> checks the reviewed local candidate.
 * approve <run> submits a real approval and requires the operator's decision.
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { FactoryRun } from "../packages/core/src/factory.js";

const port = 7712;
const origin = `http://127.0.0.1:${port}`;
const secret = process.env.ORC_API_SECRET;
if (!secret) throw new Error("Load the development env file first");
const action = process.argv[2] ?? "status";
const projectName = "expiry-lab";
const reviewScript = `import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
const hash=(path:string)=>createHash("sha256").update(readFileSync(path,"utf8").replaceAll("\\r\\n","\\n")).digest("hex");
const revision=hash("subject.ts");
if(hash("expiry.test.ts")!=="TEST_HASH")throw new Error("Tests changed");
if(process.argv[2]==="snapshot"){
  writeFileSync("reviewed.sha256",revision+"\\n");
  console.log("Review candidate "+revision);
}else{
  if(readFileSync("reviewed.sha256","utf8").trim()!==revision)throw new Error("Stale review");
  const file="draft-"+revision+".json";
  const body=JSON.stringify({draft:true,revision,subject:readFileSync("subject.ts","utf8")});
  if(!existsSync(file))writeFileSync(file,body,{flag:"wx"});
  if(readFileSync(file,"utf8")!==body)throw new Error("Draft mismatch");
  console.log("Ready for local handoff: "+file);
}`;
const testSource = `import {test,expect} from "bun:test";
import {active} from "./subject";
test("null expiry stays active, boundary and past are inactive",()=>{
  expect(active(null,100)).toBe(true);
  expect(active(101,100)).toBe(true);
  expect(active(100,100)).toBe(false);
  expect(active(99,100)).toBe(false);
});\n`;
const subject =
  "export function active(expires: number | null, now: number): boolean { return false; }\n";
const regression = `import {test,expect} from "bun:test";
import {active} from "./subject";
test("the optional positive grace period delays expiry without changing the normal boundary",()=>{
  expect(Reflect.apply(active,undefined,[100,100,1])).toBe(true);
  expect(Reflect.apply(active,undefined,[100,101,1])).toBe(false);
  expect(Reflect.apply(active,undefined,[null,100,1])).toBe(true);
  expect(Reflect.apply(active,undefined,[100,100,0])).toBe(false);
});\n`;
const digest = (source: string) => new Bun.CryptoHasher("sha256").update(source).digest("hex");
const guard = reviewScript
  .replace("TEST_HASH", digest(testSource))
  .replace(
    "const revision=",
    `if(hash("grace.test.ts")!=="${digest(regression)}")throw new Error("Regression test changed");\nconst revision=`,
  );
const check = (cwd: string, command: string, ...args: string[]) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
    stdio: "pipe",
  });
const safe = (s: string) => s.replaceAll(secret, "[redacted]");
async function request<T>(path: string, body?: unknown, stream = false): Promise<T> {
  const res = await fetch(`${origin}/api${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: body === undefined ? null : JSON.stringify(body),
    signal: AbortSignal.timeout(stream ? 240000 : 15000),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(safe(`${res.status} ${path} ${raw.slice(0, 400)}`));
  return stream ? (raw as T) : JSON.parse(raw);
}
async function ask(message: string) {
  const thread = await request<{ id: string }>("/chat/assistant/thread", {});
  console.log("Isolated Assistant", thread.id);
  await request(
    "/chat/stream",
    {
      threadId: thread.id,
      clientMessageId: randomUUID(),
      messages: [{ role: "user", content: message }],
    },
    true,
  );
  const conversation = await request<{ messages: { role: string; content: string }[] }>(
    `/chat/threads/${thread.id}`,
  );
  const last = conversation.messages.filter((m) => m.role === "assistant").at(-1);
  console.log(safe(String(last?.content ?? "No Assistant response").slice(-1300)));
}
function seed(cwd: string) {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "subject.ts"), subject);
  writeFileSync(join(cwd, "grace.test.ts"), regression);
  writeFileSync(join(cwd, "expiry.test.ts"), testSource);
  writeFileSync(join(cwd, "handoff.ts"), guard);
  writeFileSync(
    join(cwd, "CLAUDE.md"),
    "Local isolated expiry demo. You may read and run bun test expiry.test.ts. Only the builder may edit subject.ts. No other edits, no nested agents, git writes, network calls, external actions, or additional ORC writes beyond flow_report.",
  );
  check(cwd, "git", "init");
  check(
    cwd,
    "git",
    "add",
    "subject.ts",
    "expiry.test.ts",
    "grace.test.ts",
    "handoff.ts",
    "CLAUDE.md",
  );
  check(
    cwd,
    "git",
    "-c",
    "user.name=Demo",
    "-c",
    "user.email=demo@example.invalid",
    "commit",
    "-m",
    "Failing expiry contract",
  );
  let failed = false;
  try {
    check(cwd, "bun", "test", "expiry.test.ts");
  } catch (e) {
    failed = (e as { status?: number }).status === 1;
  }
  if (!failed) throw new Error("Expected a failing baseline test");
}
async function serve() {
  const name = process.argv[3];
  if (name && !/^orc-demo-factory-[a-z0-9]{6}$/i.test(name))
    throw new Error("Pass a generated demo folder name");
  const root = name ? join(tmpdir(), name) : mkdtempSync(join(tmpdir(), "orc-demo-factory-"));
  const scope = join(root, "expiry");
  const home = join(root, "home");
  if (
    name &&
    (!existsSync(join(root, "demo.db")) ||
      !existsSync(join(scope, ".git")) ||
      [root, scope, home, join(root, "demo.db")].some((p) => lstatSync(p).isSymbolicLink()))
  )
    throw new Error("Unknown demo");
  mkdirSync(home, { recursive: true });
  Object.assign(process.env, {
    ORC_HOME: home,
    ORC_LOG_DIR: join(root, "logs"),
    ORC_DB_PATH: join(root, "demo.db"),
    ORC_API_BASE: origin,
    ORC_API_HOST: "127.0.0.1",
    ORC_API_PORT: String(port),
    ORC_ACTIVE_PROJECT: "",
  });
  if (!name) seed(scope);
  const { loadConfig } = await import("../packages/core/src/config.js");
  const initial = loadConfig();
  loadConfig({
    activeProject: "",
    api: { ...initial.api, host: "127.0.0.1", port, secret },
    db: { path: join(root, "demo.db") },
    knowledge: { ...initial.knowledge, root: join(root, "knowledge") },
    assistant: { providerId: "claude", permissionMode: "bypassPermissions" },
    agent_loop: {
      ...initial.agent_loop,
      enabled: false,
      default_backend: "claude",
      worker_auto_approve: true,
      max_workers: 2,
    },
  });
  const { createApp } = await import("../packages/api/src/server.js");
  const { startFlowSupervisor } = await import("../packages/runner/src/flow-supervisor.js");
  const { startScheduler, stopScheduler } = await import("../packages/runner/src/scheduler.js");
  const { getSqlite } = await import("../packages/db/src/client.js");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    fetch: createApp().fetch,
  });
  if (server.hostname !== "127.0.0.1") throw new Error("Expected loopback");
  if ((await fetch(`${origin}/api/projects`)).status !== 401)
    throw new Error("Expected authentication");
  const project =
    getSqlite()
      .query<{ id: string }, [string]>("SELECT id FROM projects WHERE scope=?")
      .get(scope) ?? (await request<{ id: string }>("/projects", { name: projectName, scope }));
  const { demoChannel } = await import("./factory-fixtures.js");
  const channel = demoChannel(project.id);
  const task =
    getSqlite()
      .query<{ id: string }, [string]>(
        "SELECT id FROM tasks WHERE project_id=? ORDER BY created_at LIMIT 1",
      )
      .get(project.id) ??
    (await request<{ id: string }>("/tasks", {
      project_id: project.id,
      title: "Honor subscription expiry at the exact boundary",
      body: "In subject.ts implement active(expires, now). Null expiry stays active. Equality or earlier means inactive, later means active. Preserve the existing test and handoff script.",
    }));
  console.log("Loopback API ready", origin, "root", root, "project", project.id, "task", task.id);
  const stop = startFlowSupervisor(channel);
  await startScheduler();
  setTimeout(() => {
    stop();
    stopScheduler();
    server.stop(true);
    process.exit(0);
  }, 90 * 60_000);
}
const runs = async () =>
  (await request<{ runs: FactoryRun[] }>("/factory/runs")).runs.filter(
    (r) => r.definition.name === "expiry-repair",
  );
function evidence(run: FactoryRun, scope: string) {
  const root = dirname(scope);
  if (
    basename(scope) !== "expiry" ||
    dirname(root) !== resolve(tmpdir()) ||
    !/^orc-demo-factory-[a-z0-9]{6}$/i.test(basename(root))
  )
    throw new Error("Unexpected demo path");
  const cwd = join(scope, ".orc", "worktrees", `factory-${run.id}`);
  if (!existsSync(join(cwd, "reviewed.sha256"))) throw new Error("No reviewed revision yet");
  if (
    [root, scope, join(scope, ".orc"), dirname(cwd), cwd, join(root, "demo.db")].some((p) =>
      lstatSync(p).isSymbolicLink(),
    )
  )
    throw new Error("Unexpected demo link");
  const ledger = new Database(join(root, "demo.db"), { readonly: true });
  try {
    const agents = ledger
      .query<{ node_id: string; native: string | null; tokens: number }, [string, string]>(
        `SELECT s.node_id,g.runtime_session_id native,s.tokens FROM factory_steps s
      JOIN gateway_sessions g ON g.id=s.session_id WHERE s.run_id=? AND g.cwd=? AND s.kind='agent' ORDER BY s.rowid`,
      )
      .all(run.id, cwd);
    const builders = agents.filter((a) => a.node_id === "build");
    const reviewer = agents.find((a) => a.node_id === "review");
    if (
      !reviewer?.native ||
      builders.length < 2 ||
      !builders[0]?.native ||
      builders.some((a) => a.native !== builders[0]?.native || a.native === reviewer.native)
    )
      throw new Error("Expected independent review and a resumed builder");
    if (agents.reduce((sum, a) => sum + a.tokens, 0) !== run.tokens)
      throw new Error("Agent token total mismatch");
    console.log(
      "Verified builder resume, separate reviewer and matching token ledger",
      agents.map((a) => [a.node_id, a.tokens]),
    );
  } finally {
    ledger.close();
  }
  if (readFileSync(join(cwd, "handoff.ts"), "utf8").replaceAll("\r\n", "\n") !== guard)
    throw new Error("Unexpected handoff script");
  check(cwd, "bun", "test", "expiry.test.ts", "grace.test.ts");
  const copy = mkdtempSync(join(tmpdir(), "orc-demo-proof-"));
  try {
    for (const file of [
      "subject.ts",
      "expiry.test.ts",
      "grace.test.ts",
      "reviewed.sha256",
      "handoff.ts",
    ])
      copyFileSync(join(cwd, file), join(copy, file));
    writeFileSync(join(copy, "subject.ts"), subject);
    let rejected = false;
    try {
      check(copy, "bun", "handoff.ts");
    } catch (e) {
      rejected = String((e as { stderr?: string }).stderr).includes("Stale review");
    }
    if (!rejected) throw new Error("Expected stale review rejection");
    copyFileSync(join(cwd, "subject.ts"), join(copy, "subject.ts"));
    const first = check(copy, "bun", "handoff.ts");
    if (first !== check(copy, "bun", "handoff.ts")) throw new Error("Non-idempotent handoff");
    console.log("Stale review rejected and duplicate handoff verified in disposable copy");
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
if (action === "serve") await serve();
else if (action === "draft") {
  const draft = await request<{ definition: unknown; errors: string[] }>(
    `/factory/drafts/${process.argv[3]}`,
  );
  console.log(JSON.stringify(draft));
} else if (action === "thread") {
  const { id } = await request<{ id: string }>("/chat/assistant/thread", {});
  const thread = await request<{
    config: { permissionMode: string };
    messages: { role: string; content: string }[];
  }>(`/chat/threads/${id}`);
  console.log(
    id,
    thread.config.permissionMode,
    thread.messages.length,
    safe(String(thread.messages.at(-1)?.content).slice(-320)),
  );
} else if (action === "ask") await ask(process.argv.slice(3).join(" "));
else if (action === "author") {
  const id = process.argv[3];
  if (!id) throw new Error("Pass task ID");
  await ask(`Please design and preview a saved worktree flow called expiry-repair in the project expiry-lab for task ${id}. Use flow_preview, no legacy flows. I need this order:
Start with a command named baseline running bun test expiry.test.ts. On failed, a Claude builder named build edits only subject.ts per task, no git writes, reports ready. A command named verify runs bun test expiry.test.ts. Failed verification loops to build. A pass (including baseline pass) goes to a command named snapshot running bun handoff.ts snapshot. On passed, an independent Claude reviewer named review checks the change, tests and reviewed.sha256 in read-only mode, reports approved or revise. Revise returns to build. Approved goes to a human step named approve with approve/reject outcomes. On approve run command named handoff using bun handoff.ts to check the reviewed revision and create a local draft, then terminal done on passed. Reject and command failures other than test failures go to a separate terminal stopped. Use only Claude agent steps with backend claude, specific prompts, no skills, no other tools or external writes. Don't start sessions or jobs. Keep permissions at agent level. Use flow definition fields name, isolation worktree, entry, nodes object keyed by ID, edges array of {from,to,when:{outcome}}. Set outcomes on agent and human steps. Command outcomes are passed and failed. Preview and show draft ID only, no save or run yet.`);
} else if (action === "revise") {
  const draft = process.argv[3];
  if (!draft) throw new Error("Pass the initial draft ID");
  await ask(
    `Revise ONLY draft ${draft} of expiry-repair in expiry-lab. Call flow_preview(draft_id ${draft}) first and use its definition directly in flow_preview as a new draft. Keep exactly the original steps baseline, build, verify, snapshot, review, approve, handoff, done, stopped, same transitions and isolation worktree. Required backend claude on both agents, no skill field. Keep all original commands except change verify to bun test expiry.test.ts grace.test.ts. Set build reset_on_revisit false. Builder must implement ONLY the original two-argument signature and run only expiry.test.ts on first visit. On subsequent visit after failed verify, it must address grace.test.ts too by adding a third optional positive grace parameter (defaults to zero), rerun both tests, always preserving all tests and handoff scripts. Reviewer must check both contracts independently. Both agents must call ORC flow_report via MCP (tool_invoke allowed), reporting summary and evidence, even though unrelated MCP tools are forbidden. Builder outcome ready, reviewer approved/revise. No save or run yet. Do not consult legacy flows or external specs, no substitutions. Return only the new draft ID and validation status.`,
  );
} else if (action === "finalize") {
  const draft = process.argv[3];
  if (!draft) throw new Error("Pass the revised draft ID");
  await ask(
    `Final preview only. Load draft ${draft} using flow_preview(draft_id) and pass that exact definition to flow_preview with these changes only: no task_status done on any node (a local draft is not delivery; keep the done node at task_status review), build.max_visits 3 and review.max_visits 2, omit model and skill from both agents so the configured Claude default applies, retain backend claude. Both agents may use ORC MCP flow_report via tool_invoke, overriding any blanket tool prohibition. Allow the reviewer local read-only hash checks and running both tests. Preserve all commands, transitions, isolation and names. Return draft ID and validation status, do not save, run, or simulate.`,
  );
} else if (action === "start") {
  const [task, draft] = process.argv.slice(3);
  if (!task || !draft) throw new Error("Pass task and draft IDs");
  await ask(`I approve draft ${draft}. Please use flow_save once then flow_run for expiry-lab, task_id ${task}, key expiry-local-1, budget 900 seconds and 120000 tokens. Do not answer the human gate. Return run ID immediately and include this inline UI block, replacing RUN_ID with actual ID:
\`\`\`orc-ui
{"root":"p","elements":{"p":{"type":"FlowPreview","props":{"runId":"RUN_ID"}}}}
\`\`\``);
} else {
  const list = await runs();
  for (const run of list)
    console.log(
      run.id,
      run.status,
      run.reason,
      run.tokens,
      run.steps.map((s) => [s.node_id, s.status, s.outcome, s.reason, s.activity_at]),
    );
  if (action === "approve" || action === "verify") {
    const run = list.find((r) => r.id === process.argv[3]);
    if (!run) throw new Error("Unknown demo run");
    const { scope, name } = await request<{ scope: string; name: string }>(
      `/projects/${run.project_id}`,
    );
    if (name !== projectName || !scope.includes("orc-demo-factory-"))
      throw new Error("Expected the isolated demo project");
    evidence(run, scope);
    if (action === "approve") {
      const gate = run.steps.find((s) => s.node_id === "approve" && s.status === "waiting");
      if (!gate) throw new Error("Human approval is not pending");
      await request(`/factory/runs/${run.id}/answer`, {
        step_id: gate.id,
        outcome: "approve",
        summary: "Reviewed the verified candidate and stale review check.",
      });
    }
  }
}
