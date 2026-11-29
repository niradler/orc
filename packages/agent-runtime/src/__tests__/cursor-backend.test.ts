import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfig } from "@orc/core/config";
import { closeDb, createTestDb } from "@orc/db/client";
import { CURSOR_CAPABILITIES, chatBackendFor } from "../capabilities.js";
import { createBackend, hasBackend } from "../index.js";
import type { AgentEvent, SessionOpts } from "../types.js";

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

/** The exact ids `cursor-agent acp` advertises; CLI-style names are not among them. */
const MODELS = [
  { modelId: "default[]", name: "Auto" },
  { modelId: "grok-4.7[context=256k,reasoning_effort=high,fast=true]", name: "grok-4.7" },
  { modelId: "claude-opus-5[thinking=true,context=300k,effort=high,fast=false]", name: "Auto" },
];
const MODES = [
  { value: "agent", name: "Agent" },
  { value: "plan", name: "Plan" },
  { value: "ask", name: "Ask" },
];

/**
 * A minimal `cursor-agent acp` peer shaped like the verified 2026.11.22 build:
 * loadSession, image prompts, HTTP+SSE MCP and session/list, but no fork and no
 * session/delete. It answers only advertised model values, exactly as the real
 * `session/set_config_option` does.
 */
function peerSource(wireFile: string, argvFile: string): string {
  return `import {createInterface} from 'node:readline';
import {writeFileSync,appendFileSync} from 'node:fs';
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
const models=${JSON.stringify(MODELS)};
const modes=${JSON.stringify(MODES)};
const configOptions=(mode,model)=>[
  {id:'mode',name:'Mode',category:'mode',type:'select',currentValue:mode,options:modes},
  {id:'model',name:'Model',category:'model',type:'select',currentValue:model,options:models.map(m=>({value:m.modelId,name:m.name}))},
];
let mode='agent';let model=models[1].modelId;let session='cursor-ses-1';let promptId;
writeFileSync(${JSON.stringify(argvFile)},JSON.stringify(process.argv.slice(2)));
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);appendFileSync(${JSON.stringify(wireFile)},line+'\\n');
  if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true,audio:false,embeddedContext:false},mcpCapabilities:{http:true,sse:true},sessionCapabilities:{list:{}}}}});
  else if(m.method==='session/new'){session='cursor-ses-'+Math.random().toString(36).slice(2,10);emit({id:m.id,result:{sessionId:session,modes:{currentModeId:mode,availableModes:modes.map(v=>({id:v.value,name:v.name}))},models:{currentModelId:model,availableModels:models},configOptions:configOptions(mode,model)}});}
  else if(m.method==='session/load'){session=m.params.sessionId;emit({id:m.id,result:{configOptions:configOptions(mode,model)}});}
  else if(m.method==='session/set_config_option'){
    const option=configOptions(mode,model).find(o=>o.id===m.params.configId);
    if(!option||!option.options.some(o=>o.value===m.params.value)){emit({id:m.id,error:{code:-32602,message:'Invalid value for '+m.params.configId+': '+m.params.value}});continue;}
    if(m.params.configId==='mode')mode=m.params.value;else model=m.params.value;
    emit({id:m.id,result:{configOptions:configOptions(mode,model)}});
  }
  else if(m.method==='session/fork'||m.method==='session/delete')emit({id:m.id,error:{code:-32601,message:'Method not found'}});
  else if(m.method==='session/prompt'){
    promptId=m.id;
    const text=(m.params.prompt??[]).map(p=>p.type==='text'?p.text:'').join('\\n');
    if(text.includes('APPROVE')){
      emit({id:'perm',method:'session/request_permission',params:{sessionId:session,toolCall:{toolCallId:'web_fetch_0',title:'Fetch https://example.com',kind:'fetch',status:'pending'},options:[{optionId:'allow-once',name:'Allow once',kind:'allow_once'},{optionId:'allow-always',name:'Allow always',kind:'allow_always'},{optionId:'reject-once',name:'Reject',kind:'reject_once'}]}});
      continue;
    }
    emit({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'tool_call',toolCallId:'call-1\\nfc_1',title:'Read file',kind:'read',status:'pending',rawInput:{path:'a.txt'}}}});
    emit({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'tool_call_update',toolCallId:'call-1\\nfc_1',status:'completed',rawOutput:{stdout:'ok'}}}});
    emit({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'CURSOR REPLY'}}}});
    emit({id:m.id,result:{stopReason:'end_turn'}});
  }
  else if(m.id==='perm'){
    emit({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'PERMISSION '+JSON.stringify(m.result)}}}});
    emit({id:promptId,result:{stopReason:'end_turn'}});
  }
  else if(m.method==='session/cancel'){}
  else if(m.method)emit({id:m.id,error:{code:-32601,message:'Method not found: '+m.method}});
}`;
}

