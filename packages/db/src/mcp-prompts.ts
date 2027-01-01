import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { globalConfigPath, updateGlobalConfig } from "@orcai/core/config";
import {
  DEFAULT_MCP_PROMPTS,
  type McpPrompt,
  McpPromptListSchema,
  McpPromptSchema,
} from "@orcai/core/mcp-prompts";

/** Every version ORC has shipped, so an unedited copy can be refreshed. Append, never remove. */
export const SHIPPED_PROMPT_HASHES: Record<string, readonly string[]> = {
  "render-ui": [
    "7aec5d57668f96126014eea54d6ce4c6e0e1c6e7f1c24b2421799b38ce689a30",
    "9bdba5f06af0d17b51721bac84d058344c78560f325eb097779149e7b73a0b8e",
    "1bb071a4dcdd3e557a510a2936887f2a72b6f4cca4f53d37aab25a9d1798fdbe",
    "07b1dcea165dfa2a2aafcbe8a31036ca1e3b877163a51fd4cf9dde8a5d3d8f2b",
    "0e920d877036ffe7553b7aa339f95290408fc05bab062c9400db8713cededac0",
  ],
  "create-task": [
    "7fee4925b3aa873f47227fbd180a4efa4ecb76491c7904b72b416bd1990e3812",
    "323e10a00bc174a94b08d060f9cf52084e1438876307196bc9dc1d078f3c6838",
    "14d99a0eb9836a120f334a76b13fbe2d59387f75e92e69c89fbb955f53740d20",
    "0a29eaee946b29cac4f962bf1920dd8a5e90f75f2019bea0194ed0e01c522872",
  ],
  scratchpad: [
    "02bcfb11f958272d5511254823ae4a3a5d2610a2752646aa88f13770fa9f29e1",
    "e53a4e5a6acb939f4d70f43377377bd0198d6f0598a27acfadc1075445685413",
    "b6adbde3627801b809be32ce0ac2b8a809d0aeb44b9ccc42baf1aab77335b1a8",
    "b72ff43d212b044e414f96ce8c81fb18b12a8b19534fde734782d015580ffb26",
  ],
  memory: [
    "8a121d57f5e5a02f4c732c156b3826d134dd3c47c122d20b6137fdf0ca6d858f",
    "dd341ed2f6c901c611c650dbb915440bee1ed4acb8714e742972d1f0c15f9808",
  ],
  kb: [
    "1a0115c74b6cd4c831a4887cebec330b8c523e23e8287ab16aa33ad89519af95",
    "0678fdb0b4328fb9392016c831e533a132ba9ee787768e458c8f81065568e70a",
    "9daec83437130095f7702f757eb76785f64df0f73c11e6546652d576ff2ef07f",
    "a62eae4e7c705e3d3069eab85c89886361d1bd3e466847c44ee2156ab59c05d3",
  ],
  skill: [
    "8aa027512a971cd125840c7298024c3139653c0c50ab2861f0f275fe84c13dc1",
    "4203e3d860b7514841f052e6f95d836b4b2a356032ec25668b15642c418c5e5c",
    "15c72dd14c7275f038b4f0cf1307745cc89c72ff93cd808935ccd3248cc129ca",
    "258826a323b266d82aa7dfd121331b3bf06bdcb78abe323e2e12bfe53031bc6d",
    "236a6ab403506b05bef0105f79634f79dd066866917c8e72bbbea988378cd735",
  ],
  "need-attention": [
    "7079258c53d9e391fc81426b7678de1a06dc2820cd9a6eeda1d910a94e61dbb6",
    "b80f40b3333442aa2d68445c9188a43c279493460fa3bc4c63def8f7326e46de",
    "54b5d3a8fedc771516b3e93b91c60b5ce037949a9404e9465c3fdf6d50d25ff6",
  ],
  agents: [
    "9f708ca586f6fa96a503c3c226d16be3c09c3fd5f2bc9306a5a398bb392b0da7",
    "f01351efaf7173ff5f27b4563e1b85e38399bc3394ddba5eb63f97c86f50bb3f",
    "c90277661299ad5f8d374b408f8b188eab22d0532e1053c9a1941fea4fea101d",
  ],
};

