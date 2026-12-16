import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseMarkdownFrontmatter } from "@orcai/core/markdown-frontmatter";
import { createDb, getSqlite } from "../client.js";
import { GLOBAL_MEMORY, MemoryStore } from "../memories.js";
import {
  exportNativeMemories,
  importNativeMemories,
  listNativeMemorySources,
  nativeMemoryText,
  planMemoryExport,
  previewMemoryImport,
} from "../memory-transfer.js";

const root = mkdtempSync(join(tmpdir(), "orc-memory-transfer-"));
const previousConfig = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
const previousCodex = process.env.CODEX_HOME;
process.env.CODEX_HOME = join(root, "codex");
const backups: string[] = [];
const testing =
  "Run the full test suite before every merge and fix every failure, never dismiss one as pre-existing.";
const release = "Bump all package versions together, then run the release script with the OTP.";
let db: Database;
let store: MemoryStore;
let dir: string;
let counter = 0;

function file(name: string, description: string, body: string, extra = ""): void {
  writeFileSync(
    join(dir, `${name}.md`),
    `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}\n`,
  );
}

function statuses(): Record<string, string> {
  return Object.fromEntries(
    previewMemoryImport(db, "p1", dir).memories.map((memory) => [memory.name, memory.status]),
  );
}

beforeEach(() => {
  db = getSqlite(createDb(":memory:"));
  db.exec("INSERT INTO projects(id, name) VALUES ('p1', 'orc')");
  store = new MemoryStore(db, { maxContentChars: 800 });
  dir = join(root, `memory-${++counter}`);
  mkdirSync(dir, { recursive: true });
});

