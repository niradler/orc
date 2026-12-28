import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalConfigPath } from "@orcai/core/config";
import {
  getUserSkillsDir,
  readSkill,
  reloadCache,
  type SkillFull,
} from "@orcai/core/skill-service";
import { getSqlite } from "@orcai/db/client";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = setupTestApp();
  reloadCache();
});

afterAll(() => {
  teardownTestApp();
});

// ─── GET /skills ─────────────────────────────────────────────────────────────

describe("GET /skills", () => {
  test("lists built-in skills", async () => {
    const res = await req(app, "GET", "/skills");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      skills: { name: string; source: string }[];
    };
    expect(body.skills.length).toBeGreaterThan(0);
    const names = body.skills.map((s) => s.name);
    expect(names).toContain("orc-sdlc");
    expect(names).toContain("orc-platform");
  });

  test("filters by source=builtin", async () => {
    const res = await req(app, "GET", "/skills?source=builtin");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: { source: string }[] };
    expect(body.skills.every((s) => s.source === "builtin")).toBe(true);
  });

  test("keyword search with q param", async () => {
    const res = await req(app, "GET", "/skills?q=sdlc");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: { name: string }[] };
    expect(body.skills.some((s) => s.name.includes("sdlc"))).toBe(true);
  });

  test("returns empty for no match", async () => {
    const res = await req(app, "GET", "/skills?q=xyznonexistent123");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: unknown[] };
    expect(body.skills).toEqual([]);
  });

  test("reload=true forces cache rebuild", async () => {
    const res = await req(app, "GET", "/skills?reload=true");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { skills: unknown[] };
    expect(body.skills.length).toBeGreaterThan(0);
  });
});

// ─── GET /skills/:name ──────────────────────────────────────────────────────

describe("GET /skills/:name", () => {
  test("reads a built-in skill", async () => {
    const res = await req(app, "GET", "/skills/orc-sdlc");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      name: string;
      content: string;
      references: unknown[];
    };
    expect(body.name).toBe("orc-sdlc");
    expect(body.content).toBe((readSkill("orc-sdlc") as SkillFull).content);
    expect(Array.isArray(body.references)).toBe(true);
  });

  test("returns 404 for nonexistent skill", async () => {
    const res = await req(app, "GET", "/skills/nonexistent-xyz");
    expect(res.status).toBe(404);
  });

  test("content excludes frontmatter", async () => {
    const res = await req(app, "GET", "/skills/orc-sdlc");
    const body = (await res.json()) as { content: string };
    expect(body.content).not.toMatch(/^---\r?\n/);
    expect(body.content).not.toContain("name: orc-sdlc");
  });
});

describe("skill read counts", () => {
  type Listed = {
    skills: {
      name: string;
      read_count: number;
      ref_read_count: number;
      reads_by_source: Record<string, number>;
    }[];
  };

  test("should attribute reads to the X-Orc-Source caller", async () => {
    await req(app, "GET", "/skills/orc-platform", undefined, { "X-Orc-Source": "cli" });
    await req(app, "GET", "/skills/orc-platform", undefined, { "X-Orc-Source": "ui" });
    await req(app, "GET", "/skills/orc-platform", undefined, { "X-Orc-Source": "something-else" });
    await req(app, "GET", "/skills/orc-platform");
    await req(app, "GET", "/skills/does-not-exist-xyz", undefined, { "X-Orc-Source": "cli" });
    const res = await req(app, "GET", "/skills?q=orc-platform");
    const skill = ((await res.json()) as Listed).skills.find((s) => s.name === "orc-platform");
    expect(skill?.reads_by_source).toEqual({ mcp: 0, cli: 1, api: 2, ui: 1 });
    expect(skill?.read_count).toBe(3);
  });
});

