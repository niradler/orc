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
function note(body: string, cwd?: string) {
  const scope = cwd ? `cwd: ${JSON.stringify(cwd)}\r\n` : "";
  return `---\r\nname: old\r\ndescription: local\r\ntype: project\r\n${scope}---\r\n${body}\r\n`;
}
const original = note("# Local development\r\nAPI port: 7700", root).replace(
  "description: local",
  "description: Résumé",
);
const previous = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  ORC_DB_PATH: process.env.ORC_DB_PATH,
};
const prompts: string[] = [];
let during = () => {};
const report = "memory-digest: merged 0, corrected 0, promoted 0 to KB, 0 skill proposals";
let response = report;
const backend = `native-test-${process.pid}`;
function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, { cwd, windowsHide: true, timeout: 5000, stdio: "pipe" });
}
function commit(port: number, cwd = root, dev?: string) {
  writeFileSync(join(cwd, ".env.example"), `API_PORT=${port}\nWEB_PORT=5400`);
  writeFileSync(
    join(cwd, "package.json"),
    JSON.stringify({ packageManager: "bun@1.3.0", scripts: { test: "bun test", dev } }),
  );
  git(cwd, "add", "-f", ".env.example", "package.json");
  git(
    cwd,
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
async function run(triggerBy = "cron", jobId = "digest") {
  const id = await executeJob({ jobId, triggerBy });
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
  git(root, "init", "-q");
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
          data: response,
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
  expect(
    allowDigestRead(
      {
        tool,
        input: { name: "skill_read", arguments: { project: "demo", name: "memory-digest" } },
      },
      "demo",
    ),
  ).toBe(false);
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
  git(root, "worktree", "add", "--detach", tree, "HEAD");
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
  response = "Unable to read memories";
  await expect(run()).rejects.toThrow("review incomplete");
  expect(store.list("test")).toHaveLength(0);
  response = report;
  expect(await run()).toMatchObject({ status: "success" });
  expect(prompts.at(-1)).toContain("## Agent profile: memory-digest");
  expect(prompts.at(-1)).not.toContain("skill_read");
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
  const revised = original.replace("Résumé", "Résumé New detail");
  during = () => writeFileSync(file, revised);
  await expect(run()).rejects.toThrow("cancelled");
  expect(readFileSync(file, "utf8")).toContain("7700");
  during = () => mode("off");
  await expect(run()).rejects.toThrow("cancelled");
  expect(readFileSync(file, "utf8")).toContain("7700");
  during = () => {};
  mode("maintain");
  expect(await run()).toMatchObject({ status: "success" });
  expect(readFileSync(file, "utf8")).toBe(revised.replace("7700", "7701"));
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

function fixture(name: string, dev?: string) {
  const cwd = join(home, name);
  mkdirSync(cwd);
  mkdirSync(folder(cwd), { recursive: true });
  git(cwd, "init", "-q");
  commit(7701, cwd, dev);
  const db = getSqlite();
  db.query("INSERT INTO projects(id,name,scope) VALUES (?,?,?)").run(name, name, cwd);
  db.query(
    "INSERT INTO jobs(id,name,command,project_id,trigger_type,working_dir,action,enabled) VALUES (?,?,'',?,'manual',?,?,1)",
  ).run(name, name, name, cwd, JSON.stringify(action("maintain")));
  const path = join(folder(cwd), "service.md");
  return {
    cwd,
    path,
    write: (body: string) => writeFileSync(path, note(body, cwd)),
    read: () => readFileSync(path, "utf8"),
    facts: () => new MemoryStore(db).list(name),
    run: () => run("cron", name),
  };
}

test("a stock read-only digest ignores workspace overrides and retries an incomplete review", async () => {
  const project = fixture("ordinary");
  const agents = join(project.cwd, ".apm", "agents");
  mkdirSync(join(agents, "orc-assistant"), { recursive: true });
  const custom = "---\ndescription: Custom reviewer\n---\nWorkspace reviewer";
  writeFileSync(join(agents, "orc-assistant", "memory-digest.agent.md"), custom);
  writeFileSync(join(agents, "custom.agent.md"), custom);
  const db = getSqlite();
  const update = db.query("UPDATE jobs SET action=? WHERE id='ordinary'");
  update.run(
    JSON.stringify({
      ...action("off"),
      prompt: "Read the memory-digest skill with skill_read and follow it exactly.",
    }),
  );
  new MemoryStore(db).create({
    project_id: "ordinary",
    name: "note",
    description: "test",
    content: "review",
  });
  db.query("UPDATE memories SET updated_at=unixepoch()-60 WHERE project_id='ordinary'").run();
  try {
    response = "Unable to list memories";
    await expect(project.run()).rejects.toThrow("review incomplete");
    expect(prompts.at(-1)).toContain("## Agent profile: memory-digest");
    expect(prompts.at(-1)).not.toMatch(/skill_read|Workspace reviewer/);
    response = report;
    expect((await project.run())?.status).toBe("success");
    expect((await project.run())?.status).toBe("skipped");
    update.run(JSON.stringify({ ...action("off"), profile: "custom", prompt: "Custom review" }));
    response = "Custom result";
    expect((await run("manual", "ordinary"))?.status).toBe("success");
    expect(prompts.at(-1)).toContain("Workspace reviewer");
    expect(prompts.at(-1)).toContain("Custom review");
  } finally {
    response = report;
  }
});

test("colliding Claude folders need an independent matching project scope", async () => {
  const first = fixture("shop-api");
  const second = fixture("shop_api");
  expect(first.path).toBe(second.path);
  const body = "API port: 7700";
  writeFileSync(second.path, note(body));
  for (const project of [first, second]) {
    expect((await project.run())?.status).toBe("skipped");
    expect(project.facts()).toHaveLength(0);
    expect(project.read()).toBe(note(body));
  }
  second.write(body);
  expect((await first.run())?.status).toBe("skipped");
  expect((await second.run())?.status).toBe("success");
  expect(second.read()).toBe(note("API port: 7701", second.cwd));
  expect(first.facts()).toHaveLength(0);
  expect(second.facts()).toHaveLength(1);
}, 15000);

test("ambiguous port roles and unrecognized sections are left for review", async () => {
  const project = fixture("environments");
  for (const text of [
    "# QA environment\nAPI port: 6600\n# Local development\nAPI port: 7701",
    "# Canary cluster\nAPI port: 6600",
    "# Local development\nQA environment:\nAPI port: 6600",
    "API port: 6600\nHistorical example only",
    "API port: 6600\nAPI port: 7701",
  ]) {
    project.write(text);
    const result = await project.run();
    expect(project.read()).toBe(note(text, project.cwd));
    expect(project.facts()).toHaveLength(0);
    expect(result?.stdout).toContain("Review required");
  }
  project.write("API port: 6600");
  writeFileSync(join(folder(project.cwd), "other.md"), note("API port: 7701", project.cwd));
  expect((await project.run())?.stdout).toContain("Review required");
  expect(project.facts()).toHaveLength(0);
  expect(project.read()).toContain("6600");
}, 15000);

test("a --port flag must belong to a supported, simple dev server command", async () => {
  const project = fixture("scripts", "echo --port 9999 && vite");
  project.write("Dev port: 5173");
  for (const script of [undefined, "vite --port 9999 && echo done", "echo --port 9999"]) {
    if (script) commit(7701, project.cwd, script);
    const result = await project.run();
    expect(project.read()).toContain("5173");
    expect(project.facts()).toHaveLength(0);
    expect(result?.status).toBe(script ? "skipped" : "success");
    if (!script) expect(result?.stdout).toContain("Review required");
  }
  commit(7701, project.cwd, "vite --port 7777");
  expect((await project.run())?.status).toBe("success");
  expect(project.read()).toContain("7777");
  expect(project.facts()).toHaveLength(1);
}, 15000);

test("a quoted or nonfinal report fails without advancing the scheduled review", async () => {
  const project = fixture("reports");
  project.write("API port: 7500");
  try {
    for (response of [
      `Unable to read memories. I cannot produce the requested report '${report}'. Review blocked.`,
      `${report}\nReview blocked.`,
      `> ${report}`,
    ]) {
      await expect(project.run()).rejects.toThrow("review incomplete");
      expect(project.read()).toContain("7500");
      expect(project.facts()).toHaveLength(0);
      expect(
        getSqlite()
          .query(
            "SELECT count(*) n FROM native_digest_reviews d JOIN job_runs r ON r.id=d.run_id WHERE r.job_id='reports'",
          )
          .get(),
      ).toEqual({ n: 0 });
    }
    response = `Checked project memory.\r\n${report}\r\n`;
    expect((await project.run())?.status).toBe("success");
    expect(project.read()).toContain("7701");
    expect((await project.run())?.status).toBe("skipped");
  } finally {
    response = report;
  }
}, 15000);