export function promptHash({ title, description, content }: McpPrompt): string {
  return Bun.SHA256.hash(JSON.stringify([title, description, content]), "hex");
}

/** Built-ins are seeded only when the table is first created, so deleting one sticks. */
export function installMcpPrompts(sqlite: Database): void {
  const exists = sqlite
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mcp_prompts'")
    .get();
  if (exists) {
    sqlite
      .transaction(() => {
        const store = new McpPromptStore(sqlite);
        for (const prompt of DEFAULT_MCP_PROMPTS) {
          const row = store.get(prompt.name);
          if (!row || promptHash(row) === promptHash(prompt)) continue;
          if (SHIPPED_PROMPT_HASHES[row.name]?.includes(promptHash(row)))
            sqlite.run(
              "UPDATE mcp_prompts SET title=?, description=?, content=?, updated_at=unixepoch() WHERE name=?",
              [prompt.title, prompt.description, prompt.content, row.name],
            );
        }
      })
      .immediate();
    return;
  }
  sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE mcp_prompts (
        name TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        position INTEGER NOT NULL,
        updated_at INTEGER NOT NULL DEFAULT (unixepoch())
      );
    `);
    new McpPromptStore(sqlite).replace(DEFAULT_MCP_PROMPTS);
  })();
}

/**
 * Prompts lived in config.json `mcp.prompts` until 0.1.57. Moves them into the table once, keeps
 * built-ins the saved list lacked, then drops the key so the file no longer shadows the table.
 */
export function importConfigMcpPrompts(sqlite: Database): void {
  const path = globalConfigPath();
  if (!existsSync(path)) return;
  const raw = JSON.parse(readFileSync(path, "utf8")) as { mcp?: { prompts?: unknown } };
  if (!Array.isArray(raw.mcp?.prompts)) return;
  const saved = (raw.mcp.prompts as Record<string, unknown>[]).map(
    ({ include_ui_catalog, ...prompt }) =>
      McpPromptSchema.parse({
        ...prompt,
        content: include_ui_catalog ? `${prompt.content}\n\n{{ui_catalog}}` : prompt.content,
      }),
  );
  const names = new Set(saved.map((prompt) => prompt.name));
  new McpPromptStore(sqlite).replace([
    ...saved,
    ...DEFAULT_MCP_PROMPTS.filter((prompt) => !names.has(prompt.name)),
  ]);
  updateGlobalConfig((config) => {
    delete (config.mcp as Record<string, unknown> | undefined)?.prompts;
  });
}

export class McpPromptStore {
  constructor(private readonly sqlite: Database) {}

  list(): McpPrompt[] {
    return this.sqlite
      .query<McpPrompt, []>(
        "SELECT name, title, description, content FROM mcp_prompts ORDER BY position, name",
      )
      .all();
  }

  get(name: string): McpPrompt | null {
    return (
      this.sqlite
        .query<McpPrompt, [string]>(
          "SELECT name, title, description, content FROM mcp_prompts WHERE name=?",
        )
        .get(name) ?? null
    );
  }

  /** The settings form edits the list as a whole; order is kept as given. */
  replace(prompts: McpPrompt[]): McpPrompt[] {
    const parsed = McpPromptListSchema.parse(prompts);
    this.sqlite.transaction(() => {
      this.sqlite.exec("DELETE FROM mcp_prompts");
      const insert = this.sqlite.prepare(
        "INSERT INTO mcp_prompts (name, title, description, content, position) VALUES (?, ?, ?, ?, ?)",
      );
      parsed.forEach((prompt, index) => {
        insert.run(prompt.name, prompt.title, prompt.description, prompt.content, index);
      });
    })();
    return this.list();
  }
}
