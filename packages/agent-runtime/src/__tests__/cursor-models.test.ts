import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { resetConfig } from "@orcai/core/config";
import { hostSpawn } from "@orcai/core/exec-host";
import { closeDb, createTestDb } from "@orcai/db/client";
import { probeCursorModels } from "../acp.js";
import { CURSOR_CAPABILITIES } from "../capabilities.js";
import { endStdin, writeToStdin } from "../io.js";
import { cursorModelCatalog, discoverCursorModels } from "../models.js";

const saved = { db: process.env.ORC_DB_PATH, rules: process.env.ORC_RULES_ENABLED };
beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  process.env.ORC_RULES_ENABLED = "false";
  resetConfig();
  createTestDb();
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    const name = key === "db" ? "ORC_DB_PATH" : "ORC_RULES_ENABLED";
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  closeDb();
  resetConfig();
});

const EXACT = [
  { modelId: "default[]", name: "Auto" },
  { modelId: "grok-4.7[context=256k,reasoning_effort=high,fast=true]", name: "grok-4.7" },
  { modelId: "grok-4.7[context=1m,reasoning_effort=low,fast=false]", name: "grok-4.7" },
];

function peerSource(wireFile: string, cwdFile: string, withModels: boolean): string {
  return `import {createInterface} from 'node:readline';
import {writeFileSync,appendFileSync} from 'node:fs';
if(process.argv.includes('--version')){console.log('fake-cursor 1');process.exit(0);}
if(process.argv.includes('--hold-open'))setTimeout(()=>{},8000);
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
const models=${JSON.stringify(EXACT)};
const select={id:'model',name:'Model',category:'model',type:'select',currentValue:models[1].modelId,options:models.map(m=>({value:m.modelId,name:m.name}))};
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);appendFileSync(${JSON.stringify(wireFile)},line+'\\n');
  if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,mcpCapabilities:{http:true,sse:true},promptCapabilities:{image:true},sessionCapabilities:{list:{}}}}});
  else if(m.method==='session/new'){
    writeFileSync(${JSON.stringify(cwdFile)},m.params.cwd);
    emit({id:m.id,result:{sessionId:'probe-ses',configOptions:[select],${withModels ? "models:{currentModelId:models[1].modelId,availableModels:models}," : ""}}});
  }
  else if(m.method==='session/prompt')emit({id:m.id,error:{code:-32600,message:'A model probe must never start a turn'}});
  else if(m.method)emit({id:m.id,error:{code:-32601,message:'Method not found: '+m.method}});
}`;
}

const owned: string[] = [];
afterAll(() => {
  for (const cwd of owned.splice(0))
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function fakeCursor(
  cwd: string,
  withModels = true,
): { wireFile: string; cwdFile: string; script: string } {
  const wireFile = join(cwd, "wire.ndjson");
  const cwdFile = join(cwd, "probe-cwd.txt");
  const source = join(cwd, "cursor-agent.ts");
  writeFileSync(source, `#!/usr/bin/env bun\n${peerSource(wireFile, cwdFile, withModels)}`, {
    mode: 0o755,
  });
  let script = source;
  if (process.platform === "win32") {
    script = join(cwd, "cursor-agent.exe");
    expect(
      Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
        timeout: 30_000,
      }).exitCode,
    ).toBe(0);
  }
  return { wireFile, cwdFile, script };
}

function workspace(prefix: string): string {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  owned.push(cwd);
  return cwd;
}

test("the Cursor probe reads exact advertised ids and never starts a turn", async () => {
  const cwd = workspace("orc-cursor-probe-");
  const { wireFile, script } = fakeCursor(cwd);
  const probe = await probeCursorModels({ cwd, providerExecutable: script });
  expect(probe.sessionId).toBe("probe-ses");
  expect(probe.models).toEqual(EXACT.map(({ modelId, name }) => ({ id: modelId, name })));
  const methods = readFileSync(wireFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).method);
  expect(methods).toEqual(["initialize", "session/new"]);
});

test("the probe falls back to the model select option when models is absent", async () => {
  const cwd = workspace("orc-cursor-probe-select-");
  const { script } = fakeCursor(cwd, false);
  const { models } = await probeCursorModels({ cwd, providerExecutable: script });
  expect(models.map((choice) => choice.id)).toEqual(EXACT.map((model) => model.modelId));
});

