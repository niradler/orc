import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentDefinition, agentDefinitionIds, agentFolder } from "@orc/core/agent-instance-files";
import { type AgentDefinition, AgentInventorySchema } from "@orc/core/agent-instances";
import { orcHome } from "@orc/core/home";
import { installationIdentity } from "@orc/core/installation";
import { SessionSpawnSchema } from "@orc/core/session-messages";
import { provisionAgents } from "../routes/agent-instances.js";
import { drainChatTurns } from "../routes/chat.js";
import { agentProfileInstructions } from "../sessions/agent-definitions.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
const original = process.env.ORC_PACKAGES_DIR;
beforeAll(() => {
  app = setupTestApp();
  process.env.ORC_PACKAGES_DIR = join(orcHome(), "packages");
  const directory = join(process.env.ORC_PACKAGES_DIR, "studio", ".apm", "agents");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "review.agent.md"),
    "---\ndescription: Check changes\n---\nReview the patch",
  );
  writeFileSync(
    join(process.env.ORC_PACKAGES_DIR, "studio", "apm.yml"),
    "name: studio\nversion: 1.0.0\ndescription: Test studio\n",
  );
});
afterAll(async () => {
  await drainChatTurns();
  if (original === undefined) delete process.env.ORC_PACKAGES_DIR;
  else process.env.ORC_PACKAGES_DIR = original;
  teardownTestApp();
});
test("installation identity survives reopen, requires explicit clone and refuses corrupt identity", () => {
  const identity = installationIdentity();
  expect(installationIdentity()).toEqual(identity);
  expect(() => installationIdentity(crypto.randomUUID())).toThrow();
  expect(installationIdentity(identity.id).id).not.toBe(identity.id);
  const path = join(orcHome(), "identity", "identity.json");
  const previous = readFileSync(path, "utf8");
  writeFileSync(path, "{}");
  expect(() => installationIdentity()).toThrow("Restore");
  expect(readFileSync(path, "utf8")).toBe("{}");
  writeFileSync(path, previous);
});
test("inventory is authenticated, keeps settings private and rejects stale edits", async () => {
  const errors: string[] = [];
  await provisionAgents((id) => errors.push(id));
  expect(errors).toEqual([]);
  const path = "/agent-instances";
  expect((await app.request(`/api${path}`)).status).toBe(401);
  const definition = {
    id: "reviewer",
    profile: "studio/review",
    settings: { model: "local-only" },
    allowedPeers: ["assistant"],
  };
  const url = `${path}/reviewer`;
  expect((await req(app, "PUT", url, { definition }, { "X-ORC-Session": "worker" })).status).toBe(
    403,
  );
  expect(
    (await req(app, "PUT", url, { definition: { ...definition, profile: "../outside" } })).status,
  ).toBe(400);
  expect(
    (await req(app, "PUT", url, { definition: { ...definition, allowedPeers: ["absent"] } }))
      .status,
  ).toBe(400);
  const created = await req(app, "PUT", url, { definition });
  expect(created.status).toBe(200);
  const previous = await created.json<AgentDefinition>();
  expect(agentProfileInstructions("reviewer")).toContain("Review the patch");
  const first = await (await req(app, "POST", `${url}/thread`)).json();
  expect(first.assistant.id).toBe("reviewer");
  const exported = await (await req(app, "GET", `${url}/export`)).json();
  expect(exported.allowedPeers).toEqual([]);
  expect(exported.settings.model).toBe("");
  expect(JSON.stringify(exported)).not.toContain(first.projectId);
  expect((await req(app, "PUT", url, { definition: exported, previous })).status).toBe(200);
  expect((await req(app, "PUT", url, { definition, previous })).status).toBe(409);
  await provisionAgents((id) => errors.push(id));
  expect(errors).toEqual([]);
  expect((await (await req(app, "POST", `${url}/thread`)).json()).id).toBe(first.id);
  const inventory = AgentInventorySchema.parse(await (await req(app, "GET", path)).json());
  expect(inventory.instances.map((entry) => entry.id)).toEqual(["assistant", "reviewer"]);
  const template = await (await req(app, "GET", "/agent-instances/assistant/export")).json();
  expect(template.profile).toBe("orc-assistant/assistant");
  expect(
    (
      await req(app, "PUT", "/agent-instances/second", {
        definition: { ...template, id: "second", routines: [] },
      })
    ).status,
  ).toBe(200);
  expect(agentProfileInstructions("second")).toContain("You are the ORC Assistant");
  const invalid = join(orcHome(), "persistents", "invalid");
  mkdirSync(invalid);
  writeFileSync(join(invalid, "instance.json"), "{");
  await provisionAgents((id) => errors.push(id));
  expect(errors).toEqual(["invalid"]);
  expect((await (await req(app, "GET", path)).json()).invalid).toEqual(["invalid"]);
  expect((await req(app, "POST", `${path}/invalid/thread`)).status).toBe(400);
});
test("new named homes use persistents, existing homes stay bound and duplicate ids are rejected", () => {
  expect(agentFolder("assistant")).toBe(join(orcHome(), "assistant"));
  expect(agentFolder("new-agent")).toBe(join(orcHome(), "persistents", "new-agent"));
  const id = "existing-reviewer";
  for (const parent of ["assistants", "persistents"]) {
    const folder = join(orcHome(), parent, id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "instance.json"), JSON.stringify({ id, profile: "studio/review" }));
    if (parent === "assistants") {
      expect(agentDefinition(id)?.scope).toBe(folder);
      expect(agentDefinitionIds()).toContain(id);
    }
  }
  expect(agentDefinitionIds().filter((key) => key === id)).toHaveLength(1);
  expect(() => agentDefinition(id)).toThrow("Duplicate persistent agent");
});
test("temporary worker selection keeps composer profile separate", () => {
  const input = { prompt: "review", inventory_agent: "studio/review", profile: "fast" };
  expect(SessionSpawnSchema.parse(input)).toMatchObject(input);
  expect(SessionSpawnSchema.safeParse({ ...input, inventory_agent: "../review" }).success).toBe(
    false,
  );
});
