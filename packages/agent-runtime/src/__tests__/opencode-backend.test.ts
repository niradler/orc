import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resetConfig } from "@orcai/core/config";
import { closeDb, createTestDb } from "@orcai/db/client";
import { chatBackendFor, OPENCODE_CAPABILITIES } from "../capabilities.js";
import { createBackend } from "../index.js";
import type { AgentEvent, SessionOpts } from "../types.js";

const saved = {
  db: process.env.ORC_DB_PATH,
  rules: process.env.ORC_RULES_ENABLED,
};
beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  process.env.ORC_RULES_ENABLED = "false";
  resetConfig();
  createTestDb();
});
afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key === "db" ? "ORC_DB_PATH" : "ORC_RULES_ENABLED"];
    else process.env[key === "db" ? "ORC_DB_PATH" : "ORC_RULES_ENABLED"] = value;
  closeDb();
  resetConfig();
});

/** A minimal `opencode acp` peer: records its argv, answers the handshake and exercises forms. */
function peerSource(argvFile: string): string {
  return `import {createInterface} from 'node:readline';
import {writeFileSync,appendFileSync} from 'node:fs';
const emit=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}));
const update=(sessionId,u)=>emit({method:'session/update',params:{sessionId,update:u}});
const answerFile=${JSON.stringify(`${argvFile}.answers`)};
writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
writeFileSync(${JSON.stringify(`${argvFile}.env`)}, JSON.stringify({config:process.env.OPENCODE_CONFIG_CONTENT??null,db:process.env.ORC_DB_PATH??null,command:process.env.ORC_COMMAND??null}));
let forms=0;
const prompts=new Map();
const held=new Map();
const schemas={
  single:{type:'object',required:['target'],properties:{target:{type:'string',title:'Target',description:'Where should this run?',oneOf:[{const:'local-value',title:'This machine',description:'Run locally'},{const:'remote-value',title:'Remote host',description:'Run over SSH'}]}}},
  multi:{type:'object',required:['colors'],properties:{colors:{type:'array',title:'Colors',items:{anyOf:[{const:'red-value',title:'Red'},{const:'blue-value',title:'Blue'}]},minItems:1,maxItems:2}}},
  free:{type:'object',required:['note'],properties:{note:{type:'string',title:'Note',description:'Add a note'}}},
  custom:{type:'object',required:['fruit'],properties:{fruit:{type:'string',title:'Fruit',oneOf:[{const:'apple-value',title:'Apple'}]},fruit_custom:{type:'string',title:'Fruit (other)',description:'Type your own answer'}}},
  unsupported:{type:'object',properties:{choice:{type:'external',title:'Unsupported input'}}},
  cancel:{type:'object',required:['target'],properties:{target:{type:'string',title:'Target',oneOf:[{const:'local-value',title:'This machine'}]}}},
};
const ask=(scenario,sessionId,toolCallId)=>{if(toolCallId){update(sessionId,{sessionUpdate:'tool_call',toolCallId,name:'question',title:'question',kind:'other',status:'pending',locations:[],rawInput:{}});update(sessionId,{sessionUpdate:'tool_call_update',toolCallId,status:'in_progress',kind:'other',title:'question',locations:[],rawInput:{}});}const id='elicitation-'+(++forms);emit({id,method:'elicitation/create',params:{mode:'form',sessionId,...(toolCallId?{toolCallId}:{}),message:'Agent question',_meta:{kind:'question'},requestedSchema:schemas[scenario]}});return id};
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line);appendFileSync(${JSON.stringify(`${argvFile}.wire`)},line+'\\n');
  if(m.method==='initialize')emit({id:m.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true},mcpCapabilities:{http:true}}}});
  else if(m.method==='session/new')emit({id:m.id,result:{sessionId:'oc-ses-1',configOptions:[{id:'model',name:'Model',category:'model',type:'select',currentValue:'a',options:[{value:'custom-provider/example-model',name:'Example model'}]}]}});
  else if(m.method==='session/load')emit({id:m.id,result:{configOptions:[{id:'model',name:'Model',category:'model',type:'select',currentValue:'a',options:[{value:'custom-provider/example-model',name:'Example model'}]}]}});
  else if(m.method==='session/set_config_option')emit({id:m.id,result:{configOptions:[]}});
  else if(m.method==='session/prompt'){
    const text=(m.params.prompt??[]).map(part=>part.type==='text'?part.text:'').join('\\n');
    if(text.includes('STEER-HOLD')){held.set('hold',m.id);update('oc-ses-1',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'WORKING'}});}
    else if(text.includes('STEER-REJECT')){emit({id:m.id,error:{code:-32000,message:'a prompt is already running'}});update('oc-ses-1',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'STILL RUNNING'}});}
    else if(text.includes('STEER-LATE')){setTimeout(()=>emit({id:m.id,error:{code:-32000,message:'late turn failure'}}),2300);}
    else if(text.includes('STEER-APPLY')){update('oc-ses-1',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'STEERED'}});const target=held.get('hold');held.delete('hold');emit({id:m.id,result:{stopReason:'end_turn'}});if(target)emit({id:target,result:{stopReason:'end_turn'}});}
    else if(text.includes('STALL-QUESTION')){const tc='call_stall_1';update('oc-ses-1',{sessionUpdate:'tool_call',toolCallId:tc,name:'question',title:'question',kind:'other',status:'pending',locations:[],rawInput:{}});update('oc-ses-1',{sessionUpdate:'tool_call_update',toolCallId:tc,status:'in_progress',kind:'other',title:'question',locations:[],rawInput:{questions:[{header:'Color',question:'Pick a color',options:[{label:'Red',description:''},{label:'Blue',description:''}]}]}});held.set('stall',m.id);}
    else if(text.includes('GUARDED-QUESTION')){prompts.set(String(ask('single','oc-ses-1','call_guard_1')),{promptId:m.id,scenario:'single'});}
    else{
      const scenario=['single','multi','free','custom','unsupported','cancel'].find(name=>text.includes(name));
      if(!scenario){
        if(text.endsWith('hello')){
          const shell={toolCallId:'shell-1',kind:'execute',rawInput:{command:'git diff'}};
          update('oc-ses-1',{...shell,sessionUpdate:'tool_call',name:'shell',title:'git diff',status:'pending'});
          update('oc-ses-1',{...shell,sessionUpdate:'tool_call_update',title:'git diff',status:'in_progress'});
          update('oc-ses-1',{sessionUpdate:'tool_call_update',toolCallId:'shell-1',status:'completed',rawOutput:{}});
        }
        update('oc-ses-1',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OPENCODE REPLY'}});emit({id:m.id,result:{stopReason:'end_turn'}});}
      else prompts.set(String(ask(scenario,'oc-ses-1')),{promptId:m.id,scenario});
    }
  }
  else if(m.method==='session/cancel'){
    for(const id of held.values())emit({id,result:{stopReason:'cancelled'}});
    held.clear();
  }
  else if(!m.method&&m.id!==undefined){
    const entry=prompts.get(String(m.id));
    if(!entry)continue;
    prompts.delete(String(m.id));
    appendFileSync(answerFile,JSON.stringify({scenario:entry.scenario,result:m.result})+'\\n');
    if(entry.scenario==='cancel')emit({id:entry.promptId,result:{stopReason:'cancelled'}});
    else{update('oc-ses-1',{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ELICITATION '+JSON.stringify(m.result)}});emit({id:entry.promptId,result:{stopReason:'end_turn'}});}
  }
}`;
}

