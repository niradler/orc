// Writes the API's OpenAPI document from this checkout, without a running daemon.
// Usage: bun scripts/dump-openapi.ts <out.json>
import { writeFileSync } from "node:fs";
import { resetConfig } from "@orcai/core/config";
import { closeDb, createTestDb } from "@orcai/db/client";
import { createApp } from "../src/server.js";

const out = process.argv[2];
if (!out) throw new Error("Usage: bun scripts/dump-openapi.ts <out.json>");

process.env.ORC_API_SECRET = "dump-openapi";
process.env.ORC_DB_PATH = ":memory:";
resetConfig();
createTestDb();
try {
  const res = await createApp().request("/openapi.json", {
    headers: { Authorization: "Bearer dump-openapi" },
  });
  if (!res.ok) throw new Error(`openapi.json answered ${res.status}`);
  const document = `${JSON.stringify(await res.json(), null, 2)}\n`;
  if (out === "-") process.stdout.write(document);
  else writeFileSync(out, document);
} finally {
  closeDb();
}
