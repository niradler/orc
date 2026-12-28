import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "@orcai/api/server";
import { resetConfig } from "@orcai/core/config";
import { getUserFlowsDir } from "@orcai/core/flow-service";
import { closeKnowledgeService } from "@orcai/knowledge";

const CLI = join(import.meta.dir, "index.ts");
const SECRET = "cli-test-secret";

// Each test chains several cold `bun` CLI spawns (15 s each); 5 s default overruns under CI load.
setDefaultTimeout(60_000);

let server: ReturnType<typeof Bun.serve>;
let port: number;

async function cli(
  ...args: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", CLI, "--port", String(port), "--secret", SECRET, ...args], {
    timeout: 15000,
    env: {
      ...process.env,
      ORC_API_PORT: String(port),
      ORC_API_SECRET: SECRET,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  process.env.ORC_API_SECRET = SECRET;
  resetConfig();
  const app = createApp();
  server = Bun.serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
  port = server.port ?? 0;
});

afterAll(() => {
  server.stop(true);
  delete process.env.ORC_DB_PATH;
  delete process.env.ORC_API_SECRET;
  resetConfig();
});

test("open prints the local dashboard URL without credentials or a browser", async () => {
  const result = await cli("--host", "127.0.0.1", "--json", "open", "--print");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ url: `http://127.0.0.1:${port}/` });
  expect(result.stderr).not.toContain(SECRET);
});

test("open current directory links to an unsent chat using a fragment", async () => {
  const result = await cli("--host", "127.0.0.1", ".", "--print");
  expect(result.exitCode).toBe(0);
  expect(result.stdout.trim()).toBe(
    `http://127.0.0.1:${port}/chat#cwd=${encodeURIComponent(process.cwd())}`,
  );
});

if (process.platform !== "win32") {
  test("open launches the browser with one argument and reports launcher failure", async () => {
    const home = mkdtempSync(join(tmpdir(), "orc open # "));
    try {
      const launcher = join(home, process.platform === "darwin" ? "open" : "xdg-open");
      writeFileSync(launcher, '#!/bin/sh\nprintf "%s\\n" "$#" "$1" > actual\nexit "$RESULT"\n', {
        mode: 0o755,
      });
      const launch = async (result: string) => {
        const proc = Bun.spawn([process.execPath, CLI, "."], {
          cwd: home,
          env: {
            ...process.env,
            PATH: home,
            ORC_HOME: home,
            ORC_API_HOST: "127.0.0.1",
            ORC_API_PORT: String(port),
            RESULT: result,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15000,
        });
        return { code: await proc.exited, stderr: await new Response(proc.stderr).text() };
      };
      const url = `http://127.0.0.1:${port}/chat#cwd=${encodeURIComponent(realpathSync(home))}`;
      expect((await launch("0")).code).toBe(0);
      expect(readFileSync(join(home, "actual"), "utf8")).toBe(`1\n${url}\n`);
      const failed = await launch("1");
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain(`Open ${url} manually`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("open rejects non-local targets", async () => {
  const result = await cli("--host", "example.org", "open", "--print");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("loopback");
});

test("open refuses an unrelated service", async () => {
  const unrelated = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ status: "ok" }),
  });
  try {
    const result = await cli("--port", String(unrelated.port), "open", "--print");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("No ORC service");
  } finally {
    unrelated.stop(true);
  }
});

test("schema uses the user API settings when run from a workspace", async () => {
  const directory = mkdtempSync(join(tmpdir(), "orc-cli-api-config-"));
  try {
    const home = join(directory, "user-config");
    mkdirSync(home);
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ api: { host: "127.0.0.1", port, secret: SECRET } }),
    );
    mkdirSync(join(directory, ".orc"));
    writeFileSync(
      join(directory, ".orc", "config.json"),
      JSON.stringify({ api: { secret: "workspace-test-secret" } }),
    );
    const child = Bun.spawn(["bun", "--no-env-file", CLI, "schema", "--list"], {
      cwd: directory,
      env: {
        ...process.env,
        ORC_HOME: home,
        ORC_API_BASE: undefined,
        ORC_API_HOST: undefined,
        ORC_API_PORT: undefined,
        ORC_API_SECRET: undefined,
      },
      timeout: 15000,
      windowsHide: true,
      stdout: "pipe",
    });
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Available schemas:");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("skill create exits with an error when the server rejects the frontmatter", async () => {
  const result = await cli(
    "skill",
    "create",
    "deploy-check",
    "--content",
    "---\nname: deploy-check\ndescription: Run before deploy: checks the release notes\n---\nbody",
  );
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Invalid YAML frontmatter");
});

describe("CLI - job run --wait", () => {
  test("waits for the run, returns JSON output as result and fails on a failed run", async () => {
    const add = (name: string, command: string) =>
      cli("--json", "job", "add", name, "--command", command, "--no-project");
    expect((await add("cli-wait-json", `echo '{"answer":42}'`)).exitCode).toBe(0);
    const json = await cli("--json", "job", "run", "cli-wait-json", "--wait");
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ status: "success", result: { answer: 42 } });

    const text = await cli("job", "run", "cli-wait-json", "--wait");
    expect(text.stdout.trim()).toBe('{"answer":42}');

    expect((await add("cli-wait-fail", "echo nope >&2; exit 4")).exitCode).toBe(0);
    const failed = await cli("job", "run", "cli-wait-fail", "--wait");
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("nope");
    expect(failed.stderr).toContain("failed (exit 4)");
  });
});