async function drainText(session: {
  send(prompt: string): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
}): Promise<AgentEvent[]> {
  await session.send("hello");
  const events: AgentEvent[] = [];
  for await (const event of session.events()) {
    events.push(event);
    if (event.type === "result" || event.type === "error") break;
  }
  return events;
}

async function answerPrompt(
  session: {
    send(prompt: string): Promise<void>;
    respondQuestion?(requestId: string, answers: Record<string, string[]>): void | Promise<void>;
    events(): AsyncIterable<AgentEvent>;
  },
  prompt: string,
  answers: (
    question: Extract<AgentEvent, { type: "question_request" }>["data"],
  ) => Record<string, string[]> | Promise<Record<string, string[]>>,
): Promise<{
  events: AgentEvent[];
  question: Extract<AgentEvent, { type: "question_request" }>["data"];
}> {
  await session.send(prompt);
  const events: AgentEvent[] = [];
  let question: Extract<AgentEvent, { type: "question_request" }>["data"] | undefined;
  for await (const event of session.events()) {
    events.push(event);
    if (event.type === "question_request") {
      question = event.data;
      await session.respondQuestion?.(event.data.requestId, await answers(event.data));
    }
  }
  if (!question) throw new Error("The peer did not ask a question.");
  return { events, question };
}

