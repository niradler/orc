import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalConfigPath, hiddenBuiltinSkills, updateGlobalConfig } from "@orcai/core/config";
import {
  getUserSkillsDir,
  listSkills,
  readSkill,
  reloadCache,
  type SkillRefContent,
} from "@orcai/core/skill-service";
import { getSqlite } from "@orcai/db/client";
import { SkillHistory } from "@orcai/db/skill-history";
import { executeTool } from "@orcai/mcp/tools";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;
let originalConfig: string | undefined;
const userSkillName = `visibility-user-${process.pid}`;
let createdVisibilitySkill = false;
beforeAll(() => {
  app = setupTestApp();
  originalConfig = existsSync(globalConfigPath())
    ? readFileSync(globalConfigPath(), "utf8")
    : undefined;
  reloadCache();
});
afterAll(() => {
  if (originalConfig !== undefined) writeFileSync(globalConfigPath(), originalConfig);
  else if (existsSync(globalConfigPath())) unlinkSync(globalConfigPath());
  rmSync(join(getUserSkillsDir(), userSkillName), { recursive: true, force: true });
  if (createdVisibilitySkill)
    rmSync(join(getUserSkillsDir(), "visibility"), { recursive: true, force: true });
  reloadCache();
  teardownTestApp();
});

test("should preserve named reads for a user skill called visibility", async () => {
  if (!readSkill("visibility")) {
    expect(
      (
        await req(app, "POST", "/skills", {
          name: "visibility",
          content:
            "---\nname: visibility\ndescription: Authored workflow\n---\nAuthored instructions",
        })
      ).status,
    ).toBe(201);
    createdVisibilitySkill = true;
  }
  expect((await (await req(app, "GET", "/skills/visibility?scope=global")).json()).name).toBe(
    "visibility",
  );
});

test("should default to visible and reject unauthenticated or invalid visibility writes", async () => {
  expect(
    (await req(app, "PUT", "/skills/settings/visibility", { hidden_builtins: [] })).status,
  ).toBe(200);
  expect(
    (
      await app.request("/api/skills/settings/visibility", {
        method: "PUT",
        body: JSON.stringify({ hidden_builtins: [] }),
        headers: { "Content-Type": "application/json" },
      })
    ).status,
  ).toBe(401);
  expect(
    (await req(app, "PUT", "/skills/settings/visibility", { hidden_builtins: ["missing"] })).status,
  ).toBe(400);
  expect(
    (
      await req(app, "PUT", "/skills/settings/visibility", {
        hidden_builtins: [],
        unexpected: true,
      })
    ).status,
  ).toBe(400);
  expect((await req(app, "GET", "/skills?include_hidden=false")).status).toBe(200);
  expect((await req(app, "GET", "/skills?include_hidden=invalid")).status).toBe(400);
});