describe("CLI - optional project Git remote", () => {
  test("should create, show, update and explicitly clear the remote URL", async () => {
    const name = "cli-git-remote-project";
    const created = await cli(
      "--json",
      "project",
      "add",
      name,
      "--git-remote-url",
      "https://github.com/acme/project.git",
    );
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(created.stdout).git_remote_url).toBe("https://github.com/acme/project.git");
    const updated = await cli(
      "--json",
      "project",
      "update",
      name,
      "--git-remote-url",
      "git@github.com:acme/project.git",
    );
    expect(updated.exitCode).toBe(0);
    expect(JSON.parse(updated.stdout).git_remote_url).toBe("git@github.com:acme/project.git");
    const shown = await cli("project", "show", name);
    expect(shown.stdout).toContain("Git remote: git@github.com:acme/project.git");
    const conflict = await cli(
      "project",
      "update",
      name,
      "--git-remote-url",
      "https://github.com/acme/project.git",
      "--clear-git-remote-url",
    );
    expect(conflict.exitCode).toBe(1);
    const cleared = await cli("--json", "project", "update", name, "--clear-git-remote-url");
    expect(cleared.exitCode).toBe(0);
    expect(JSON.parse(cleared.stdout).git_remote_url).toBeNull();
    const reopened = await cli("--json", "project", "show", name);
    expect(JSON.parse(reopened.stdout).project.git_remote_url).toBeNull();
  });
});

describe("CLI - task commands", () => {
  test("orc task add creates a task", async () => {
    const result = await cli(
      "task",
      "add",
      "CLI integration test task",
      "--priority",
      "high",
      "--no-project",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/CLI integration test task/i);
  });

  test("orc task list shows the created task", async () => {
    const result = await cli("task", "list", "--no-project");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/CLI integration test task/i);
  });

  test("orc task list --status todo filters correctly", async () => {
    const result = await cli("task", "list", "--status", "todo", "--no-project");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/CLI integration test task/i);
  });
});

describe("CLI - task comments", () => {
  let taskId = "";

  test("orc task add gives us a task to comment on", async () => {
    const result = await cli("--json", "task", "add", "Commentable task", "--no-project");
    expect(result.exitCode).toBe(0);
    taskId = JSON.parse(result.stdout).id;
    expect(taskId).toBeTruthy();
  });

  test("orc task comment adds a comment", async () => {
    const result = await cli(
      "task",
      "comment",
      taskId,
      "root cause: stale claim",
      "--author",
      "claude",
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/claude/);
  });

  test("orc task show renders the comment", async () => {
    const result = await cli("task", "show", taskId);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Comments \(1\)/);
    expect(result.stdout).toMatch(/root cause: stale claim/);
  });

  test("orc task show --no-comments hides them", async () => {
    const result = await cli("task", "show", taskId, "--no-comments");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toMatch(/root cause: stale claim/);
  });

  test("orc --json task show carries comments for an agent", async () => {
    const result = await cli("--json", "task", "show", taskId);
    expect(result.exitCode).toBe(0);
    const payload = JSON.parse(result.stdout);
    expect(payload.comments).toHaveLength(1);
    expect(payload.comments[0].content).toBe("root cause: stale claim");
    expect(payload.comments[0].author).toBe("claude");
  });
});

describe("CLI - status", () => {
  test("orc status reports whether the agent loop is live", async () => {
    const result = await cli("status");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/agent loop\s+[●○]\s+(on|off)/);
  });
});