function lastAnswer(argvFile: string): { scenario: string; result: unknown } {
  const lines = readFileSync(`${argvFile}.answers`, "utf8").trim().split("\n");
  return JSON.parse(lines[lines.length - 1] ?? "{}");
}

async function startPeer(
  cwd: string,
  opts: Partial<SessionOpts> = {},
): Promise<{
  argvFile: string;
  session: Awaited<ReturnType<ReturnType<typeof createBackend>["startSession"]>>;
}> {
  const argvFile = join(cwd, "argv.json");
  const source = join(cwd, "opencode.ts");
  writeFileSync(source, `#!/usr/bin/env bun\n${peerSource(argvFile)}`, { mode: 0o755 });
  const script = process.platform === "win32" ? join(cwd, "opencode.exe") : source;
  if (process.platform === "win32")
    expect(
      Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
        timeout: 30_000,
      }).exitCode,
    ).toBe(0);
  const session = await createBackend("opencode").startSession({
    cwd,
    orcMcp: false,
    providerExecutable: script,
    acpAgent: "opencode",
    ...opts,
  });
  return { argvFile, session };
}

test("opencode spawns with the compaction buffer and session-scoped rule configuration", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-env-"));
  const config = JSON.stringify({
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    plugins: [{ package: "C:/orc/opencode-plugin" }],
    compaction: { keep: { tokens: 10_000 } },
  });
  const original = loadConfig();
  let session: Awaited<ReturnType<typeof startPeer>>["session"] | undefined;
  try {
    loadConfig({
      ...original,
      providers: {
        default_id: "opencode",
        instances: [
          {
            id: "opencode",
            name: "OpenCode",
            agent: "opencode",
            enabled: true,
            executable: "",
            model: "",
            environment: [],
            context_compaction_tokens: 20_000,
          },
        ],
      },
    });
    const peer = await startPeer(cwd, {
      providerId: "opencode",
      env: {
        OPENCODE_CONFIG_CONTENT: config,
        ORC_DB_PATH: join(cwd, "orc.db"),
        ORC_COMMAND: '"C:/orc.exe"',
      },
    });
    session = peer.session;
    const received = JSON.parse(readFileSync(`${peer.argvFile}.env`, "utf8"));
    expect(received).toMatchObject({ db: join(cwd, "orc.db"), command: '"C:/orc.exe"' });
    expect(JSON.parse(received.config)).toEqual({
      ...JSON.parse(config),
      compaction: { buffer: 20_000, keep: { tokens: 10_000 } },
    });
  } finally {
    await session?.close();
    loadConfig(original);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("opencode propagates bound ORC session identity via MCP URL, X-ORC-Session header, and ORC_SESSION_ID", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-mcp-session-"));
  const previousSecret = process.env.ORC_API_SECRET;
  process.env.ORC_API_SECRET = "opencode-test-secret";
  resetConfig();
  try {
    const argvFile = join(cwd, "argv.json");
    const envSessionFile = join(cwd, "session-env.txt");
    const source = join(cwd, "opencode.ts");
    writeFileSync(
      source,
      `#!/usr/bin/env bun\nimport { writeFileSync as wf } from 'node:fs';\nwf(${JSON.stringify(envSessionFile)}, process.env.ORC_SESSION_ID ?? '');\n${peerSource(argvFile)}`,
      { mode: 0o755 },
    );
    const script = process.platform === "win32" ? join(cwd, "opencode.exe") : source;
    if (process.platform === "win32")
      expect(
        Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
          timeout: 30_000,
        }).exitCode,
      ).toBe(0);
    const session = await createBackend("opencode").startSession({
      cwd,
      orcMcp: true,
      orcPreviewSessionId: "chat-thread-521",
      providerExecutable: script,
      acpAgent: "opencode",
    });
    try {
      const requests = readFileSync(`${argvFile}.wire`, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const newSession = requests.find((request) => request.method === "session/new");
      const orcMcp = newSession?.params?.mcpServers?.find(
        (server: { name: string }) => server.name === "orc",
      );
      expect(orcMcp).toBeDefined();
      const url = new URL(orcMcp.url);
      expect(url.searchParams.get("session")).toBe("chat-thread-521");
      expect(url.searchParams.get("preview_session")).toBe("chat-thread-521");
      expect(orcMcp.headers).toContainEqual({
        name: "X-ORC-Session",
        value: "chat-thread-521",
      });
      expect(readFileSync(envSessionFile, "utf8")).toBe("chat-thread-521");
    } finally {
      await session.close();
    }
  } finally {
    if (previousSecret === undefined) delete process.env.ORC_API_SECRET;
    else process.env.ORC_API_SECRET = previousSecret;
    resetConfig();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode backend runs the builtin ACP command with a provider executable override", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-backend-"));
  try {
    const argvFile = join(cwd, "argv.json");
    const source = join(cwd, "opencode.ts");
    writeFileSync(source, `#!/usr/bin/env bun\n${peerSource(argvFile)}`, { mode: 0o755 });
    const script = process.platform === "win32" ? join(cwd, "opencode.exe") : source;
    if (process.platform === "win32")
      expect(
        Bun.spawnSync([process.execPath, "build", source, "--compile", "--outfile", script], {
          timeout: 30_000,
        }).exitCode,
      ).toBe(0);
    expect(chatBackendFor("opencode")).toBe("opencode");
    const backend = createBackend("opencode");
    expect(backend.name).toBe("opencode");
    expect(OPENCODE_CAPABILITIES.questions).toBe(false);
    expect(backend.capabilities).toEqual(OPENCODE_CAPABILITIES);
    expect(backend.describe?.()).toMatchObject({ kind: "cli", source: "builtin" });
    expect(await backend.preflight({ providerExecutable: script })).toEqual({ ok: true });
    const missing = await backend.preflight({ providerExecutable: join(cwd, "absent") });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("not installed");
    const session = await backend.startSession({
      cwd,
      orcMcp: false,
      providerExecutable: script,
      acpAgent: "opencode",
      model: "custom-provider/example-model",
    });
    try {
      expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual(["acp"]);
      expect(session.capabilities).toMatchObject({
        source: "negotiated",
        resume: true,
        images: true,
        mcp: true,
        modelSelection: true,
        approvals: true,
        questions: true,
        interrupt: true,
        steering: true,
      });
      const events = await drainText(session);
      expect(events.filter((event) => event.type === "tool_use")).toEqual([
        { type: "tool_use", data: { id: "shell-1", name: "shell", input: "git diff" } },
      ]);
      expect(events.some((event) => event.type === "text" && event.data === "OPENCODE REPLY")).toBe(
        true,
      );
      expect(events.filter((event) => event.type === "error")).toEqual([]);
      expect(session.getRuntimeSessionId?.()).toBe("oc-ses-1");
    } finally {
      await session.close();
    }
    const resumed = await backend.resumeSession("oc-ses-1", {
      cwd,
      orcMcp: false,
      providerExecutable: script,
      model: "custom-provider/example-model",
    });
    try {
      expect((await drainText(resumed)).some((event) => event.type === "text")).toBe(true);
      const requests = readFileSync(`${argvFile}.wire`, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(requests.some((request) => request.method === "session/load")).toBe(true);
      expect(
        requests
          .filter((request) => request.method === "session/set_config_option")
          .map((request) => request.params.value),
      ).toEqual(["custom-provider/example-model", "custom-provider/example-model"]);
    } finally {
      await resumed.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode receives the ORC context once, and /compact as a bare native command", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-compact-"));
  const { argvFile, session } = await startPeer(cwd, { systemPromptAppend: "ORC CONTEXT" });
  try {
    for (const prompt of ["hello", "/compact", "what changed since then?"]) {
      await session.send(prompt);
      for await (const event of session.events()) if (event.type === "result") break;
    }
    const prompts = readFileSync(`${argvFile}.wire`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter((request) => request.method === "session/prompt")
      .map((request) => request.params.prompt[0].text);
    expect(prompts).toEqual(["ORC CONTEXT\n\nhello", "/compact", "what changed since then?"]);
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode resume delivers an offered preamble once, then sends bare turns", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-resume-prefix-"));
  const { argvFile, session } = await startPeer(cwd, { systemPromptAppend: "ORC CONTEXT" });
  try {
    await session.send("hello");
    for await (const event of session.events()) if (event.type === "result") break;
    await session.close();
    const script =
      process.platform === "win32" ? join(cwd, "opencode.exe") : join(cwd, "opencode.ts");
    const resumed = await createBackend("opencode").resumeSession("oc-ses-1", {
      cwd,
      orcMcp: false,
      providerExecutable: script,
      acpAgent: "opencode",
      systemPromptAppend: "ORC CONTEXT",
    });
    try {
      await resumed.send("continue");
      for await (const event of resumed.events()) if (event.type === "result") break;
      await resumed.send("and then?");
      for await (const event of resumed.events()) if (event.type === "result") break;
      const prompts = readFileSync(`${argvFile}.wire`, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((request) => request.method === "session/prompt")
        .map((request) => request.params.prompt[0].text);
      expect(prompts).toEqual(["ORC CONTEXT\n\nhello", "ORC CONTEXT\n\ncontinue", "and then?"]);
    } finally {
      await resumed.close();
    }
    const delivered = await createBackend("opencode").resumeSession("oc-ses-1", {
      cwd,
      orcMcp: false,
      providerExecutable: script,
      acpAgent: "opencode",
      systemPromptAppend: "ORC CONTEXT",
      systemPromptDelivered: true,
    });
    try {
      await delivered.send("already in history");
      for await (const event of delivered.events()) if (event.type === "result") break;
      const prompts = readFileSync(`${argvFile}.wire`, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((request) => request.method === "session/prompt")
        .map((request) => request.params.prompt[0].text);
      expect(prompts.at(-1)).toBe("already in history");
    } finally {
      await delivered.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode steers the active ACP turn with a second session/prompt", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-steer-"));
  const { argvFile, session } = await startPeer(cwd);
  try {
    expect(session.capabilities?.steering).toBe(true);
    await session.send("STEER-HOLD");
    const events: AgentEvent[] = [];
    const iterator = session.events()[Symbol.asyncIterator]();
    const drain = async (until: () => boolean) => {
      while (!until()) {
        const next = await iterator.next();
        if (next.done) return;
        events.push(next.value);
      }
    };
    await drain(() => events.some((event) => event.type === "text" && event.data === "WORKING"));
    await session.steer?.("STEER-APPLY");
    await drain(() => events.some((event) => event.type === "result"));
    expect(events.some((event) => event.type === "text" && event.data === "STEERED")).toBe(true);
    expect(events.filter((event) => event.type === "error")).toEqual([]);
    const wire = readFileSync(`${argvFile}.wire`, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const prompts = wire.filter((request) => request.method === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1].params).toMatchObject({
      sessionId: prompts[0].params.sessionId,
      prompt: [{ type: "text", text: "STEER-APPLY" }],
    });
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode disables steering for the session when the agent rejects a mid-turn prompt", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-steer-reject-"));
  const { session } = await startPeer(cwd);
  try {
    await session.send("STEER-HOLD");
    const events: AgentEvent[] = [];
    const iterator = session.events()[Symbol.asyncIterator]();
    const drain = async (until: () => boolean) => {
      while (!until()) {
        const next = await iterator.next();
        if (next.done) return;
        events.push(next.value);
      }
    };
    await drain(() => events.some((event) => event.type === "text" && event.data === "WORKING"));
    await session.steer?.("STEER-REJECT");
    await drain(() =>
      events.some(
        (event) => event.type === "system_status" && event.data.includes("rejected steering"),
      ),
    );
    expect(session.capabilities?.steering).toBe(false);
    expect(
      events.some((event) => event.type === "capabilities" && event.data.steering === false),
    ).toBe(true);
    await drain(() =>
      events.some((event) => event.type === "text" && event.data === "STILL RUNNING"),
    );
    await session.interrupt?.();
    await drain(() => events.some((event) => event.type === "result"));
    expect(session.alive()).toBe(true);
    expect(session.getRuntimeSessionId?.()).toBe("oc-ses-1");
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode keeps steering when a prompt failure lands after the refusal window", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-steer-late-"));
  const { session } = await startPeer(cwd);
  try {
    await session.send("STEER-HOLD");
    const events: AgentEvent[] = [];
    const iterator = session.events()[Symbol.asyncIterator]();
    const drain = async (until: () => boolean) => {
      while (!until()) {
        const next = await iterator.next();
        if (next.done) return;
        events.push(next.value);
      }
    };
    await drain(() => events.some((event) => event.type === "text" && event.data === "WORKING"));
    await session.steer?.("STEER-LATE");
    // The peer fails this prompt after the 2s refusal window; that belongs to the
    // turn, not to steering support.
    await Bun.sleep(2500);
    expect(session.capabilities?.steering).toBe(true);
    expect(
      events.some(
        (event) => event.type === "system_status" && event.data.includes("rejected steering"),
      ),
    ).toBe(false);
    await session.interrupt?.();
    await drain(() => events.some((event) => event.type === "result"));
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("opencode refuses to steer without an active turn or while stopping", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-steer-idle-"));
  const { session } = await startPeer(cwd);
  try {
    expect(session.capabilities?.steering).toBe(true);
    await expect(session.steer?.("before any turn")).rejects.toThrow("no active turn");
    const first = await drainText(session);
    expect(first.some((event) => event.type === "result")).toBe(true);
    await expect(session.steer?.("after the turn")).rejects.toThrow("no active turn");
    await session.send("STEER-HOLD");
    const events: AgentEvent[] = [];
    const iterator = session.events()[Symbol.asyncIterator]();
    const drain = async (until: () => boolean) => {
      while (!until()) {
        const next = await iterator.next();
        if (next.done) return;
        events.push(next.value);
      }
    };
    await drain(() => events.some((event) => event.type === "text" && event.data === "WORKING"));
    await session.interrupt?.();
    await expect(session.steer?.("while stopping")).rejects.toThrow("no active turn");
    await drain(() => events.some((event) => event.type === "result"));
  } finally {
    await session.close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("should answer ACP single-select, multi-select, free-text and custom questions", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-forms-"));
  try {
    const { argvFile, session } = await startPeer(cwd);
    try {
      const single = await answerPrompt(session, "single select", () => ({
        target: ["Remote host"],
      }));
      expect(single.question.questions[0]?.options?.map((option) => option.label)).toEqual([
        "This machine",
        "Remote host",
      ]);
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "single",
        result: { action: "accept", content: { target: "remote-value" } },
      });

      const multi = await answerPrompt(session, "multi select", () => ({
        colors: ["Red", "Blue"],
      }));
      expect(multi.question.questions[0]?.multiSelect).toBe(true);
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "multi",
        result: { action: "accept", content: { colors: ["red-value", "blue-value"] } },
      });

      await answerPrompt(session, "free text", () => ({ note: ["a note"] }));
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "free",
        result: { action: "accept", content: { note: "a note" } },
      });

      const custom = await answerPrompt(session, "custom answer", () => ({ fruit: ["Mango"] }));
      expect(custom.question.questions.map((question) => question.id)).toEqual(["fruit"]);
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "custom",
        result: { action: "accept", content: { fruit: "Mango", fruit_custom: "Mango" } },
      });
    } finally {
      await session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("a typed free-text answer to an OpenCode choice question is delivered and keeps the turn alive", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-choice-freetext-"));
  try {
    const { argvFile, session } = await startPeer(cwd);
    try {
      const { events } = await answerPrompt(session, "single select", () => ({
        target: ["we have mcp tools, use those"],
      }));
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.some((event) => event.type === "result")).toBe(true);
      expect(session.alive()).toBe(true);
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "single",
        result: { action: "accept", content: { target: "we have mcp tools, use those" } },
      });
    } finally {
      await session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("should decline an unsupported ACP form and surface the native-client message", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-form-decline-"));
  try {
    const { argvFile, session } = await startPeer(cwd);
    try {
      await session.send("unsupported schema");
      const events: AgentEvent[] = [];
      for await (const event of session.events()) {
        events.push(event);
        if (event.type === "result" || event.type === "error") break;
      }
      expect(events.some((event) => event.type === "question_request")).toBe(false);
      expect(
        events.some(
          (event) =>
            event.type === "system_status" &&
            event.data.includes("native client") &&
            event.data.includes("Unsupported form field type"),
        ),
      ).toBe(true);
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "unsupported",
        result: { action: "decline" },
      });
    } finally {
      await session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("should cancel a pending ACP question when the turn is interrupted", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-form-cancel-"));
  try {
    const { argvFile, session } = await startPeer(cwd);
    try {
      await session.send("cancel question");
      const events: AgentEvent[] = [];
      for await (const event of session.events()) {
        events.push(event);
        if (event.type === "question_request") {
          expect(session.waitingForHuman?.()).toBe(true);
          await session.interrupt?.();
        }
        if (event.type === "result" || event.type === "error") break;
      }
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "cancel",
        result: { action: "cancel" },
      });
      expect(session.waitingForHuman?.()).toBe(false);
    } finally {
      await session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

test("a native question that never surfaces over ACP fails the turn visibly", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-question-stall-"));
  try {
    const { session } = await startPeer(cwd, { acpQuestionSurfaceMs: 250 });
    try {
      await session.send("STALL-QUESTION");
      const events: AgentEvent[] = [];
      for await (const event of session.events()) {
        events.push(event);
        if (event.type === "result" || event.type === "error") break;
      }
      expect(
        events.some((event) => event.type === "tool_use" && event.data.name === "question"),
      ).toBe(true);
      expect(events.some((event) => event.type === "question_request")).toBe(false);
      const error = events.find((event) => event.type === "error");
      expect(typeof error?.data === "string" ? error.data : "").toContain("never reached ORC");
      expect(session.alive()).toBe(false);
      expect(session.waitingForHuman?.()).toBe(false);
    } finally {
      await session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}, 30_000);

test("an elicited question clears the surface guard while the answer outlasts the grace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-question-guard-"));
  try {
    const { argvFile, session } = await startPeer(cwd, { acpQuestionSurfaceMs: 250 });
    try {
      await session.send("GUARDED-QUESTION");
      const events: AgentEvent[] = [];
      for await (const event of session.events()) {
        events.push(event);
        if (event.type === "question_request") {
          // Answer later than the grace: the elicitation already cleared the guard.
          await Bun.sleep(600);
          session.respondQuestion?.(event.data.requestId, { target: ["Remote host"] });
        }
        if (event.type === "result" || event.type === "error") break;
      }
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.some((event) => event.type === "result")).toBe(true);
      expect(lastAnswer(argvFile)).toEqual({
        scenario: "single",
        result: { action: "accept", content: { target: "remote-value" } },
      });
      expect(session.alive()).toBe(true);
    } finally {
      await session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}, 30_000);

test("opencode preflight reports a missing install with actionable guidance", async () => {
  const backend = createBackend("opencode");
  const result = await backend.preflight({
    providerExecutable: "/definitely/not/installed/opencode",
  });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("npm install -g opencode-ai");
  expect(result.error).toContain("agent_loop.acp_commands.opencode");
});

test("agent_loop.acp_commands.opencode overrides the builtin command and routes chat to acp", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "orc-opencode-config-"));
  try {
    const argvFile = join(cwd, "argv.json");
    const script = join(cwd, "peer.ts");
    writeFileSync(script, peerSource(argvFile));
    const base = loadConfig();
    loadConfig({
      agent_loop: {
        ...base.agent_loop,
        acp_commands: {
          ...(base.agent_loop.acp_commands ?? {}),
          opencode: { command: process.execPath, args: [script, "--extra"] },
        },
      },
    });
    try {
      expect(chatBackendFor("opencode")).toBe("acp");
      const backend = createBackend("opencode");
      expect(await backend.preflight({})).toEqual({ ok: true });
      const session = await backend.startSession({ cwd, orcMcp: false });
      try {
        expect(JSON.parse(readFileSync(argvFile, "utf8"))).toEqual(["--extra"]);
        const events = await drainText(session);
        expect(
          events.some((event) => event.type === "text" && event.data === "OPENCODE REPLY"),
        ).toBe(true);
      } finally {
        await session.close();
      }
    } finally {
      resetConfig();
      loadConfig({ rules: { enabled: false, retention_days: 30, max_decision_rows: 200_000 } });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
