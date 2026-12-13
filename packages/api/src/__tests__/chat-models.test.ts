import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatModelsSchema } from "@orc/core/chat";
import { readProviderSettings, saveProviderSettings } from "@orc/core/provider-service";
import { setupTestApp, teardownTestApp } from "./helpers";

// Windows keeps the probe executable locked until the process fully exits;
// Bun ignores rmSync maxRetries, so retry EBUSY like teardownTestApp does.
async function removeTree(dir: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY" || attempt >= 30) throw error;
      await Bun.sleep(100);
    }
  }
}

test("catalogs share in-flight probes, retry busy scopes and keep successful results during failures", async () => {
  // Ambient ANTHROPIC_* settings would inject extra models into the claude catalog.
  const ambient = [
    "ANTHROPIC_MODEL",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  ];
  const savedEnv = ambient.map((name) => [name, process.env[name]] as const);
  for (const name of ambient) delete process.env[name];
  const app = setupTestApp();
  const root = mkdtempSync(join(tmpdir(), "orc-model-catalog-"));
  const source = join(root, "provider.ts");
  const executable = process.platform === "win32" ? join(root, "provider.exe") : source;
  const workspaces = ["one", "two", "three"].map((name) => {
    const dir = join(root, name);
    mkdirSync(dir);
    return dir;
  });
  writeFileSync(
    source,
    `#!/usr/bin/env bun
import { existsSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const emit = (msg) => console.log(JSON.stringify(msg));
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method === "initialize") { emit({ id: m.id, result: {} }); continue; }
  if (m.method !== "model/list" && m.type !== "control_request") continue;
  appendFileSync("probes", "started\\n");
  while (existsSync("hold")) await Bun.sleep(10);
  if (existsSync("fail")) process.exit(1);
  const id = existsSync("new") ? "new-model" : "first-model";
  if (m.method === "model/list")
    emit({ id: m.id, result: { data: [{ model: id, isDefault: true }] } });
  else
    emit({ type: "control_response", response: { request_id: m.request_id, subtype: "success",
      response: { models: [{ value: id, displayName: id }] } } });
}
`,
    { mode: 0o755 },
  );
  const realNow = Date.now.bind(Date);
  let clockOffset = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  const [one, two, three] = workspaces as [string, string, string];
  const read = async (agent: string, cwd: string, providerId?: string) => {
    const query = new URLSearchParams({ agent, cwd, host: "__local__" });
    if (providerId) query.set("providerId", providerId);
    const response = await app.request(`/api/chat/models?${query}`, {
      headers: { Authorization: "Bearer test-secret" },
    });
    expect(response.status).toBe(200);
    return ChatModelsSchema.parse(await response.json());
  };
  const waitFor = async (file: string) => {
    for (let i = 0; i < 200 && !existsSync(file); i++) await Bun.sleep(10);
    expect(existsSync(file)).toBe(true);
  };
  const requests: Promise<unknown>[] = [];
  try {
    if (process.platform === "win32")
      expect(
        Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", executable], {
          timeout: 30_000,
        }).exitCode,
      ).toBe(0);
    const settings = readProviderSettings();
    saveProviderSettings({
      ...settings,
      providers: settings.providers.map((profile) =>
        ["claude", "codex"].includes(profile.id) ? { ...profile, executable } : profile,
      ),
    });
    for (const dir of [one, two]) writeFileSync(join(dir, "hold"), "");
    const claude = read("claude", one);
    const codex = read("codex", two);
    requests.push(claude, codex);
    await Promise.all([waitFor(join(one, "probes")), waitFor(join(two, "probes"))]);
    const duplicate = read("claude", one, "claude");
    requests.push(duplicate);
    expect(await read("codex", three)).toEqual({ models: [], warning: null, refreshing: true });
    for (const dir of [one, two]) rmSync(join(dir, "hold"));
    expect(await duplicate).toEqual(await claude);
    expect(await Bun.file(join(one, "probes")).text()).toBe("started\n");
    expect((await codex).models).toEqual([
      { id: "first-model", label: "first-model", isDefault: true },
    ]);
    expect((await read("codex", three)).models[0]?.id).toBe("first-model");

    clockOffset += 120_001;
    writeFileSync(join(one, "fail"), "");
    const stale = await read("claude", one);
    expect(stale).toMatchObject({ models: [{ id: "first-model" }], refreshing: true });
    let latest = stale;
    for (let i = 0; i < 200 && latest.refreshing; i++) {
      await Bun.sleep(10);
      latest = await read("claude", one);
    }
    expect(latest.warning).toContain("last successful list");
    expect(latest.models[0]?.id).toBe("first-model");

    rmSync(join(one, "fail"));
    writeFileSync(join(one, "new"), "");
    clockOffset += 5_001;
    latest = await read("claude", one);
    for (let i = 0; i < 200 && latest.refreshing; i++) {
      await Bun.sleep(10);
      latest = await read("claude", one);
    }
    expect(latest).toEqual({ models: [{ id: "new-model", label: "new-model" }], warning: null });
  } finally {
    for (const dir of [one, two]) rmSync(join(dir, "hold"), { force: true });
    await Promise.allSettled(requests);
    clock.mockRestore();
    for (const [name, value] of savedEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    teardownTestApp();
    await removeTree(root);
  }
}, 45_000);