const owned: string[] = [];
function workspace(prefix: string): string {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  owned.push(cwd);
  return cwd;
}
afterAll(() => {
  for (const cwd of owned.splice(0))
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

/** Writes the fake CLI and returns its path; Windows needs a compiled executable. */
function fakeCursor(cwd: string, wireFile: string, argvFile: string): string {
  const source = join(cwd, "cursor-agent.ts");
  writeFileSync(source, `#!/usr/bin/env bun\n${peerSource(wireFile, argvFile)}`, { mode: 0o755 });
  if (process.platform !== "win32") return source;
  const script = join(cwd, "cursor-agent.exe");
  expect(
    Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
      timeout: 30_000,
    }).exitCode,
  ).toBe(0);
  return script;
}

function wire(wireFile: string): { method?: string; params?: Record<string, unknown> }[] {
  return readFileSync(wireFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function startCursor(
  cwd: string,
  opts: Partial<SessionOpts> = {},
): Promise<{
  wireFile: string;
  argvFile: string;
  session: Awaited<ReturnType<ReturnType<typeof createBackend>["startSession"]>>;
}> {
  const wireFile = join(cwd, "wire.ndjson");
  const argvFile = join(cwd, "argv.json");
  const session = await createBackend("cursor").startSession({
    cwd,
    orcMcp: false,
    providerExecutable: fakeCursor(cwd, wireFile, argvFile),
    acpAgent: "cursor",
    ...opts,
  });
  return { wireFile, argvFile, session };
}

async function drain(session: {
  send(prompt: string): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
  respondPermission(id: string, result: "approved" | "denied" | "session"): void;
}): Promise<AgentEvent[]> {
  await session.send("hello");
  const events: AgentEvent[] = [];
  for await (const event of session.events()) {
    events.push(event);
    if (event.type === "permission_request")
      session.respondPermission(event.data.requestId, "approved");
    if (event.type === "result" || event.type === "error") break;
  }
  return events;
}

test("cursor is a registered direct-ACP backend with the builtin command", async () => {
  expect(hasBackend("cursor")).toBe(true);
  expect(chatBackendFor("cursor")).toBe("cursor");
  const backend = createBackend("cursor");
  expect(backend.name).toBe("cursor");
  expect(backend.capabilities).toEqual(CURSOR_CAPABILITIES);
  expect(backend.describe?.()).toMatchObject({ kind: "cli", source: "builtin" });
  // ACPX stays registered: conversations saved on it keep resuming there.
  expect(hasBackend("acpx")).toBe(true);
  expect(createBackend("acpx").name).toBe("acpx");

  const cwd = workspace("orc-cursor-preflight-");
  const script = fakeCursor(cwd, join(cwd, "wire.ndjson"), join(cwd, "argv.json"));
  expect(await backend.preflight({ providerExecutable: script })).toEqual({ ok: true });
  const missing = await backend.preflight({ providerExecutable: join(cwd, "absent") });
  expect(missing.ok).toBe(false);
  expect(missing.error).toContain("Cursor Agent CLI is not installed");
});

test("an acp_commands.cursor override routes new chats through the generic ACP backend", () => {
  const base = loadConfig();
  loadConfig({
    agent_loop: {
      ...base.agent_loop,
      acp_commands: {
        ...(base.agent_loop.acp_commands ?? {}),
        cursor: { command: "cursor-agent", args: ["acp"] },
      },
    },
  });
  try {
    expect(chatBackendFor("cursor")).toBe("acp");
  } finally {
    resetConfig();
  }
});

test("the cursor handshake confirms resume, images, MCP and plan, and claims nothing unproven", async () => {
  const cwd = workspace("orc-cursor-negotiate-");
  const { argvFile, wireFile, session } = await startCursor(cwd);
  try {
    expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual(["acp"]);
    expect(session.capabilities).toMatchObject({
      source: "negotiated",
      resume: true,
      images: true,
      mcp: true,
      modelSelection: true,
      approvals: true,
      interrupt: true,
      permissionModes: ["default", "plan"],
    });
    expect(session.capabilities).toMatchObject({
      fork: false,
      steering: false,
      livePermissions: false,
      rollback: false,
      // Cursor asks through its own extension, never a form ORC could render.
      questions: false,
    });
    expect(session.capabilities?.subagents ?? false).toBe(false);
    // Cursor already starts in agent mode, so a default chat writes no mode change.
    expect(
      wire(wireFile).some(
        (frame) =>
          frame.method === "session/set_config_option" &&
          (frame.params as { configId?: string })?.configId === "mode",
      ),
    ).toBe(false);
    expect(session.getRuntimeSessionId?.()).toMatch(/^cursor-ses-/);
  } finally {
    await session.close();
  }
});

test("plan mode reaches Cursor as its own config option", async () => {
  const cwd = workspace("orc-cursor-plan-");
  const { wireFile, session } = await startCursor(cwd, { permissionMode: "plan" });
  try {
    const modeSet = wire(wireFile).find(
      (frame) =>
        frame.method === "session/set_config_option" &&
        (frame.params as { configId?: string })?.configId === "mode",
    );
    expect((modeSet?.params as { value?: string })?.value).toBe("plan");
  } finally {
    await session.close();
  }
});

test("only an exact advertised model id is accepted; a CLI-style name fails the session", async () => {
  const cwd = workspace("orc-cursor-model-");
  const exact = MODELS[1]?.modelId ?? "";
  const { wireFile, session } = await startCursor(cwd, { model: exact });
  try {
    const modelSet = wire(wireFile).find(
      (frame) =>
        frame.method === "session/set_config_option" &&
        (frame.params as { configId?: string })?.configId === "model",
    );
    expect((modelSet?.params as { value?: string })?.value).toBe(exact);
  } finally {
    await session.close();
  }
  const rejected = workspace("orc-cursor-model-reject-");
  await expect(startCursor(rejected, { model: "grok-4.7-low" })).rejects.toThrow(
    /session\/set_config_option failed/,
  );
});

test("a saved Cursor conversation resumes through session/load, never session/new", async () => {
  const cwd = workspace("orc-cursor-resume-");
  const wireFile = join(cwd, "wire.ndjson");
  const argvFile = join(cwd, "argv.json");
  const session = await createBackend("cursor").resumeSession("cursor-ses-saved", {
    cwd,
    orcMcp: false,
    providerExecutable: fakeCursor(cwd, wireFile, argvFile),
    acpAgent: "cursor",
  });
  try {
    const frames = wire(wireFile);
    expect(frames.some((frame) => frame.method === "session/new")).toBe(false);
    const load = frames.find((frame) => frame.method === "session/load");
    expect((load?.params as { sessionId?: string })?.sessionId).toBe("cursor-ses-saved");
    expect(session.getRuntimeSessionId?.()).toBe("cursor-ses-saved");
  } finally {
    await session.close();
  }
});

test("ORC's scoped HTTP MCP server is offered to Cursor in session/new", async () => {
  const cwd = workspace("orc-cursor-mcp-");
  const { wireFile, session } = await startCursor(cwd, {
    orcMcp: true,
    orcPreviewSessionId: "chat-thread-cursor",
  });
  try {
    const created = wire(wireFile).find((frame) => frame.method === "session/new");
    const servers = (
      created?.params as { mcpServers?: { name: string; type: string; url: string }[] }
    )?.mcpServers;
    const orc = servers?.find((server) => server.name === "orc");
    expect(orc?.type).toBe("http");
    expect(new URL(orc?.url ?? "").searchParams.get("session")).toBe("chat-thread-cursor");
  } finally {
    await session.close();
  }
});

test("a Cursor approval reaches ORC and its answer returns to the agent", async () => {
  const cwd = workspace("orc-cursor-approval-");
  const { session } = await startCursor(cwd);
  try {
    await session.send("APPROVE please");
    let answered = false;
    const text: string[] = [];
    for await (const event of session.events()) {
      if (event.type === "permission_request") {
        expect(event.data.allowSession).toBe(true);
        session.respondPermission(event.data.requestId, "approved");
        answered = true;
      }
      if (event.type === "text") text.push(event.data);
      if (event.type === "result" || event.type === "error") break;
    }
    expect(answered).toBe(true);
    expect(text.join("")).toContain('"optionId":"allow-once"');
  } finally {
    await session.close();
  }
});

test("a Cursor turn streams its tool call and reply without a native question guard", async () => {
  const cwd = workspace("orc-cursor-turn-");
  const { session } = await startCursor(cwd);
  try {
    const events = await drain(session);
    expect(events.some((event) => event.type === "tool_use")).toBe(true);
    expect(
      events
        .filter((event) => event.type === "text")
        .map((event) => event.data)
        .join(""),
    ).toBe("CURSOR REPLY");
    expect(events.at(-1)?.type).toBe("result");
  } finally {
    await session.close();
  }
});