test("the catalog keeps exact ids and distinguishes variants that share a display name", () => {
  const catalog = cursorModelCatalog(EXACT.map(({ modelId, name }) => ({ id: modelId, name })));
  expect(catalog.map((model) => model.id)).toEqual(EXACT.map((model) => model.modelId));
  expect(catalog.find((model) => model.id === "default[]")?.label).toBe("Auto");
  expect(catalog.filter((model) => model.label.startsWith("grok-4.7["))).toHaveLength(2);
  expect(cursorModelCatalog([{ id: "bad id", name: "Bad" }])).toEqual([]);
});

test.skipIf(!Bun.which("cursor-agent"))(
  "a real cursor-agent advertises exactly the capabilities ORC declares",
  async () => {
    const cwd = workspace("orc-cursor-real-");
    const child = await hostSpawn({ kind: "local" }, ["cursor-agent", "acp"], {
      cwd,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const output = new WritableStream<Uint8Array>({
      write: (data) => writeToStdin(child.proc.stdin, data),
      close: () => endStdin(child.proc.stdin),
    });
    const connection = client({ name: "orc-test" }).connect(
      ndJsonStream(output, child.proc.stdout as ReadableStream<Uint8Array>),
    );
    try {
      const initialized = await connection.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "orc", version: "1" },
        clientCapabilities: { elicitation: { form: {} } },
      });
      expect(initialized.protocolVersion).toBe(PROTOCOL_VERSION);
      const native = initialized.agentCapabilities;
      expect(native?.loadSession).toBe(CURSOR_CAPABILITIES.resume);
      expect(native?.promptCapabilities?.image).toBe(CURSOR_CAPABILITIES.images);
      expect(native?.mcpCapabilities?.http).toBe(CURSOR_CAPABILITIES.mcp);
      expect(native?.sessionCapabilities?.list).toBeDefined();
      expect(native?.sessionCapabilities?.fork ?? null).toBeNull();
      expect(native?.sessionCapabilities?.delete ?? null).toBeNull();
    } finally {
      if (process.platform === "win32" && child.proc.exitCode === null) {
        Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(child.proc.pid)], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          timeout: 5000,
          windowsHide: true,
        });
      }
      connection.close();
      endStdin(child.proc.stdin);
      const kill = setTimeout(() => child.kill(), 1000);
      await child.proc.exited.catch(() => {});
      clearTimeout(kill);
    }
  },
  30_000,
);

test("model discovery probes a throwaway folder, not the conversation's project", async () => {
  const cwd = workspace("orc-cursor-discovery-");
  const { cwdFile, script } = fakeCursor(cwd);
  let executable = script;
  if (process.platform === "win32") {
    // Keep a child holding the probe cwd after stdin closes, like the Cursor launcher.
    executable = join(cwd, "cursor-agent.cmd");
    writeFileSync(executable, '@echo off\r\n"%~dp0cursor-agent.exe" --hold-open %*\r\n');
  }
  const models = await discoverCursorModels(
    { kind: "local" },
    {
      id: "cursor-discovery",
      name: "Cursor discovery",
      agent: "cursor",
      enabled: true,
      executable,
      model: "",
      environment: [],
    },
  );
  expect(models.map((model) => model.id)).toEqual(EXACT.map((model) => model.modelId));
  const probeCwd = readFileSync(cwdFile, "utf8");
  expect(probeCwd).not.toBe(cwd);
  expect(probeCwd).toContain("orc-cursor-models-");
  expect(existsSync(probeCwd)).toBe(false);
});

test("model discovery removes the probe session and reuses the catalog for one Cursor version and home", async () => {
  const cwd = workspace("orc-cursor-cache-");
  const { wireFile, script } = fakeCursor(cwd);
  const config = join(cwd, "cursor-config");
  const probeSession = join(config, "acp-sessions", "probe-ses");
  mkdirSync(probeSession, { recursive: true });
  const profile = {
    id: "cursor-cache",
    name: "Cursor cache",
    agent: "cursor",
    enabled: true,
    executable: script,
    environment: [{ name: "CURSOR_CONFIG_DIR", value: config, secret: false }],
  } as unknown as Parameters<typeof discoverCursorModels>[1];
  const first = await discoverCursorModels({ kind: "local" }, profile);
  expect(first.map((model) => model.id)).toEqual(EXACT.map((model) => model.modelId));
  expect(existsSync(probeSession)).toBe(false);
  expect(existsSync(config)).toBe(true);
  expect(await discoverCursorModels({ kind: "local" }, profile)).toEqual(first);
  const sessions = readFileSync(wireFile, "utf8")
    .trim()
    .split("\n")
    .filter((line) => JSON.parse(line).method === "session/new");
  expect(sessions).toHaveLength(1);
});