afterAll(() => {
  if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousConfig;
  if (previousCodex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodex;
  for (const backup of backups) rmSync(dirname(backup), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("native memory import", () => {
  test("should list the matching Claude folder first and hide other empty ones", () => {
    const projects = join(root, "claude", "projects");
    mkdirSync(join(projects, "C--Projects-other", "memory"), { recursive: true });
    mkdirSync(join(projects, "C--Projects-orc", "memory"), { recursive: true });
    mkdirSync(join(projects, "C--Temp-probe", "memory"), { recursive: true });
    writeFileSync(join(projects, "C--Projects-other", "memory", "a.md"), "x");
    writeFileSync(join(projects, "C--Projects-other", "memory", "MEMORY.md"), "x");
    const sources = listNativeMemorySources("orc");
    expect(sources.map((source) => [source.label, source.project_match, source.count])).toEqual([
      ["C--Projects-orc", true, 0],
      ["C--Projects-other", false, 1],
    ]);
  });

  test("should classify new, installed, near duplicates, conflicts and invalid files", () => {
    store.create({
      project_id: "p1",
      name: "testing",
      description: "Testing rule",
      content: testing,
    });
    store.create({
      project_id: "p1",
      name: "release",
      description: "Release flow",
      content: release,
    });
    store.create({
      project_id: "p1",
      name: "deploy",
      description: "Deploy",
      content: "Deploy with docker compose on the lab host after pulling the branch.",
    });
    file("testing", "Testing rule", testing);
    file("release", "Release flow", release.replace("together", "togther"));
    file("deploy", "Deploy", "Something unrelated about writing poems in the evening light.");
    file("testing-copy", "Testing rule", testing.replace("merge", "merg"));
    file("fresh", "Fresh memory", "A completely new memory about keyboard shortcuts.");
    writeFileSync(join(dir, "broken.md"), "---\nname: broken\n---\nno description");
    writeFileSync(join(dir, "MEMORY.md"), "- [testing](testing.md) — index");
    expect(statuses()).toEqual({
      broken: "invalid",
      deploy: "conflict",
      fresh: "new",
      release: "duplicate",
      testing: "installed",
      "testing-copy": "duplicate",
    });
    const copy = previewMemoryImport(db, "p1", dir).memories.find((m) => m.name === "testing-copy");
    expect(copy?.match).toMatchObject({ name: "testing", level: "near", where: "orc" });
  });

  test("should import new memories, replace only on request and skip near copies", () => {
    store.create({
      project_id: "p1",
      name: "release",
      description: "Release flow",
      content: release,
    });
    file("release", "Release flow", release.replace("together", "togther"));
    file("fresh", "Fresh memory", testing);
    file("fresh-twin", "Fresh memory", testing.replace("suite", "suit"));
    file(
      "feedback_style",
      "Style",
      "Prefer small focused functions.",
      "metadata:\n  type: feedback\n",
    );
    const result = importNativeMemories(db, "p1", dir, [
      { name: "release" },
      { name: "fresh" },
      { name: "fresh-twin" },
      { name: "feedback-style" },
      { name: "missing" },
    ]);
    expect(result.imported).toEqual(["fresh", "feedback-style"]);
    expect(result.replaced).toEqual([]);
    expect(result.skipped.map((item) => item.name)).toEqual(["release", "fresh-twin", "missing"]);
    expect(result.skipped[1]?.reason).toBe("Same as fresh, imported in this batch");
    expect(store.get("p1", "fresh").content).toBe(testing);
    const replaced = importNativeMemories(db, "p1", dir, [{ name: "release", replace: true }]);
    expect(replaced.replaced).toEqual(["release"]);
    expect(store.get("p1", "release").content).toContain("togther");
  });

  test("should mark files that map to one name and over-long content as invalid", () => {
    file("one_name", "First", "First body");
    file("one-name", "Second", "Second body");
    file("long", "Long", "x".repeat(900));
    const memories = previewMemoryImport(db, "p1", dir, store).memories;
    expect(memories.every((memory) => memory.status === "invalid")).toBe(true);
    expect(memories.find((memory) => memory.name === "long")?.error).toContain("800");
  });

  test("should list the Codex notes folder of the memory store Codex uses", () => {
    const codex = join(root, "codex");
    mkdirSync(join(codex, "memories_v2"), { recursive: true });
    expect(listNativeMemorySources("orc")[1]).toEqual({
      agent: "codex",
      label: "Codex notes",
      dir: join(codex, "memories_v2", "extensions", "ad_hoc", "notes"),
      count: 0,
      project_match: false,
    });
    mkdirSync(join(codex, "memories"), { recursive: true });
    expect(listNativeMemorySources("orc")[1]?.dir).toBe(
      join(codex, "memories", "extensions", "ad_hoc", "notes"),
    );
    rmSync(codex, { recursive: true, force: true });
  });

  test("should read plain Codex notes by heading and drop the date stamp from the name", () => {
    writeFileSync(
      join(dir, "2026-10-23T17-38-43Z-orc-release-protocol.md"),
      `# ORC release protocol\n\n${release}\n`,
    );
    writeFileSync(join(dir, "20260916-122754-lab-lessons.md"), `## Lab lessons\n${testing}`);
    writeFileSync(join(dir, "loose.md"), "Text before any heading\n# Late heading\nbody");
    writeFileSync(
      join(dir, "2026-10-28T01-00-17-ui-preference.md"),
      "User preference update, requested on 2026-10-28:\n\nKeep the UI compact.",
    );
    const memories = previewMemoryImport(db, "p1", dir, store).memories;
    expect(
      memories.map((memory) => [memory.name, memory.status, memory.description, memory.error]),
    ).toEqual([
      ["orc-release-protocol", "new", "ORC release protocol", undefined],
      ["ui-preference", "new", "User preference update, requested on 2026-10-28", undefined],
      ["lab-lessons", "new", "Lab lessons", undefined],
      ["loose", "new", "Text before any heading", undefined],
    ]);
    importNativeMemories(db, "p1", dir, [{ name: "orc-release-protocol" }]);
    expect(store.get("p1", "orc-release-protocol")).toMatchObject({
      description: "ORC release protocol",
      content: release,
    });
  });

  test("should reject relative folders and unknown projects", () => {
    expect(() => previewMemoryImport(db, "p1", "relative")).toThrow("absolute");
    expect(() => previewMemoryImport(db, "nope", dir)).toThrow();
  });
});

describe("native memory export", () => {
  test("should write Claude memory files, index them and round-trip as installed", () => {
    store.create({
      project_id: "p1",
      name: "testing",
      description: "Testing: rule",
      content: testing,
    });
    const target = join(root, "claude", "projects", "C--Projects-orc", "memory");
    rmSync(target, { recursive: true, force: true });
    const plan = planMemoryExport(db, "p1", target);
    expect(plan.index).toBe(true);
    expect(plan.memories.map((item) => item.status)).toEqual(["new"]);
    const result = exportNativeMemories(db, "p1", target);
    expect(result.exported.map((item) => item.name)).toEqual(["testing"]);
    expect(result.index_updated).toBe(true);
    const written = parseMarkdownFrontmatter(readFileSync(join(target, "testing.md"), "utf8"));
    expect(written.fields).toEqual({ name: "testing", description: "Testing: rule" });
    expect(written.body).toBe(testing);
    expect(readFileSync(join(target, "MEMORY.md"), "utf8")).toContain(
      "- [testing](testing.md) — Testing: rule",
    );
    const again = previewMemoryImport(db, "p1", target).memories;
    expect(again.map((memory) => memory.status)).toEqual(["installed"]);
    expect(exportNativeMemories(db, "p1", target).skipped[0]?.reason).toBe(
      "Already identical in the folder",
    );
  });

  test("should write Codex notes without an index and edit an existing note in place", () => {
    store.create({
      project_id: "p1",
      name: "release",
      description: "Release flow",
      content: release,
    });
    const notes = join(root, "codex-home", "memories", "extensions", "ad_hoc", "notes");
    mkdirSync(notes, { recursive: true });
    const stamped = join(notes, "2026-10-23T17-38-43Z-release.md");
    writeFileSync(stamped, `# Release flow\n\n${release.replace("together", "togther")}\n`);
    const plan = planMemoryExport(db, "p1", notes);
    expect(plan.index).toBe(false);
    expect(plan.memories[0]).toMatchObject({ status: "near", file: stamped, can_overwrite: true });
    const result = exportNativeMemories(db, "p1", notes, { overwrite: ["release"] });
    if (result.exported[0]?.backup) backups.push(result.exported[0].backup);
    expect(result.exported[0]).toMatchObject({ file: stamped, replaced: true });
    expect(existsSync(join(notes, "MEMORY.md"))).toBe(false);
    expect(previewMemoryImport(db, "p1", notes).memories[0]?.status).toBe("installed");
  });

  test("should replace a near copy only on request, keeping its other frontmatter and a backup", () => {
    store.create({
      project_id: "p1",
      name: "release",
      description: "Release flow",
      content: release,
    });
    file("Release", "Release flow", release.replace("script", "scirpt"), "type: project\n");
    const plan = planMemoryExport(db, "p1", dir);
    expect(plan.index).toBe(false);
    expect(plan.memories[0]).toMatchObject({ status: "near", can_overwrite: true });
    expect(exportNativeMemories(db, "p1", dir).exported).toEqual([]);
    const result = exportNativeMemories(db, "p1", dir, { overwrite: ["release"] });
    const exported = result.exported[0];
    expect(exported).toMatchObject({ name: "release", replaced: true });
    backups.push(exported?.backup as string);
    expect(readFileSync(exported?.backup as string, "utf8")).toContain("scirpt");
    const written = parseMarkdownFrontmatter(readFileSync(join(dir, "Release.md"), "utf8"));
    expect(written.fields).toEqual({
      name: "Release",
      description: "Release flow",
      type: "project",
    });
    expect(written.body).toBe(release);
    expect(existsSync(join(dir, "MEMORY.md"))).toBe(false);
  });

  test("should flag the same memory under another file name as a duplicate", () => {
    store.create({
      project_id: "p1",
      name: "testing",
      description: "Testing rule",
      content: testing,
    });
    file("qa_rule", "Testing rule", testing);
    const item = planMemoryExport(db, "p1", dir).memories[0];
    expect(item).toMatchObject({
      status: "duplicate",
      match: { name: "qa-rule", level: "identical" },
    });
    expect(exportNativeMemories(db, "p1", dir).exported).toEqual([]);
    const forced = exportNativeMemories(db, "p1", dir, { overwrite: ["testing"] });
    expect(forced.exported[0]).toMatchObject({ name: "testing", replaced: false });
  });

  test("should quote YAML-sensitive descriptions", () => {
    const text = nativeMemoryText("x", "a: b # c", "body");
    expect(parseMarkdownFrontmatter(text).fields.description).toBe("a: b # c");
    expect(() => planMemoryExport(db, "p1", dir, ["missing"])).toThrow();
  });
});

test("should import explicitly selected shared facts without copying local or private notes", () => {
  file("eta-zone", "timezone", testing);
  file("personal", "private", release);
  const selection = [{ name: "eta-zone" }];
  expect(() =>
    importNativeMemories(db, GLOBAL_MEMORY, dir, selection, { author: "operator" }),
  ).toThrow("verified writer");
  const operator = new MemoryStore(db, { principal: { kind: "operator" } });
  expect(importNativeMemories(db, GLOBAL_MEMORY, dir, selection, {}, operator).imported).toEqual([
    "eta-zone",
  ]);
  expect(store.list(GLOBAL_MEMORY).map((row) => row.name)).toEqual(["eta-zone"]);
  expect(store.list("p1")).toEqual([]);
  expect(store.history(GLOBAL_MEMORY, "eta-zone")[0]?.author).toBe("operator");
});
