import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import {
  getUserSkillsDir,
  readSkill,
  reloadCache,
  type SkillFull,
} from "@orcai/core/skill-service";
import { createTestDb, getSqlite } from "@orcai/db/client";
import { executeTool } from "../tools.js";

const originalActiveProject = process.env.ORC_ACTIVE_PROJECT;

beforeAll(() => {
  process.env.ORC_ACTIVE_PROJECT = "";
  resetConfig();
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
  reloadCache();
});

afterAll(() => {
  if (originalActiveProject === undefined) delete process.env.ORC_ACTIVE_PROJECT;
  else process.env.ORC_ACTIVE_PROJECT = originalActiveProject;
  resetConfig();
  delete process.env.ORC_DB_PATH;
});

// ─── skill_list ──────────────────────────────────────────────────────────────

describe("skill_list", () => {
  test("lists all built-in skills", async () => {
    const result = await executeTool("skill_list", { limit: 200 });
    expect(result).toContain("orc-sdlc");
    expect(result).toContain("orc-platform");
    expect(result).not.toContain("orc-worker-base");
    expect(result).not.toContain("orc-coder");
  });

  test("keyword search", async () => {
    const result = await executeTool("skill_list", { q: "sdlc" });
    expect(result).toContain("orc-sdlc");
    expect(result).not.toContain("orc-platform");
  });

  test("domain discovery finds the platform through metadata only", async () => {
    for (const q of [
      "memory",
      "tasks",
      "gateway",
      "embedding",
      "handoff",
      "CLI",
      "MCP",
      "SSH",
      "rules",
      "audit",
    ]) {
      const result = await executeTool("skill_list", { source: "builtin", q });
      expect(result).toContain("orc-platform");
      expect(result).not.toContain("orc-worker-base");
    }
  });

  test("returns message for no match", async () => {
    const result = await executeTool("skill_list", { q: "xyznonexistent123" });
    expect(result).toContain("No skills found");
  });

  test("reload rebuilds cache", async () => {
    const result = await executeTool("skill_list", { reload: true, q: "orc-sdlc" });
    expect(result).toContain("orc-sdlc");
  });
});

// ─── skill_read ──────────────────────────────────────────────────────────────

describe("skill_read", () => {
  test("reads a built-in skill", async () => {
    const result = await executeTool("skill_read", { name: "orc-sdlc" });
    expect(result).toContain("# orc-sdlc");
    expect(result).toContain((readSkill("orc-sdlc") as SkillFull).content);
  });

  test("returns not found message for nonexistent skill", async () => {
    const result = await executeTool("skill_read", { name: "nonexistent-xyz" });
    expect(result).toContain("Skill not found");
  });

  test("shows description in output", async () => {
    const result = await executeTool("skill_read", { name: "orc-sdlc" });
    expect(result).toContain((readSkill("orc-sdlc") as SkillFull).description);
  });
});

// ─── skill_create ────────────────────────────────────────────────────────────

describe("skill_create", () => {
  const TEST_NAME = "test-mcp-create";
  const skillDir = join(getUserSkillsDir(), TEST_NAME);

  afterAll(() => {
    rmSync(skillDir, { recursive: true, force: true });
    reloadCache();
  });

  test("creates a new user skill", async () => {
    const content = `---
name: ${TEST_NAME}
description: MCP test skill
---

MCP test body.`;

    const result = await executeTool("skill_create", {
      name: TEST_NAME,
      content,
    });
    expect(result).toContain("Created skill");
    expect(result).toContain(TEST_NAME);
  });

  test("created skill appears in skill_list", async () => {
    const result = await executeTool("skill_list", { reload: true, q: TEST_NAME });
    expect(result).toContain(TEST_NAME);
  });

  test("created skill is readable via skill_read", async () => {
    const result = await executeTool("skill_read", { name: TEST_NAME });
    expect(result).toContain("MCP test body");
  });

  test("returns error for duplicate", async () => {
    const result = await executeTool("skill_create", {
      name: TEST_NAME,
      content: `---\nname: ${TEST_NAME}\n---\ndup`,
    });
    expect(result).toContain("Error");
    expect(result).toContain("already exists");
  });
});