describe("local agent skills", () => {
  test("should list agents with per-skill import status", async () => {
    const res = await req(app, "GET", "/skills/local-agents");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { agents: { id: string; skills: { status: string }[] }[] };
    expect(Array.isArray(body.agents)).toBe(true);
  });

  test("should skip unknown skills and reject empty selections", async () => {
    const res = await req(app, "POST", "/skills/local-agents/import", {
      skills: [{ agent: "no-such-agent", name: "nothing" }],
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({
      imported: [],
      skipped: [{ agent: "no-such-agent", name: "nothing", reason: "Skill not found" }],
    });
    const empty = await req(app, "POST", "/skills/local-agents/import", { skills: [] });
    expect(empty.status).toBe(400);
  });
});

describe("skill folder import and export", () => {
  const name = `api-transfer-${process.pid}`;
  const root = mkdtempSync(join(tmpdir(), "orc-api-skill-transfer-"));
  const entry = `---\nname: ${name}\ndescription: API transfer test skill\n---\nFollow the API transfer checklist carefully and report every step.\n`;

  afterAll(() => {
    rmSync(join(getUserSkillsDir(), name), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    reloadCache();
  });

  test("should import from a folder, export it back and report it identical", async () => {
    mkdirSync(join(root, "source", "nested", name), { recursive: true });
    writeFileSync(join(root, "source", "nested", name, "SKILL.md"), entry);
    const listing = await req(
      app,
      "GET",
      `/skills/local-agents?path=${encodeURIComponent(join(root, "source"))}`,
    );
    expect(listing.status).toBe(200);
    const [folder] = (
      (await listing.json()) as {
        agents: Array<{ id: string; skills: Array<{ name: string; status: string }> }>;
      }
    ).agents;
    expect(folder?.id).toBe("folder");
    expect(folder?.skills.find((skill) => skill.name === name)?.status).toBe("new");
    const imported = await req(app, "POST", "/skills/local-agents/import", {
      skills: [{ agent: "folder", name }],
      folder: join(root, "source"),
    });
    expect(((await imported.json()) as { imported: Array<{ name: string }> }).imported).toEqual([
      expect.objectContaining({ name }),
    ]);
    const target = { path: join(root, "target") };
    const preview = await req(app, "POST", "/skills/export/preview", { target, names: [name] });
    expect(
      ((await preview.json()) as { skills: Array<{ status: string }> }).skills[0]?.status,
    ).toBe("new");
    const exported = await req(app, "POST", "/skills/export", { target, names: [name] });
    expect(exported.status).toBe(200);
    expect(readFileSync(join(root, "target", name, "SKILL.md"), "utf8")).toBe(entry);
    const again = await req(app, "POST", "/skills/export/preview", { target, names: [name] });
    expect(((await again.json()) as { skills: Array<{ status: string }> }).skills[0]?.status).toBe(
      "identical",
    );
  });

  test("should reject relative folders and ORC's own skills folder", async () => {
    const relative = await req(app, "GET", "/skills/local-agents?path=relative");
    expect(relative.status).toBe(400);
    const own = await req(app, "POST", "/skills/export", { target: { path: getUserSkillsDir() } });
    expect(own.status).toBe(400);
    const missing = await req(app, "POST", "/skills/export", {
      target: { path: join(root, "x") },
      names: ["no-such-skill-xyz"],
    });
    expect(missing.status).toBe(404);
  });
});

describe("GET /skills/project-folders", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "orc-api-project-folders-")));
  const repo = join(root, "repo");
  const projectId = `pf${process.pid}`;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], { stdio: "ignore", timeout: 30_000 });

  afterAll(() => {
    getSqlite().query("DELETE FROM gateway_sessions WHERE project_id = ?").run(projectId);
    getSqlite().query("DELETE FROM projects WHERE id = ?").run(projectId);
    rmSync(root, { recursive: true, force: true });
  });

  test("should map local session folders and worktrees to the repo's agent skill folders", async () => {
    mkdirSync(join(repo, ".claude", "skills", "deploy"), { recursive: true });
    writeFileSync(join(repo, ".claude", "skills", "deploy", "SKILL.md"), "# deploy\n");
    mkdirSync(join(repo, "sub"));
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    git("worktree", "add", "-q", join(root, "wt"));
    const sqlite = getSqlite();
    sqlite.query("INSERT INTO projects (id, name) VALUES (?, ?)").run(projectId, `pf-${projectId}`);
    sqlite
      .query(
        "INSERT OR IGNORE INTO bridge_chats (id, platform, chat_id) VALUES ('pf-chat', 'web', 'pf')",
      )
      .run();
    const session = sqlite.query(
      "INSERT INTO gateway_sessions (id, chat_id, backend, mode, cwd, project_id, execution_host) VALUES (?, 'pf-chat', 'claude', 'chat', ?, ?, ?)",
    );
    session.run(`${projectId}-a`, join(repo, "sub"), projectId, null);
    session.run(`${projectId}-b`, join(root, "wt"), projectId, null);
    session.run(`${projectId}-c`, join(root, "missing"), projectId, null);
    session.run(`${projectId}-d`, join(root, "wt"), projectId, "lab");

    const res = await req(app, "GET", `/skills/project-folders?project_id=${projectId}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      projects: Array<{
        root: string;
        folders: Array<{ agent: string; dir: string; skills: number }>;
      }>;
    };
    expect(body.projects.map((project) => project.root.toLowerCase())).toEqual([
      repo.toLowerCase(),
    ]);
    const folders = body.projects[0]?.folders ?? [];
    expect(folders.find((folder) => folder.agent === "claude")).toMatchObject({ skills: 1 });
    expect(folders.find((folder) => folder.agent === "agents")?.dir.toLowerCase()).toBe(
      join(repo, ".agents", "skills").toLowerCase(),
    );
  });
});

// ─── POST /skills ────────────────────────────────────────────────────────────

describe("POST /skills", () => {
  const TEST_NAME = "test-api-create";
  const skillDir = join(getUserSkillsDir(), TEST_NAME);

  afterAll(() => {
    rmSync(skillDir, { recursive: true, force: true });
    reloadCache();
  });

  test("creates a new user skill", async () => {
    const content = `---
name: ${TEST_NAME}
description: Created via API test
---

API test body.`;

    const res = await req(app, "POST", "/skills", { name: TEST_NAME, content });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      name: string;
      source: string;
      content: string;
    };
    expect(body.name).toBe(TEST_NAME);
    expect(body.source).toBe("user");
    expect(body.content).toBe("API test body.");
  });

  test("created skill appears in list", async () => {
    const res = await req(app, "GET", "/skills?reload=true");
    const body = (await res.json()) as { skills: { name: string }[] };
    expect(body.skills.some((s) => s.name === TEST_NAME)).toBe(true);
  });

  test("rejects a description over 300 characters", async () => {
    const res = await req(app, "POST", "/skills", {
      name: "long-description-skill",
      content: `---
name: long-description-skill
description: ${"a".repeat(301)}
---
Body`,
    });
    expect(res.status).toBe(400);
  });

  test("rejects duplicate name", async () => {
    const res = await req(app, "POST", "/skills", {
      name: TEST_NAME,
      content: `---\nname: ${TEST_NAME}\n---\ndup`,
    });
    expect(res.status).toBe(409);
  });

  test("rejects empty name", async () => {
    const res = await req(app, "POST", "/skills", {
      name: "",
      content: "---\nname: x\n---\nbody",
    });
    expect(res.status).toBe(400);
  });

  test("rejects empty content", async () => {
    const res = await req(app, "POST", "/skills", { name: "foo", content: "" });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /skills/:name", () => {
  let originalConfig: string | undefined;
  beforeAll(() => {
    originalConfig = existsSync(globalConfigPath())
      ? readFileSync(globalConfigPath(), "utf8")
      : undefined;
  });
  afterAll(() => {
    if (originalConfig !== undefined) writeFileSync(globalConfigPath(), originalConfig);
    else if (existsSync(globalConfigPath())) unlinkSync(globalConfigPath());
  });

  test("deletes a user skill and clears its hidden entry", async () => {
    const name = "test-api-delete";
    await req(app, "POST", "/skills", {
      name,
      content: `---\nname: ${name}\ndescription: Delete via API test\n---\nBody`,
    });
    await req(app, "PUT", "/skills/settings/visibility", { hidden_skills: [name] });

    const res = await req(app, "DELETE", `/skills/${name}`);
    expect(res.status).toBe(204);
    expect(existsSync(join(getUserSkillsDir(), name))).toBe(false);
    expect((await req(app, "GET", `/skills/${name}`)).status).toBe(404);
    const visibility = (await (await req(app, "GET", "/skills/settings/visibility")).json()) as {
      hidden_skills: string[];
    };
    expect(visibility.hidden_skills).not.toContain(name);
  });

  test("refuses to delete built-in skills", async () => {
    const res = await req(app, "DELETE", "/skills/orc-sdlc");
    expect(res.status).toBe(400);
    expect(readSkill("orc-sdlc")).not.toBeNull();
  });

  test("returns 404 for unknown skills", async () => {
    expect((await req(app, "DELETE", "/skills/no-such-skill")).status).toBe(404);
  });
});

describe("multi-file skills API", () => {
  const name = `api-bundle-${process.pid}`;
  const invalidName = `${name}-invalid`;
  const content = `---\nname: ${name}\ndescription: Bundle\n---\nEntry instructions`;

  afterAll(() => {
    rmSync(join(getUserSkillsDir(), name), { recursive: true, force: true });
    reloadCache();
  });

  test("should create a bundle and load each resource on demand", async () => {
    const response = await req(app, "POST", "/skills", {
      name,
      content,
      files: [
        { path: "references/deep/guide.md", content: "Nested guide" },
        { path: "scripts/run.ts", content: "console.log('hello');" },
        { path: "assets/icon.bin", content: "AP8=", encoding: "base64" },
      ],
    });
    expect(response.status).toBe(201);
    expect((await response.json()).files).toHaveLength(3);
    const reopened = await req(app, "GET", `/skills/${name}`);
    expect((await reopened.json()).files).toHaveLength(3);
    for (const [path, content, encoding] of [
      ["references/deep/guide.md", "Nested guide", "utf8"],
      ["scripts/run.ts", "console.log('hello');", "utf8"],
      ["assets/icon.bin", "AP8=", "base64"],
    ]) {
      const resource = await req(
        app,
        "GET",
        `/skills/${name}?ref=${encodeURIComponent(path as string)}`,
      );
      expect(resource.status).toBe(200);
      expect(await resource.json()).toMatchObject({ content, encoding });
    }
  });

  test("should return 400 for unsafe paths and 404 for missing files", async () => {
    expect((await req(app, "GET", `/skills/${name}?ref=..%2Fsecret.md`)).status).toBe(400);
    expect((await req(app, "GET", `/skills/${name}?ref=scripts%2Fmissing.ts`)).status).toBe(404);
    const invalid = await req(app, "POST", "/skills", {
      name: invalidName,
      content: content.replace(name, invalidName),
      files: [{ path: "../escape.md", content: "escape" }],
    });
    expect(invalid.status).toBe(400);
    expect(
      (
        await req(app, "POST", "/skills", {
          name: invalidName,
          content: "plain Markdown",
        })
      ).status,
    ).toBe(400);
  });

  test("should require the configured API token for bundle reads and writes", async () => {
    expect((await app.request(`/api/skills/${name}`)).status).toBe(401);
    expect(
      (
        await app.request("/api/skills", {
          method: "POST",
          body: JSON.stringify({ name, content }),
          headers: { "Content-Type": "application/json" },
        })
      ).status,
    ).toBe(401);
  });
});

describe("PUT /skills/{name}/file", () => {
  const name = `api-file-write-${process.pid}`;
  afterAll(() => {
    rmSync(join(getUserSkillsDir(), name), { recursive: true, force: true });
    reloadCache();
  });

  test("should add a new supporting file only when expectedContent is null", async () => {
    const content = `---\nname: ${name}\ndescription: API file writes\n---\nBody`;
    expect((await req(app, "POST", "/skills", { name, content })).status).toBe(201);
    const body = { path: "scripts/new.py", content: "print(1)", expectedContent: null };
    const created = await req(app, "PUT", `/skills/${name}/file`, body, {
      "X-Orc-Source": "cli",
    });
    expect(created.status).toBe(200);
    expect((await created.json()).files.map((f: { name: string }) => f.name)).toContain(
      "scripts/new.py",
    );
    expect((await req(app, "PUT", `/skills/${name}/file`, body)).status).toBe(409);
    const audit = getSqlite()
      .query<{ action: string; actor: string }, [string]>(
        "SELECT action, actor FROM audit_log WHERE subject_ids=?",
      )
      .all(JSON.stringify([name]));
    expect(audit).toEqual([{ action: "skill.file_created", actor: "cli" }]);
  });
});