test("should persist discovery visibility without changing reads, flows, user skills or unrelated config", async () => {
  updateGlobalConfig((raw) => {
    raw.visibility_test_marker = { value: "preserved" };
  });
  const flowsBefore = await (await req(app, "GET", "/flows")).json();
  const name = userSkillName;
  expect(
    (
      await req(app, "POST", "/skills", {
        name,
        content: `---\nname: ${name}\ndescription: User skill\n---\nUser instructions`,
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await req(app, "PUT", "/skills/settings/visibility", {
        hidden_builtins: ["orc-sdlc", "orc-platform", "orc-sdlc"],
      })
    ).status,
  ).toBe(200);
  const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8"));
  expect(raw.skills.hidden_builtins).toEqual(["orc-platform", "orc-sdlc"]);
  expect(raw.visibility_test_marker).toEqual({ value: "preserved" });
  const catalog = await (await req(app, "GET", "/skills?scope=global")).json();
  expect(catalog.skills.some((skill: { name: string }) => skill.name === "orc-sdlc")).toBe(false);
  expect(catalog.skills.some((skill: { name: string }) => skill.name === name)).toBe(true);
  expect(listSkills().some((skill) => skill.name === "orc-sdlc")).toBe(false);
  expect(await executeTool("skill_list", { scope: "global" })).not.toMatch(/^orc-sdlc\s/m);
  expect(await executeTool("skill_read", { name: "orc-sdlc", scope: "global" })).toContain(
    "# orc-sdlc",
  );
  expect(readSkill("orc-platform")).not.toBeNull();
  expect((await req(app, "GET", "/skills/orc-sdlc?scope=global&ref=SKILL.md")).status).toBe(200);
  const managed = await (await req(app, "GET", "/skills?include_hidden=true&scope=global")).json();
  expect(
    managed.skills.find((skill: { name: string }) => skill.name === "orc-sdlc").discovery_hidden,
  ).toBe(true);
  expect(await (await req(app, "GET", "/flows")).json()).toEqual(flowsBefore);
  // Simulate a separate MCP process having saved a new policy while API config is cached.
  updateGlobalConfig((config) => {
    config.skills = { hidden_builtins: ["orc-platform"] };
  });
  expect(await executeTool("skill_list", { scope: "global" })).toMatch(/^orc-sdlc\s/m);
  expect(await executeTool("skill_list", { scope: "global" })).not.toMatch(/^orc-platform\s/m);
});

test("should preserve global and project authored overrides during hide-all", async () => {
  const project = await (
    await req(app, "POST", "/projects", { name: `visibility-project-${process.pid}` })
  ).json();
  const history = new SkillHistory(getSqlite());
  for (const [name, project_id] of [
    ["orc-sdlc", null],
    ["orc-platform", project.id],
  ] as const) {
    const raw = readSkill(name, "SKILL.md") as SkillRefContent;
    history.update({
      skill_name: name,
      project_id,
      content: `${raw.content}\nAuthored override`,
      expected_content: raw.content,
      reason: "visibility preservation regression",
    });
  }
  const allBuiltins = listSkills({ source: "builtin", include_hidden: true }).map(
    (skill) => skill.name,
  );
  expect(
    (await req(app, "PUT", "/skills/settings/visibility", { hidden_builtins: allBuiltins })).status,
  ).toBe(200);
  const global = await executeTool("skill_list", { scope: "global" });
  expect(global).toContain("orc-sdlc");
  expect(global).not.toContain("orc-platform");
  const scoped = await executeTool("skill_list", { project: project.name });
  expect(scoped).toContain("orc-sdlc");
  expect(scoped).toContain("orc-platform");
  const apiScoped = await (await req(app, "GET", `/skills?project_id=${project.id}`)).json();
  expect(
    apiScoped.skills
      .filter((skill: { source: string }) => skill.source === "builtin")
      .map((skill: { name: string }) => skill.name),
  ).toEqual(["orc-platform", "orc-sdlc"]);
  expect(history.read("orc-platform", project.id)?.content).toContain("Authored override");
  const updated = history.read("orc-platform", project.id, "SKILL.md") as SkillRefContent;
  history.update({
    skill_name: "orc-platform",
    project_id: project.id,
    content: updated.content.replace(
      /description: .*\n/,
      "description: Unique authored visibility guidance\n",
    ),
    expected_content: updated.content,
    reason: "search uses effective description",
  });
  expect(
    await executeTool("skill_list", { project: project.name, q: "Unique authored visibility" }),
  ).toContain("orc-platform");
  expect(
    (await req(app, "PUT", "/skills/settings/visibility", { hidden_builtins: [] })).status,
  ).toBe(200);
  expect(listSkills({ source: "builtin" }).length).toBe(allBuiltins.length);
});

test("should retain retired hidden names during edits and fail loudly on corrupt config", async () => {
  updateGlobalConfig((raw) => {
    raw.skills = { hidden_builtins: ["retired-builtin"] };
  });
  expect(
    (
      await req(app, "PUT", "/skills/settings/visibility", {
        hidden_builtins: ["retired-builtin", "orc-sdlc"],
      })
    ).status,
  ).toBe(200);
  expect(hiddenBuiltinSkills()).toEqual(["orc-sdlc", "retired-builtin"]);
  const path = globalConfigPath();
  const saved = readFileSync(path, "utf8");
  try {
    writeFileSync(path, "{broken");
    expect(() => hiddenBuiltinSkills()).toThrow();
    expect(() => listSkills()).toThrow();
  } finally {
    writeFileSync(path, saved);
  }
});

test("should hide user and modified skills across discovery while preserving named reads and legacy policy", async () => {
  const name = userSkillName;
  const history = new SkillHistory(getSqlite());
  const original = history.read(name, null, "SKILL.md") as SkillRefContent;
  history.update({
    skill_name: name,
    project_id: null,
    content: `${original.content}\nModified globally`,
    expected_content: original.content,
    reason: "Verify modified skill visibility",
  });
  const project = await (
    await req(app, "POST", "/projects", { name: `all-skill-visibility-${process.pid}` })
  ).json();
  const scoped = history.read(name, project.id, "SKILL.md") as SkillRefContent;
  history.update({
    skill_name: name,
    project_id: project.id,
    content: `${scoped.content}\nModified for project`,
    expected_content: scoped.content,
    reason: "Verify scoped skill visibility",
  });
  const flows = await (await req(app, "GET", "/flows")).json();
  const saved = await req(app, "PUT", "/skills/settings/visibility", {
    hidden_skills: [name, "orc-sdlc", name],
  });
  expect(saved.status).toBe(200);
  expect((await saved.json()).hidden_skills).toEqual(["orc-sdlc", name].sort());
  expect(hiddenBuiltinSkills()).toEqual(["orc-sdlc", "retired-builtin"]);
  const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8"));
  expect(raw.skills.hidden_skills).toEqual(["orc-sdlc", name].sort());
  expect(raw.visibility_test_marker).toEqual({ value: "preserved" });
  expect(listSkills().some((skill) => skill.name === name)).toBe(false);
  for (const scope of [{ scope: "global" }, { project: project.name }]) {
    expect(await executeTool("skill_list", scope)).not.toContain(name);
    expect(await executeTool("skill_read", { ...scope, name })).toContain("Modified globally");
  }
  for (const query of ["scope=global", `project_id=${project.id}`]) {
    const catalog = await (await req(app, "GET", `/skills?${query}`)).json();
    expect(catalog.skills.some((skill: { name: string }) => skill.name === name)).toBe(false);
    const managed = await (await req(app, "GET", `/skills?include_hidden=true&${query}`)).json();
    const skill = managed.skills.find((skill: { name: string }) => skill.name === name);
    expect(skill.discovery_hidden).toBe(true);
    expect(skill.mutation).toBeDefined();
    expect((await req(app, "GET", `/skills/${name}?${query}&ref=SKILL.md`)).status).toBe(200);
  }
  expect(await (await req(app, "GET", "/flows")).json()).toEqual(flows);
  expect(
    (await req(app, "PUT", "/skills/settings/visibility", { hidden_skills: ["missing"] })).status,
  ).toBe(400);
  expect((await req(app, "PUT", "/skills/settings/visibility", {})).status).toBe(400);
  expect(
    (
      await app.request("/api/skills/settings/visibility", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hidden_skills: [] }),
      })
    ).status,
  ).toBe(401);
  expect((await req(app, "PUT", "/skills/settings/visibility", { hidden_skills: [] })).status).toBe(
    200,
  );
  expect(await executeTool("skill_list", { project: project.name })).toContain(name);
});