describe("CLI - mem commands", () => {
  const P = ["-p", "cli-mem-test"];
  const mem = (...args: string[]) => cli("mem", ...args, ...P);

  beforeAll(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
      body: JSON.stringify({ name: "cli-mem-test" }),
    });
    expect(res.status).toBe(201);
  });

  test("should require operator proof, allow explicit shared writes and reject ambiguous scope", async () => {
    const key = randomBytes(32).toString("hex");
    const saved = process.env.ORC_MEMORY_OPERATOR;
    const digest = process.env.ORC_MEMORY_OPERATOR_SHA256;
    try {
      process.env.ORC_MEMORY_OPERATOR_SHA256 = createHash("sha256").update(key).digest("hex");
      const add = ["mem", "add", "estimate-zone", "--global", "-d", "Estimates", "-c", "UTC"];
      process.env.ORC_MEMORY_OPERATOR = "";
      expect((await cli(...add)).exitCode).toBe(1);
      process.env.ORC_MEMORY_OPERATOR = key;
      expect((await cli(...add)).exitCode).toBe(0);
      expect((await cli("mem", "list", "--global")).stdout).toContain("[global] estimate-zone");
      expect((await cli("mem", "show", "estimate-zone", "--global")).stdout).toContain("UTC");
      expect((await mem("list", "--global")).exitCode).toBe(1);
      expect((await mem("list")).stdout).not.toContain("estimate-zone");
    } finally {
      if (saved === undefined) delete process.env.ORC_MEMORY_OPERATOR;
      else process.env.ORC_MEMORY_OPERATOR = saved;
      if (digest === undefined) delete process.env.ORC_MEMORY_OPERATOR_SHA256;
      else process.env.ORC_MEMORY_OPERATOR_SHA256 = digest;
    }
  });

  test("orc mem add stores a memory by name", async () => {
    const result = await mem(
      "add",
      "api-port",
      "--description",
      "Port the API listens on",
      "--content",
      "The API listens on 7700",
      "--priority",
      "80",
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/Created memory api-port in cli-mem-test/);
  });

  test("orc mem add rejects a duplicate name", async () => {
    const result = await mem("add", "api-port", "-d", "dup", "-c", "dup");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Error:/);
  });

  test("orc mem list shows name, priority and description", async () => {
    const result = await mem("list", "--sort", "priority");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/api-port\s+p80\s+Port the API listens on/);
  });

  test("orc mem list --q filters by name and description", async () => {
    const hit = await mem("list", "--q", "listens");
    expect(hit.stdout).toMatch(/api-port/);
    const miss = await mem("list", "--q", "zzz-nothing");
    expect(miss.stdout).toMatch(/No memories found/);
  });

  test("orc mem show reads by name", async () => {
    const result = await mem("show", "api-port");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(/The API listens on 7700/);
  });

  test("orc mem edit updates content and clears priority with none", async () => {
    const result = await cli(
      "--json",
      "mem",
      "edit",
      "api-port",
      "--content",
      "The API listens on 7711",
      "--priority",
      "none",
      "--reason",
      "port moved",
      ...P,
    );
    expect(result.exitCode).toBe(0);
    const updated = JSON.parse(result.stdout);
    expect(updated.content).toBe("The API listens on 7711");
    expect(updated.priority).toBeNull();
    expect(updated.author).toBe("cli");
  });

  test("orc mem edit rejects a bad priority before calling the API", async () => {
    const result = await mem("edit", "api-port", "--priority", "101");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/priority must be an integer 0-100/);
  });

  test("orc mem history lists changes newest first with the reason", async () => {
    const result = await cli("--json", "mem", "history", "api-port", ...P);
    expect(result.exitCode).toBe(0);
    const { changes } = JSON.parse(result.stdout);
    expect(changes.map((c: { action: string }) => c.action)).toEqual([
      "memory.updated",
      "memory.created",
    ]);
    expect(changes[0].reason).toBe("port moved");
  });

  test("orc mem history prints change times in the current year", async () => {
    const result = await mem("history", "api-port");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(` ${new Date().getUTCFullYear()}-`);
  });

  test("orc mem revert restores the state before a change", async () => {
    const history = JSON.parse((await cli("--json", "mem", "history", "api-port", ...P)).stdout);
    const latest = history.changes[0].id;
    const result = await mem(
      "revert",
      "api-port",
      latest,
      "--expected-change-id",
      latest,
      "--reason",
      "undo move",
    );
    expect(result.exitCode).toBe(0);
    const show = await cli("--json", "mem", "show", "api-port", ...P);
    expect(JSON.parse(show.stdout).content).toBe("The API listens on 7700");
  });

  test("orc mem delete removes the memory", async () => {
    const result = await mem("delete", "api-port");
    expect(result.exitCode).toBe(0);
    const show = await mem("show", "api-port");
    expect(show.exitCode).toBe(1);
  });
});

