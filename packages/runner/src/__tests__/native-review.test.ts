import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, registerBackend } from "@orcai/agent-runtime";
import { JobActionSchema } from "@orcai/core/job-actions";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { MemoryStore } from "@orcai/db/memories";
import { executeJob } from "../executor.js";
import { allowDigestRead } from "../native-review.js";
import { collectSources } from "../native-sources.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "orc-review-")));
const root = join(home, "demo");
const claude = join(home, "claude");
const codex = join(home, "codex");
const folder = (path: string) =>
  join(claude, "projects", path.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
const file = join(folder(root), "local.md");
const notes = join(codex, "memories", "extensions", "ad_hoc", "notes");
const original =
  "---\r\nname: old\r\ndescription: local\r\ntype: project\r\n---\r\nRésumé\r\nAPI port: 7700\r\n";
const previous = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  ORC_DB_PATH: process.env.ORC_DB_PATH,
};
const prompts: string[] = [];
let during = () => {};
let blocked = false;
const backend = `native-test-${process.pid}`;
function git(...args: string[]) {
  execFileSync("git", args, { cwd: root, windowsHide: true, timeout: 5000, stdio: "pipe" });
}
function commit(port: number) {
  writeFileSync(join(root, ".env.example"), `API_PORT=${port}\nWEB_PORT=5400`);
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ packageManager: "bun@1.3.0", scripts: { test: "bun test" } }),
  );
  git("add", "-f", ".env.example", "package.json");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=dev@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "settings",
  );
}
function action(mode: string) {
  return {
    type: "agent",
    agent: backend,
    permissions: "read_only",
    mcp: "meta",
    prompt: "Review",
    memory_digest: { stale_days: 30, native_mode: mode },
  };
}
function mode(value: string) {
  getSqlite()
    .query("UPDATE jobs SET action=? WHERE id='digest'")
    .run(JSON.stringify(action(value)));
}
async function run(triggerBy = "cron") {
  const id = await executeJob({ jobId: "digest", triggerBy });
  return getSqlite()
    .query<{ status: string; stdout: string; error_msg: string }, [string]>(
      "SELECT status,stdout,error_msg FROM job_runs WHERE id=?",
    )
    .get(id);
}
beforeAll(() => {
  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: codex,
    ORC_DB_PATH: ":memory:",
  });
  for (const dir of [root, folder(root), folder(join(home, "other", "demo")), notes])
    mkdirSync(dir, { recursive: true });
  git("init", "-q");
  commit(7701);
  createTestDb();
  const db = getSqlite();
  db.query("INSERT INTO projects(id,name,scope) VALUES ('test','demo',?)").run(root);
  db.query(
    "INSERT INTO jobs(id,name,command,project_id,trigger_type,working_dir,action,enabled) VALUES ('digest','digest','','test','manual',?,?,1)",
  ).run(root, JSON.stringify(action("off")));
  registerBackend(backend, () => ({
    name: backend,
    profileCapabilities: { toolAllowlist: true, model: true },
    preflight: async () => ({ ok: true }),
    stop: async () => {},
    startSession: async () => ({
      id: "fixture",
      send: async (text: string) => {
        prompts.push(text);
        during();
      },
      respondPermission: () => {},
      alive: () => true,
      close: async () => {},
      events: async function* (): AsyncIterable<AgentEvent> {
        yield {
          type: "text",
          data: blocked
            ? "Unable to read memories"
            : "memory-digest: merged 0, corrected 0, promoted 0 to KB, 0 skill proposals",
        };
        yield { type: "result", data: { outcome: "completed" } };
      },
    }),
    resumeSession: async () => {
      throw new Error("not used");
    },
  }));
});
afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

test("legacy configuration stays off and native access requires a read-only worker", () => {
  const tool = "mcp__orc_example__tool_invoke";
  const input = { name: "memory_list", arguments: { project: "demo" } };
  expect(allowDigestRead({ tool, input }, "demo")).toBe(true);
  expect(allowDigestRead({ tool, input }, "elsewhere")).toBe(false);
  expect(allowDigestRead({ tool, input: { ...input, connection: "remote" } }, "demo")).toBe(false);
  expect(allowDigestRead({ tool, input: { ...input, name: "memory_update" } }, "demo")).toBe(false);
  expect(
    allowDigestRead(
      { tool, input: { ...input, arguments: { project: "demo", scope: "all" } } },
      "demo",
    ),
  ).toBe(false);
  expect(JobActionSchema.safeParse({ ...action("learn"), mcp: "none" }).success).toBe(false);
  expect(
    JobActionSchema.safeParse({ ...action("off"), memory_digest: { stale_days: 30 } }).success,
  ).toBe(true);
  expect(JobActionSchema.safeParse(action("anything")).success).toBe(false);
  expect(JobActionSchema.safeParse({ ...action("maintain"), permissions: "auto" }).success).toBe(
    false,
  );
});