describe("skill_update supporting files", () => {
  const name = `mcp-file-write-${process.pid}`;
  afterAll(() => {
    rmSync(join(getUserSkillsDir(), name), { recursive: true, force: true });
    reloadCache();
  });

  test("should edit and add supporting files of an existing skill with audit", async () => {
    await executeTool("skill_create", {
      name,
      scope: "global",
      content: `---\nname: ${name}\ndescription: File writes\n---\nRun scripts/run.py`,
      files: [{ path: "scripts/run.py", content: "print('old')" }],
    });
    expect(
      await executeTool("skill_update", {
        skill_name: name,
        path: "scripts/run.py",
        content: "print('new')",
        expected_content: "print('old')",
        reason: "fix output",
      }),
    ).toContain("Updated scripts/run.py");
    expect(await executeTool("skill_read", { name, ref: "scripts/run.py" })).toContain(
      "print('new')",
    );
    expect(
      await executeTool("skill_update", {
        skill_name: name,
        path: "references/notes.md",
        content: "Notes",
        expected_content: null,
        reason: "add notes",
      }),
    ).toContain("Added references/notes.md");
    expect(await executeTool("skill_read", { name })).toContain("references/notes.md");
    const actions = getSqlite()
      .query<{ action: string; note: string }, [string]>(
        "SELECT action, note FROM audit_log WHERE subject_ids=? ORDER BY rowid",
      )
      .all(JSON.stringify([name]))
      .map((row) => `${row.action}:${row.note}`);
    expect(actions).toEqual(["skill.file_updated:fix output", "skill.file_created:add notes"]);
  });

  test("should reject stale, duplicate, SKILL.md and built-in writes", async () => {
    const write = (args: Record<string, unknown>) =>
      executeTool("skill_update", { skill_name: name, reason: "test", ...args });
    await expect(
      write({ path: "scripts/run.py", content: "x", expected_content: "print('old')" }),
    ).rejects.toThrow("changed since it was opened");
    await expect(
      write({ path: "scripts/run.py", content: "x", expected_content: null }),
    ).rejects.toThrow("already exists");
    await expect(write({ path: "SKILL.md", content: "x", expected_content: "" })).rejects.toThrow(
      "skill_update",
    );
    await expect(
      write({ path: "../escape.py", content: "x", expected_content: null }),
    ).rejects.toThrow("Invalid");
    await expect(
      executeTool("skill_update", {
        skill_name: "orc-sdlc",
        path: "references/x.md",
        content: "x",
        expected_content: null,
        reason: "test",
      }),
    ).rejects.toThrow("Built-in skills cannot be edited");
  });
});

describe("multi-file skills MCP", () => {
  const name = `mcp-bundle-${process.pid}`;
  afterAll(() => {
    rmSync(join(getUserSkillsDir(), name), { recursive: true, force: true });
    reloadCache();
  });

  test("should create a bundle, inventory resources and read a script without executing it", async () => {
    const project = `mcp-bundle-project-${process.pid}`;
    getSqlite().query("INSERT INTO projects(id,name) VALUES (?,?)").run(project, project);
    const created = await executeTool("skill_create", {
      name,
      project,
      content: `---\nname: ${name}\ndescription: Bundle\n---\nMain instructions`,
      files: [
        {
          path: "scripts/run.py",
          content: "raise RuntimeError('do not execute while reading')",
        },
        { path: "references/deep/guide.md", content: "Detailed guide" },
      ],
    });
    expect(created).toContain("Created skill");
    expect(await executeTool("skill_read", { name, scope: "global" })).toContain("Skill not found");
    const entry = await executeTool("skill_read", { name, project });
    expect(entry).toContain("scripts/run.py");
    expect(entry).toContain("references/deep/guide.md");
    expect(entry).not.toContain("raise RuntimeError");
    const script = await executeTool("skill_read", {
      name,
      project,
      ref: "scripts/run.py",
    });
    expect(script).toContain("raise RuntimeError");
    expect(
      await executeTool("skill_read", {
        name,
        project,
        ref: "references/deep/guide.md",
      }),
    ).toContain("Detailed guide");
  });
});