describe("CLI - native memory and skill folders", () => {
  const dir = join(tmpdir(), `orc-cli-transfer-${Date.now()}`);
  const memDir = join(dir, "memory");
  const P = ["-p", "cli-transfer-test"];

  beforeAll(async () => {
    mkdirSync(memDir, { recursive: true });
    for (const name of ["cli-transfer-test", "cli-transfer-copy"]) {
      const res = await fetch(`http://127.0.0.1:${port}/api/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
        body: JSON.stringify({ name }),
      });
      expect(res.status).toBe(201);
    }
    const added = await cli(
      "mem",
      "add",
      "build-cmd",
      "-d",
      "How to build the app",
      "-c",
      "Run bun run build from the repo root",
      ...P,
    );
    expect(added.exitCode).toBe(0);
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("orc mem export writes Claude memory files and reports identical on re-run", async () => {
    const result = await cli("mem", "export", memDir, ...P);
    expect(result.stderr).toBe("");
    expect(result.stdout).toMatch(/Exported build-cmd -> /);
    const text = readFileSync(join(memDir, "build-cmd.md"), "utf8");
    expect(text).toContain("name: build-cmd");
    expect(text).toContain("Run bun run build from the repo root");
    const again = await cli("--json", "mem", "export", memDir, "--dry-run", ...P);
    expect(JSON.parse(again.stdout).memories[0].status).toBe("identical");
  });

  test("orc mem import lists then imports into another project", async () => {
    const target = ["-p", "cli-transfer-copy"];
    const listed = await cli("mem", "import", memDir, ...target);
    expect(listed.stdout).toMatch(/\[new\] build-cmd - How to build the app/);
    const imported = await cli("mem", "import", memDir, "--all", ...target);
    expect(imported.stdout).toMatch(/Imported build-cmd/);
    const show = await cli("--json", "mem", "show", "build-cmd", ...target);
    expect(JSON.parse(show.stdout).content).toBe("Run bun run build from the repo root");
  });

  test("orc mem import warns about a near copy in the folder", async () => {
    writeFileSync(
      join(memDir, "build-command.md"),
      "---\nname: build-command\ndescription: How to build the app\n---\n\nRun bun run build from the repo root.\n",
    );
    const listed = await cli("mem", "import", memDir, ...P);
    expect(listed.stdout).toMatch(/\[duplicate\] build-command/);
    expect(listed.stdout).toMatch(/(identical|near) to build-cmd in ORC/);
  });

  test("orc skill export-to writes a skill folder and dry-run reports identical", async () => {
    const skills = join(dir, "skills");
    const result = await cli("skill", "export-to", skills, "orc-platform");
    expect(result.stderr).toBe("");
    expect(result.stdout).toMatch(/Exported orc-platform/);
    expect(readFileSync(join(skills, "orc-platform", "SKILL.md"), "utf8")).toContain(
      "name: orc-platform",
    );
    const again = await cli("--json", "skill", "export-to", skills, "orc-platform", "--dry-run");
    expect(JSON.parse(again.stdout).skills[0].status).toBe("identical");
    const listed = await cli("skill", "local", "--path", skills);
    expect(listed.stdout).toMatch(/orc-platform/);
  });
});

describe("CLI - attention snooze and unsnooze", () => {
  test("orc attention snooze --for / --until and unsnooze round-trip", async () => {
    const reqDir = join(tmpdir(), `orc-cli-snooze-${Date.now()}`);
    mkdirSync(reqDir, { recursive: true });
    try {
      const reqFile = join(reqDir, "request.json");
      writeFileSync(
        reqFile,
        JSON.stringify({
          origin: { session_id: "cli-snooze-s", backend: "codex", request_id: "cli-snooze-1" },
          kind: "question",
          prompt: "Deploy now?",
          choices: ["Yes", "Later"],
        }),
      );
      const created = await cli("attention", "request", reqFile);
      expect(created.exitCode).toBe(0);
      const request = JSON.parse(created.stdout) as { id: string; version: number };

      const snoozed = await cli("attention", "snooze", request.id, "--for", "1h");
      expect(snoozed.exitCode).toBe(0);
      const snoozedBody = JSON.parse(snoozed.stdout) as {
        status: string;
        snooze_until: number | null;
      };
      expect(snoozedBody.status).toBe("pending");
      expect(snoozedBody.snooze_until).toBeGreaterThan(Date.now());

      const futureIso = new Date(Date.now() + 7_200_000).toISOString();
      const resnoozed = await cli("attention", "snooze", request.id, "--until", futureIso);
      expect(resnoozed.exitCode).toBe(0);
      expect(JSON.parse(resnoozed.stdout).snooze_until).toBe(Date.parse(futureIso));

      const woken = await cli("attention", "unsnooze", request.id);
      expect(woken.exitCode).toBe(0);
      expect(JSON.parse(woken.stdout).snooze_until).toBeNull();
    } finally {
      rmSync(reqDir, { recursive: true, force: true });
    }
  });
});

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRET}` },
  });
  expect(res.ok).toBe(true);
  return (await res.json()) as T;
}

function scratch(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("CLI - kb round-trip", () => {
  test("orc kb create, add, docs, get and search agree with each other", async () => {
    const dir = scratch("orc-cli-kb-");
    const previous = process.env.ORC_ACTIVE_PROJECT;
    process.env.ORC_ACTIVE_PROJECT = "cli-kb-test";
    process.env.ORC_KNOWLEDGE_ROOT = join(dir, "knowledge");
    resetConfig();
    try {
      await api("/projects", { method: "POST", body: JSON.stringify({ name: "cli-kb-test" }) });
      const created = await cli("--json", "kb", "create", "cli-runbooks", "-p", "cli-kb-test");
      expect(created.exitCode).toBe(0);
      const kb = JSON.parse(created.stdout);
      expect(kb.name).toBe("cli-runbooks");
      const digest = await cli(
        "--json",
        "kb",
        "digest",
        "set",
        kb.id,
        "-p",
        "cli-kb-test",
        "--min-items",
        "4",
        "--max-age-minutes",
        "90",
      );
      expect(digest.exitCode).toBe(0);
      expect(JSON.parse(digest.stdout)).toMatchObject({ min_items: 4, max_age_minutes: 90 });

      const listed = await cli("kb", "list", "-p", "cli-kb-test");
      expect(listed.stdout).toContain(`${kb.id}  cli-runbooks [project: cli-kb-test] 0 docs`);

      const file = join(dir, "deploy.md");
      writeFileSync(file, "# Deploy\n\nRoll the zebracanary fleet before the main fleet.\n");
      await api("/projects", {
        method: "POST",
        body: JSON.stringify({ name: "cli-kb-other", scope: process.cwd() }),
      });
      const other = await cli("--json", "kb", "create", "cli-runbooks", "-p", "cli-kb-other");
      expect(other.exitCode).toBe(0);
      expect((await cli("kb", "add", kb.id, file, "-p", "cli-kb-other")).stderr).toContain(
        "selected project",
      );
      expect((await cli("kb", "add", kb.id, file)).stderr).toContain("Current directory belongs");
      const added = await cli(
        "--json",
        "kb",
        "add",
        "-p",
        "cli-kb-test",
        "cli-runbooks",
        file,
        "--path",
        "runbooks/deploy.md",
        "--labels",
        "ops",
      );
      expect(added.exitCode).toBe(0);
      const { documents, failed } = JSON.parse(added.stdout);
      expect(failed).toBe(0);
      const docId = documents[0].id;

      const docs = await cli("--json", "kb", "docs", "cli-runbooks");
      expect(JSON.parse(docs.stdout).project).toBe("cli-kb-test");
      expect(
        (await cli("kb", "digest", "show", "-p", "cli-kb-other", "cli-runbooks")).stdout,
      ).toContain("project: cli-kb-other");
      expect((await cli("kb", "get", "-p", "cli-kb-other", docId)).stderr).toContain(
        "selected project",
      );
      const listing = JSON.parse(docs.stdout).documents;
      expect(listing).toHaveLength(1);
      expect(listing[0]).toMatchObject({ id: docId, path: "runbooks/deploy.md", labels: ["ops"] });

      const got = await cli("kb", "get", docId);
      expect(got.exitCode).toBe(0);
      expect(got.stdout).toContain("(runbooks/deploy.md)");
      expect(got.stdout).toContain("Roll the zebracanary fleet");

      const found = await cli("--json", "kb", "search", "zebracanary", "-p", "cli-kb-test");
      expect(found.exitCode).toBe(0);
      expect(JSON.parse(found.stdout).hits[0].document_id).toBe(docId);

      const removed = await cli("kb", "rm", docId, "-p", "cli-kb-test");
      expect(removed.stdout).toContain(`Deleted ${docId}`);
      expect(
        JSON.parse((await cli("--json", "kb", "docs", "cli-runbooks")).stdout).documents,
      ).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.ORC_ACTIVE_PROJECT;
      else process.env.ORC_ACTIVE_PROJECT = previous;
      await closeKnowledgeService();
      delete process.env.ORC_KNOWLEDGE_ROOT;
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("orc kb add --url fetches a page as a source; refetch picks up changes", async () => {
    const dir = scratch("orc-cli-kb-url-");
    process.env.ORC_KNOWLEDGE_ROOT = join(dir, "knowledge");
    resetConfig();
    let page =
      "<html><head><title>CLI Page</title></head><body><h1>CLI Page</h1><p>cli zebrapage body.</p></body></html>";
    const fixture = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/gone") return new Response("gone", { status: 404 });
        return new Response(page, { headers: { "Content-Type": "text/html" } });
      },
    });
    try {
      await api("/projects", { method: "POST", body: JSON.stringify({ name: "cli-kb-url" }) });
      await cli("--json", "kb", "create", "cli-web", "-p", "cli-kb-url");
      const url = `http://127.0.0.1:${fixture.port}/page.html`;
      const project = ["-p", "cli-kb-url"];
      const added = await cli("--json", "kb", "add", "cli-web", "--url", url, ...project);
      expect(added.exitCode).toBe(0);
      const { documents, failed } = JSON.parse(added.stdout);
      expect(failed).toBe(0);
      const doc = documents[0];
      expect(doc.source_url).toBe(url);

      const got = await cli("kb", "get", doc.id, ...project);
      expect(got.stdout).toContain(`source: ${url}`);

      page = page.replace("zebrapage", "quailpage");
      expect((await cli("kb", "refetch", doc.id, "--no-project")).exitCode).toBe(1);
      const refetched = await cli("--json", "kb", "refetch", doc.id, ...project);
      expect(refetched.exitCode).toBe(0);
      expect(JSON.parse(refetched.stdout).revision).toBe(2);

      const bad = await cli(
        "kb",
        "add",
        "cli-web",
        "--url",
        `http://127.0.0.1:${fixture.port}/gone`,
        ...project,
      );
      expect(bad.exitCode).toBe(1);
      expect(bad.stderr).toContain("HTTP 404");
      const comments = await cli("--json", "kb", "comment", "list", "cli-web", ...project);
      expect(comments.stdout).toContain("/gone");

      const both = await cli("kb", "add", "cli-web", "--url", url, "somefile.md");
      expect(both.exitCode).toBe(1);
    } finally {
      fixture.stop(true);
      await closeKnowledgeService();
      delete process.env.ORC_KNOWLEDGE_ROOT;
      resetConfig();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI - pad round-trip", () => {
  test("orc pad new, ls, pull, push with revision guard, rm --now", async () => {
    const dir = scratch("orc-cli-pad-");
    try {
      const source = join(dir, "plan.md");
      writeFileSync(source, "# Plan\n\nfirst draft\n");
      const created = await cli(
        "--json",
        "pad",
        "new",
        "doc",
        "CLI pad plan",
        "--file",
        source,
        "--tag",
        "cli-pad",
        "--no-session",
      );
      expect(created.stderr).toBe("");
      expect(created.exitCode).toBe(0);
      const pad = JSON.parse(created.stdout);
      expect(pad).toMatchObject({
        kind: "doc",
        revision: 1,
        author: "cli",
        tags: ["cli-pad"],
      });

      const listed = await cli("pad", "ls", "--tag", "cli-pad");
      expect(listed.stdout).toContain(pad.id);
      expect(listed.stdout).toContain("CLI pad plan");

      const pulledPath = join(dir, "pulled.md");
      const pulled = await cli("--json", "pad", "pull", pad.id, pulledPath);
      expect(JSON.parse(pulled.stdout)).toEqual({ id: pad.id, path: pulledPath, revision: 1 });
      expect(readFileSync(pulledPath, "utf8")).toBe("# Plan\n\nfirst draft\n");

      writeFileSync(pulledPath, "# Plan\n\nsecond draft\n");
      const pushed = await cli("pad", "push", pad.id, pulledPath, "--if-revision", "1");
      expect(pushed.exitCode).toBe(0);
      expect(pushed.stdout).toContain("(revision 2)");

      const stale = await cli("pad", "push", pad.id, pulledPath, "--if-revision", "1");
      expect(stale.exitCode).toBe(1);
      expect(stale.stderr).toMatch(/Error:/);

      const shown = await cli("pad", "show", pad.id);
      expect(shown.stdout).toContain("(doc, revision 2)");
      expect(shown.stdout).toContain("second draft");

      const removed = await cli("pad", "rm", pad.id, "--now");
      expect(removed.stdout).toContain(`Deleted scratchpad ${pad.id}`);
      expect((await cli("pad", "show", pad.id)).exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI - flow round-trip", () => {
  const definition = {
    name: "zz-cli-flow",
    description: "CLI interface test flow",
    entry: "work",
    nodes: {
      work: { kind: "agent", skill: "orc-coder", outcomes: ["ok"] },
      done: { kind: "terminal" },
    },
    edges: [{ from: "work", to: "done", when: { outcome: "ok" } }],
  };

  test("orc flow validate, create, list, show and attach to a task", async () => {
    const dir = scratch("orc-cli-flow-");
    try {
      const file = join(dir, "flow.json");
      writeFileSync(file, JSON.stringify(definition));

      const invalid = await cli(
        "flow",
        "validate",
        "--definition",
        JSON.stringify({ ...definition, entry: "missing" }),
      );
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr).toContain("Invalid flow definition");
      expect((await cli("flow", "validate", "--file", file)).exitCode).toBe(0);

      const created = await cli("--json", "flow", "create", "--file", file);
      expect(created.exitCode).toBe(0);
      expect(JSON.parse(created.stdout).name).toBe("zz-cli-flow");
      const again = await cli("flow", "create", "--file", file);
      expect(again.exitCode).toBe(1);

      const listed = await cli("--json", "flow", "list", "--source", "user", "--reload");
      const flow = JSON.parse(listed.stdout).flows.find(
        (f: { name: string }) => f.name === "zz-cli-flow",
      );
      expect(flow).toMatchObject({ source: "user", node_count: 2, edge_count: 1 });

      const shown = await cli("--json", "flow", "show", "zz-cli-flow");
      expect(JSON.parse(shown.stdout)).toMatchObject({ entry: "work", source: "user" });

      const task = JSON.parse(
        (await cli("--json", "task", "add", "Flow attach target", "--no-project")).stdout,
      );
      const attached = await cli("flow", "attach", task.id, "--name", "zz-cli-flow");
      expect(attached.exitCode).toBe(0);
      expect(attached.stdout).toContain(`Attached flow "zz-cli-flow" to task ${task.id}.`);
      const detail = JSON.parse((await cli("--json", "task", "show", task.id)).stdout);
      expect((detail.task ?? detail).flow_name).toBe("zz-cli-flow");

      const missing = await cli("flow", "attach", task.id, "--name", "zz-no-such-flow");
      expect(missing.exitCode).toBe(1);
    } finally {
      rmSync(join(getUserFlowsDir(), "zz-cli-flow"), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI - rules activate and install-hook", () => {
  test("orc rules activate stores a revision that rules list returns", async () => {
    const dir = scratch("orc-cli-rules-");
    try {
      const draft = await cli("rules", "catalog", "orc-load-context", "--workspace", dir);
      expect(draft.exitCode).toBe(0);
      const policyFile = join(dir, "policy.json");
      writeFileSync(policyFile, draft.stdout);

      const activated = await cli("rules", "activate", policyFile, "--reason", "cli test");
      expect(activated.exitCode).toBe(0);
      const revision = JSON.parse(activated.stdout);
      expect(revision.reason).toBe("cli test");

      const listed = await cli("rules", "list", "--workspace", dir);
      expect(listed.exitCode).toBe(0);
      expect(listed.stdout).toContain(revision.id);
      expect(listed.stdout).toContain("orc-load-context");

      const conflict = await cli(
        "rules",
        "activate",
        policyFile,
        "--reason",
        "stale",
        "--expected",
        "not-the-current-revision",
      );
      expect(conflict.exitCode).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("orc rules install-hook merges Claude hooks, keeps other hooks and is idempotent", async () => {
    const dir = scratch("orc-cli-hooks-");
    try {
      const target = join(dir, "settings.json");
      const foreign = { hooks: [{ type: "command", command: "echo keep-me" }] };
      writeFileSync(target, JSON.stringify({ model: "x", hooks: { Stop: [foreign] } }));
      const install = () =>
        cli("rules", "install-hook", "claude", "--target", target, "--events", "Stop,PreToolUse");
      const first = await install();
      expect(first.exitCode).toBe(0);
      expect(first.stdout).toContain(`Installed claude rule hooks in ${target}.`);
      const settings = JSON.parse(readFileSync(target, "utf8"));
      expect(settings.model).toBe("x");
      expect(Object.keys(settings.hooks).sort()).toEqual(["PreToolUse", "Stop"]);
      expect(settings.hooks.Stop[0]).toEqual(foreign);
      const orcHook = settings.hooks.Stop[1].hooks[0];
      expect(orcHook).toMatchObject({ type: "command", timeout: 10, onFailure: "block" });
      expect(orcHook.command).toContain("rules hook claude Stop");

      expect((await install()).exitCode).toBe(0);
      const again = JSON.parse(readFileSync(target, "utf8"));
      expect(again.hooks.Stop).toHaveLength(2);
      expect(again.hooks.PreToolUse).toHaveLength(1);

      const bad = await cli(
        "rules",
        "install-hook",
        "claude",
        "--target",
        target,
        "--events",
        "Nope",
      );
      expect(bad.exitCode).not.toBe(0);
      expect(bad.stderr).toContain("Unsupported selected event");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI - channels send through a fake Telegram API", () => {
  const realFetch = globalThis.fetch;
  const telegram: { method: string; body: Record<string, unknown> }[] = [];
  const connection = {
    id: "cli-telegram",
    name: "CLI Telegram",
    provider: "telegram",
    enabled: true,
    credentials: { token: "123456:cli-test-token" },
    targets: [{ id: "me", name: "Nir", chat_id: "4242" }],
  };
  let revision = 0;
  const save = async (enabled: boolean) => {
    const view = await api<{ revision: number }>(`/channels/${connection.id}`, {
      method: "PUT",
      body: JSON.stringify({ ...connection, enabled, revision }),
    });
    revision = view.revision;
  };

  beforeAll(async () => {
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const method = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(url)?.[1];
        if (!method) return realFetch(input, init);
        telegram.push({ method, body: init?.body ? JSON.parse(String(init.body)) : {} });
        if (method === "getUpdates") await Bun.sleep(100);
        const result: Record<string, unknown> = {
          getMe: { id: 1, username: "orc_cli_bot" },
          getWebhookInfo: { url: "" },
          getUpdates: [],
          sendMessage: { message_id: 77 },
        };
        return Response.json({ ok: true, result: result[method] ?? true });
      },
      realFetch,
    );
    await save(true);
  });

  afterAll(async () => {
    try {
      const listed = await fetch(`http://127.0.0.1:${port}/api/channels`, {
        headers: { Authorization: `Bearer ${SECRET}` },
      }).then((res) => res.json() as Promise<Array<{ id: string }>>);
      if (listed.some((channel) => channel.id === connection.id)) await save(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("orc channels send delivers to the destination and stores the receipt", async () => {
    const listed = await cli("channels", "list");
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toMatch(/^cli-telegram\ttelegram\t.*\t1 destinations\t0 rules/m);

    const result = await cli(
      "channels",
      "send",
      "--connection",
      "cli-telegram",
      "--target",
      "me",
      "--text",
      "**Deployed** from the CLI",
    );
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const [status, id] = result.stdout.trim().split(" ");
    expect(status).toBe("accepted");
    const sent = telegram.filter((call) => call.method === "sendMessage");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({
      chat_id: "4242",
      text: "<b>Deployed</b> from the CLI",
      parse_mode: "HTML",
    });
    const receipt = await api<{ id: string; status: string; provider_ids: string[] }>(
      `/channels/messages/${id}`,
    );
    expect(receipt).toMatchObject({ id, status: "accepted", provider_ids: ["77"] });

    const unknown = await cli(
      "channels",
      "send",
      "--connection",
      "cli-telegram",
      "--target",
      "nobody",
      "--text",
      "x",
    );
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toMatch(/^Error: /);
    expect(telegram.filter((call) => call.method === "sendMessage")).toHaveLength(1);
  });

  test("orc channels rm removes the connection", async () => {
    const removed = await cli("channels", "rm", "cli-telegram");
    expect(removed.stderr).toBe("");
    expect(removed.exitCode).toBe(0);
    expect(removed.stdout).toContain("Removed channel cli-telegram.");
    const listed = await cli("channels", "list");
    expect(listed.stdout).not.toContain("cli-telegram");
    const missing = await cli("channels", "rm", "cli-telegram");
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toMatch(/^Error: /);
  });
});

describe("CLI - agent and agent-package export/import", () => {
  test("orc agent create, list, export writes the original definition once", async () => {
    const dir = scratch("orc-cli-agent-");
    // Shared agents live under the user home, independently of ORC_HOME.
    const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME";
    const previousHome = process.env[homeKey];
    process.env[homeKey] = dir;
    try {
      const source = join(dir, "reviewer.agent.md");
      const raw = "---\nname: CLI reviewer\ndescription: Reviews CLI changes\n---\nYou review.\n";
      writeFileSync(source, raw);
      const created = await cli("agent", "create", "cli-reviewer", "--file", source);
      expect({ exitCode: created.exitCode, stderr: created.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(created.stdout).toContain("Created shared agent cli-reviewer");

      const listed = await cli("agent", "list");
      expect(listed.stdout).toContain("cli-reviewer");
      expect(listed.stdout).toContain("Reviews CLI changes");

      const out = join(dir, "out", "cli-reviewer.agent.md");
      const exported = await cli("agent", "export", "cli-reviewer", out);
      expect(exported.exitCode).toBe(0);
      expect(readFileSync(out, "utf8")).toBe(raw);
      expect((await cli("agent", "export", "cli-reviewer", out)).exitCode).not.toBe(0);
      expect((await cli("agent", "export", "cli-reviewer", join(dir, "x.md"))).exitCode).not.toBe(
        0,
      );
    } finally {
      if (previousHome === undefined) delete process.env[homeKey];
      else process.env[homeKey] = previousHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("orc agent-package import then export reproduces the package files", async () => {
    const dir = scratch("orc-cli-pkg-");
    process.env.ORC_PACKAGES_DIR = join(dir, "packages");
    try {
      const pkg = join(dir, "pkg");
      mkdirSync(join(pkg, "references"), { recursive: true });
      const manifest =
        "name: cli-pkg\nversion: '1.0.0'\ndescription: CLI package\ntargets: [claude, codex]\n";
      writeFileSync(join(pkg, "apm.yml"), manifest);
      writeFileSync(join(pkg, "references", "policy.md"), "Policy text\n");

      const imported = await cli("agent-package", "import", pkg);
      expect(imported.stderr).toBe("");
      expect(imported.exitCode).toBe(0);
      expect(imported.stdout).toMatch(/^Shared cli-pkg@1\.0\.0: 1 supporting files at /);
      expect(readFileSync(join(dir, "packages", "cli-pkg", "apm.yml"), "utf8")).toBe(manifest);

      const listed = await cli("agent-package", "list");
      expect(listed.stdout).toContain("cli-pkg@1.0.0");

      const out = join(dir, "exported");
      const exported = await cli("agent-package", "export", "cli-pkg", out);
      expect(exported.exitCode).toBe(0);
      expect(readFileSync(join(out, "apm.yml"), "utf8")).toBe(manifest);
      expect(readFileSync(join(out, "references", "policy.md"), "utf8")).toBe("Policy text\n");
      expect((await cli("agent-package", "export", "cli-pkg", out)).exitCode).not.toBe(0);
    } finally {
      delete process.env.ORC_PACKAGES_DIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI - project archive", () => {
  test("orc project archive sets the status and restore brings it back", async () => {
    const added = await cli("--json", "project", "add", "cli-archive-test");
    expect(added.stderr).toBe("");
    expect(added.exitCode).toBe(0);
    const archived = await cli("project", "archive", "cli-archive-test");
    expect(archived.exitCode).toBe(0);
    expect(archived.stdout).toMatch(/^Archived: cli-archive-test \[/);
    const shown = JSON.parse((await cli("--json", "project", "show", "cli-archive-test")).stdout);
    expect(shown.project.status).toBe("archived");
    const listed = JSON.parse(
      (await cli("--json", "project", "list", "--status", "archived")).stdout,
    );
    expect(listed.projects.map((p: { name: string }) => p.name)).toContain("cli-archive-test");

    const restored = await cli("--json", "project", "restore", "cli-archive-test");
    expect(JSON.parse(restored.stdout).status).toBe("active");
  });

  test("orc project archive fails for an unknown project", async () => {
    const result = await cli("project", "archive", "cli-no-such-project");
    expect(result.stderr).toContain("Project not found: cli-no-such-project");
    expect(result.exitCode).toBe(1);
  });
});

describe("CLI - error paths fail loudly", () => {
  async function run(args: string[], env: Record<string, string | undefined> = {}) {
    const home = scratch("orc-cli-errors-");
    try {
      const proc = Bun.spawn(["bun", "--no-env-file", CLI, "--port", String(port), ...args], {
        timeout: 15000,
        env: {
          ...process.env,
          ORC_HOME: home,
          ORC_ACTIVE_PROJECT: undefined,
          ORC_API_PORT: String(port),
          ORC_API_SECRET: SECRET,
          ...env,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { stdout, stderr, exitCode: await proc.exited };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  test("a missing task exits 1, as JSON under --json", async () => {
    const show = await run(["task", "show", "NOPE01"]);
    expect(show.stderr).toContain("Task not found: NOPE01");
    expect(show.exitCode).toBe(1);
    expect((await run(["task", "update", "NOPE01", "--status", "done"])).exitCode).toBe(1);
    const json = await run(["--json", "task", "show", "NOPE01"]);
    expect(JSON.parse(json.stderr)).toEqual({ error: "Task not found: NOPE01" });
    expect(json.exitCode).toBe(1);
  });

  test("an API error prints its message, not the raw object", async () => {
    const bad = { ORC_API_SECRET: "wrong-secret" };
    const plain = await run(["task", "list", "--no-project"], bad);
    expect(plain.stderr.trim()).toBe("Error: Unauthorized");
    expect(plain.exitCode).toBe(1);
    const json = await run(["--json", "task", "list", "--no-project"], bad);
    expect(JSON.parse(json.stderr)).toEqual({ error: "Unauthorized" });
    const status = await run(["status"], bad);
    expect(status.stdout).not.toContain("Jobs:");
    expect(status.stderr).toContain("Unauthorized");
    expect(status.exitCode).toBe(1);
  });

  test("channels list honors --json and says when there are none", async () => {
    const listed = await api<unknown[]>("/channels");
    const json = await run(["--json", "channels", "list"]);
    expect(JSON.parse(json.stdout)).toEqual(listed);
    const empty = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json([]) });
    try {
      const plain = await run(["--port", String(empty.port), "channels", "list"], {
        ORC_API_PORT: String(empty.port),
      });
      expect(plain.stdout.trim()).toBe("No channel connections.");
      expect(plain.exitCode).toBe(0);
    } finally {
      empty.stop(true);
    }
  });

  test("kb list and kb search without a project fail like task list", async () => {
    for (const args of [
      ["kb", "list"],
      ["kb", "search", "anything"],
      ["task", "list"],
    ]) {
      const result = await run(args);
      expect(result.stderr).toContain("No project set");
      expect(result.exitCode).toBe(1);
    }
  });

  test("flow list writes no ANSI codes when piped", async () => {
    const result = await run(["flow", "list"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("orc-default");
    expect(result.stdout).not.toContain("\x1b[");
  });
});
