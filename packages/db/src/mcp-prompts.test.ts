import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { globalConfigPath, resetConfig } from "@orcai/core/config";
import { DEFAULT_MCP_PROMPTS, type McpPrompt } from "@orcai/core/mcp-prompts";
import shippedPrompts from "./__fixtures__/shipped-prompts-0.1.92.json";
import {
  importConfigMcpPrompts,
  installMcpPrompts,
  McpPromptStore,
  promptHash,
  SHIPPED_PROMPT_HASHES,
} from "./mcp-prompts";

const original = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ORC_HOME: process.env.ORC_HOME,
};
const home = mkdtempSync(join(tmpdir(), "orc-prompts-"));

function restore(key: "HOME" | "USERPROFILE" | "ORC_HOME") {
  if (original[key] === undefined) delete process.env[key];
  else process.env[key] = original[key];
}

beforeAll(() => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ORC_HOME = join(home, ".orc");
  mkdirSync(join(home, ".orc"));
  resetConfig();
});

afterAll(() => {
  restore("HOME");
  restore("USERPROFILE");
  restore("ORC_HOME");
  resetConfig();
  rmSync(home, { recursive: true, force: true });
});

const shipped = shippedPrompts as McpPrompt[];

test("upgrade refreshes every untouched shipped prompt", () => {
  expect(shipped.map((p) => p.name)).toEqual(DEFAULT_MCP_PROMPTS.map((p) => p.name));
  const db = freshDb();
  const store = new McpPromptStore(db);
  store.replace(shipped);
  installMcpPrompts(db);
  expect(store.list()).toEqual(DEFAULT_MCP_PROMPTS);
  db.close();
});

test.each(["title", "description", "content"] as const)(
  "upgrade keeps every shipped prompt whose %s was edited",
  (field) => {
    const db = freshDb();
    const store = new McpPromptStore(db);
    const edited = shipped.map((p) => ({ ...p, [field]: `${p[field]} mine` }));
    store.replace(edited);
    installMcpPrompts(db);
    expect(store.list()).toEqual(edited);
    db.close();
  },
);

test("every current prompt is recorded as shipped, so the next change can refresh it", () => {
  for (const prompt of DEFAULT_MCP_PROMPTS)
    expect({ [prompt.name]: SHIPPED_PROMPT_HASHES[prompt.name]?.at(-1) }).toEqual({
      [prompt.name]: promptHash(prompt),
    });
});

test("upgrade replaces only untouched built-ins", () => {
  const db = freshDb();
  const store = new McpPromptStore(db);
  const prompts = store.list().filter((p) => p.name !== "skill");
  for (const row of prompts) {
    if (row.name === "memory")
      row.content = row.content.replace(
        "otherwise clarify project scope before sharing and keep private notes private",
        "otherwise the active project applies",
      );
    if (row.name === "kb") row.title = "Custom title";
  }
  store.replace(prompts);
  installMcpPrompts(db);
  const expected = DEFAULT_MCP_PROMPTS.find((p) => p.name === "memory");
  if (!expected) throw new Error("Missing memory prompt");
  expect(store.get("memory")).toEqual(expected);
  expect(store.get("kb")?.title).toBe("Custom title");
  expect(store.get("skill")).toBeNull();
  db.close();
});

function freshDb() {
  const sqlite = new Database(":memory:");
  installMcpPrompts(sqlite);
  return sqlite;
}

describe("MCP prompt store", () => {
  test("seeds built-ins once, so deleting one sticks across restarts", () => {
    const sqlite = freshDb();
    const store = new McpPromptStore(sqlite);
    expect(store.list()).toEqual(DEFAULT_MCP_PROMPTS);
    store.replace(DEFAULT_MCP_PROMPTS.slice(1));
    installMcpPrompts(sqlite);
    expect(store.list().map((p) => p.name)).not.toContain("render-ui");
  });

  test("keeps the given order and rejects duplicates", () => {
    const store = new McpPromptStore(freshDb());
    const [a, b] = DEFAULT_MCP_PROMPTS as [
      (typeof DEFAULT_MCP_PROMPTS)[0],
      (typeof DEFAULT_MCP_PROMPTS)[0],
    ];
    expect(store.replace([b, a]).map((p) => p.name)).toEqual([b.name, a.name]);
    expect(store.get(a.name)).toEqual(a);
    expect(store.get("missing")).toBeNull();
    expect(() => store.replace([a, a])).toThrow();
    expect(store.list()).toHaveLength(2);
  });

  test("imports legacy config prompts once and removes the key", () => {
    writeFileSync(
      globalConfigPath(),
      JSON.stringify({
        api: { secret: "keep" },
        mcp: {
          default_mode: "full",
          prompts: [
            {
              name: "render-ui",
              title: "Mine",
              description: "",
              content: "Custom",
              include_ui_catalog: true,
            },
          ],
        },
      }),
    );
    resetConfig();
    const sqlite = freshDb();
    importConfigMcpPrompts(sqlite);
    const store = new McpPromptStore(sqlite);
    expect(store.get("render-ui")?.content).toBe("Custom\n\n{{ui_catalog}}");
    expect(store.list()).toHaveLength(DEFAULT_MCP_PROMPTS.length);
    const raw = JSON.parse(readFileSync(globalConfigPath(), "utf8"));
    expect(raw.mcp).toEqual({ default_mode: "full" });
    expect(raw.api.secret).toBe("keep");
    store.replace([]);
    importConfigMcpPrompts(sqlite);
    expect(store.list()).toEqual([]);
  });
});