test("registered worktrees share a root, mixed and unrelated Codex groups stay out", () => {
  const tree = join(home, "checkout");
  git("worktree", "add", "--detach", tree, "HEAD");
  const index = join(codex, "memories", "MEMORY.md");
  writeFileSync(
    index,
    [
      "# Task Group: current",
      `- note (cwd=${root}, source=a)`,
      "- Package manager: bun",
      "# Task Group: mixed",
      `- note (cwd=${root}, source=b)`,
      `- note (cwd=${home}, source=c)`,
      "- Web port: 5400",
    ].join("\n"),
  );
  const input = collectSources(tree);
  expect(input.root).toBe(root);
  expect(input.sources).toHaveLength(1);
  expect(input.sources[0]?.body).toContain("Package manager: bun");
  expect(input.sources[0]?.body).not.toContain("Web port");
  writeFileSync(index, "# Unscoped\nWeb port: 5400");
});

test("scheduled review verifies scoped facts and rechecks before maintaining notes", async () => {
  const db = getSqlite();
  const store = new MemoryStore(db);
  writeFileSync(file, original);
  writeFileSync(
    join(folder(join(home, "other", "demo")), "local.md"),
    original.replace("API", "Web"),
  );
  writeFileSync(join(notes, "other.md"), `cwd: ${join(home, "other", "demo")}\nWeb port: 5400`);
  writeFileSync(join(notes, "secret.md"), `cwd: ${root}\nToken: private-canary\nWeb port: 5400`);
  writeFileSync(join(notes, "project.md"), `cwd: ${root}\nPackage manager: bun`);
  expect(await run()).toMatchObject({ status: "skipped" });
  expect(prompts).toHaveLength(0);
  mode("learn");
  blocked = true;
  await expect(run()).rejects.toThrow("review incomplete");
  expect(store.list("test")).toHaveLength(0);
  blocked = false;
  expect(await run()).toMatchObject({ status: "success" });
  expect(store.get("test", "api-port").content).toContain("7701");
  expect(store.get("test", "package-manager").content).toContain("bun");
  expect(store.history("test", "api-port")[0]?.reason).toContain(".env.example");
  expect(store.list("test")).toHaveLength(2);
  writeFileSync(join(notes, "command.md"), `cwd: ${root}\nRun bun test`);
  expect(await run()).toMatchObject({ status: "success" });
  expect(store.get("test", "test-command").content).toBe("The test command is bun run test.");
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(await run()).toMatchObject({ status: "skipped" });
  mode("maintain");
  during = () => writeFileSync(file, `${original}New detail\r\n`);
  await expect(run()).rejects.toThrow("cancelled");
  expect(readFileSync(file, "utf8")).toContain("7700");
  during = () => mode("off");
  await expect(run()).rejects.toThrow("cancelled");
  expect(readFileSync(file, "utf8")).toContain("7700");
  during = () => {};
  mode("maintain");
  expect(await run()).toMatchObject({ status: "success" });
  expect(readFileSync(file, "utf8")).toBe(`${original.replace("7700", "7701")}New detail\r\n`);
  expect(await run()).toMatchObject({ status: "skipped" });
  commit(7702);
  expect(await run()).toMatchObject({ status: "success" });
  expect(store.get("test", "api-port").content).toContain("7702");
  expect(readFileSync(file, "utf8")).toContain("7702");
  expect(await run("manual")).toMatchObject({ status: "success" });
  expect(store.history("test", "api-port")).toHaveLength(2);
  expect(prompts.join("")).not.toMatch(/private-canary|Résumé|New detail/);
  expect(JSON.stringify(db.query("SELECT stdout,error_msg FROM job_runs").all())).not.toMatch(
    /private-canary|Résumé|New detail/,
  );
  expect(
    db.query("SELECT count(*) n FROM audit_log WHERE action='memory.corrected'").get(),
  ).toEqual({ n: 2 });
}, 30000);
