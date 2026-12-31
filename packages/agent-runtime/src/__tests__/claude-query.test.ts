import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("Assistant native tools restrict availability without granting Claude approval", () => {
  const script = `
    import { mock } from "bun:test";
    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      HOOK_EVENTS: [],
      query: ({options}) => {
        const stream = (async function* () {
          const blocked = await options.canUseTool("Write", {}, {signal:options.abortController.signal});
          console.log("OPTIONS", JSON.stringify([options.permissionMode, options.tools, options.allowedTools, blocked.behavior]));
          yield {type:"result", subtype:"success", session_id:"assistant-fixture", is_error:false, usage:{}, duration_ms:1};
        })();
        return {[Symbol.asyncIterator]:()=>stream, close:()=>{}, return:async()=>stream.return()};
      }
    }));
    await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
    const {createBackend}=await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
    for (const permissionMode of ["plan","default","acceptEdits","bypassPermissions"]) {
      const session=await createBackend("claude").resumeSession("assistant-fixture",{
        cwd:process.cwd(), executionHost:null, interactive:true, autoApprove:false, orcMcp:true,
        toolAllowlist:permissionMode==="bypassPermissions" ? [] : ["Bash","Read"],
        toolAllowlistPolicy:"restrict", permissionMode,
      });
      try {
        await session.send("Fixture");
        for await (const event of session.events()) if (event.type==="result") break;
      } finally { await session.close(); }
    }
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  expect(result.exitCode).toBe(0);
  const calls = result.stdout
    .toString()
    .split("\n")
    .filter((line) => line.startsWith("OPTIONS "))
    .map((line) => JSON.parse(line.slice(8)));
  expect(calls).toEqual([
    ["plan", ["Bash", "Read"], ["mcp__orc"], "deny"],
    ["default", ["Bash", "Read"], ["mcp__orc"], "deny"],
    ["acceptEdits", ["Bash", "Read"], ["mcp__orc"], "deny"],
    ["bypassPermissions", [], ["mcp__orc"], "deny"],
  ]);
});

test("a Team Assistant excludes native settings, tools, private relay hooks and MCP", () => {
  const script = `
 import {mock} from "bun:test";
 import {mkdtempSync,writeFileSync} from "node:fs";
 import {join} from "node:path";
 import {tmpdir} from "node:os";
 const config=mkdtempSync(join(tmpdir(),"orc-connection-"));
 const configured={ANTHROPIC_BASE_URL:"https://provider.invalid",ANTHROPIC_AUTH_TOKEN:"fixture",ANTHROPIC_MODEL:"team-model"};
 writeFileSync(join(config,"settings.json"),JSON.stringify({env:{...configured,CLAUDE_PRIVATE_VALUE:"private",NODE_OPTIONS:"ignored"},hooks:{SessionStart:[]}}));
 process.env.CLAUDE_CONFIG_DIR=config;
 for (const k of Object.keys(process.env))if(k.startsWith("ANTHROPIC_")||k.startsWith("CLAUDE_CODE_USE_")||k==="CLAUDE_CODE_OAUTH_TOKEN")delete process.env[k];
 let isolated=false;
 mock.module("@anthropic-ai/claude-agent-sdk",()=>({
 HOOK_EVENTS:["UserPromptSubmit"],
 query:({options})=>{
 const stream=(async function*(){
 const denied=await options.canUseTool("Bash",{command:"fixture"},{signal:options.abortController.signal});
 isolated=Object.entries(configured).every(([key,value])=>options.env[key]===value)&&!options.env.CLAUDE_PRIVATE_VALUE&&options.env.NODE_OPTIONS!=="ignored"&&denied.behavior==="deny"&&!options.hooks&&options.settingSources?.length===0&&options.tools?.length===0&&options.allowedTools?.length===0&&options.strictMcpConfig===true&&Object.keys(options.mcpServers).length===0&&options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY==="1"&&options.systemPrompt==="Isolated only";
 yield {type:"result",subtype:"success",session_id:"team-fixture",is_error:false,usage:{},duration_ms:1};
 })();
 return {[Symbol.asyncIterator]:()=>stream,close:()=>{},return:async()=>stream.return()};
 }
 }));
 await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
 const {createBackend}=await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
 const session=await createBackend("claude").resumeSession("team-fixture",{cwd:process.cwd(),orcMcp:false,executionHost:null,toolAllowlist:[],isolation:"team",systemPromptAppend:"Isolated only"});
 try{
 await session.send("Fixture");
 for await(const event of session.events())if(event.type==="result"&&isolated) console.log("team isolated");
 }finally{await session.close();}
 `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("team isolated");
});

for (const outcome of ["success", "error", "cancel"]) {
  test(`should close the Claude SDK query after ${outcome}`, () => {
    const script = `
import { mock } from "bun:test";
let closed = 0;
let drained = false;
let streamCompleted = false;
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: ({options}) => {
    const stream = (async function* () {
      yield {type:"system",subtype:"init",session_id:"query-fixture"};
      if (${JSON.stringify(outcome)} === "cancel") {
        await new Promise(resolve => options.abortController.signal.addEventListener("abort",resolve,{once:true}));
        return;
      }
      if (${JSON.stringify(outcome)} === "error") throw new Error("fixture stream failure");
      yield {
        type: "system", subtype: "compact_boundary",
        compact_metadata: { trigger: "manual", pre_tokens: 256000, post_tokens: 116000 },
      };
      yield {type:"result",subtype:"success",session_id:"query-fixture",is_error:false,usage:{},duration_ms:1};
      await Bun.sleep(25);
      streamCompleted = true;
    })();
    return {
      [Symbol.asyncIterator]: () => stream,
      close: () => { closed++; },
      return: async () => { closed++; await Bun.sleep(25); drained=true; return stream.return(); },
    };
  },
}));
const {loadConfig} = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({rules:{...config.rules,enabled:false},preferences:{}});
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const {createBackend} = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({cwd:process.cwd(),orcMcp:false,executionHost:null});
try {
  await session.send("Fixture request");
  const reading = (async () => { const events = []; for await (const event of session.events()) events.push(event); return events; })();
  if (${JSON.stringify(outcome)} === "cancel") {
    await Bun.sleep(10);
    await session.close();
    if (!drained) throw new Error("close returned before SDK subprocess shutdown");
  }
  const events = await reading;
  if (closed !== 1) throw new Error("SDK query was not closed exactly once");
  if (!drained) throw new Error("Session finished before SDK shutdown drained");
  if (${JSON.stringify(outcome)} === "success" && !streamCompleted) throw new Error("Stopped consuming SDK output before process shutdown");
  const expected = ${JSON.stringify(outcome)} === "error" ? "error" : "result";
  if (${JSON.stringify(outcome)} !== "cancel" && !events.some(event => event.type === expected)) throw new Error("Missing normalized outcome");
  if (${JSON.stringify(outcome)} === "success") {
    const compaction = events.find(event => event.type === "result")?.data.compactionContext;
    if (compaction?.preTokens !== 256000 || compaction?.postTokens !== 116000)
      throw new Error("Missing native compaction context sizes");
  }
  console.log("SDK cleanup verified");
} finally { await session.close(); }
`;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: resolve(import.meta.dir, "../.."),
      timeout: 15000,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({
      exitCode: 0,
    });
    expect(result.stdout.toString()).toContain("SDK cleanup verified");
  });
}

test("should stream Claude text deltas once, separating text blocks around a tool call", () => {
  const script = `
import { mock } from "bun:test";
const start = { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
const delta = (text) => ({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
const cache = (read, parent_tool_use_id = null) => ({
  type: "stream_event", parent_tool_use_id, event: {
    type: "message_start", message: { usage: { input_tokens: 15, cache_read_input_tokens: read } },
  },
});
const assistant = (content) => ({ type: "assistant", message: { content } });
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: ({options}) => {
    if (options.includePartialMessages !== true) throw new Error("partial messages were not requested");
    const stream = (async function* () {
      yield {type:"system",subtype:"init",session_id:"stream-fixture"};
      yield cache(1000);
      yield start; yield delta("Hel"); yield delta("lo");
      yield assistant([{ type: "text", text: "Hello" }, { type: "tool_use", id: "t1", name: "Bash", input: {} }]);
      yield cache(2000);
      yield start; yield delta("Done");
      yield assistant([{ type: "text", text: "Done" }]);
      yield start;
      yield assistant([{ type: "text", text: "Missing deltas" }]);
      yield start; yield delta("Partial");
      yield assistant([{ type: "text", text: "Partial text" }]);
      yield cache(25, "child-tool");
      yield {type:"result",subtype:"success",session_id:"stream-fixture",is_error:false,usage:{},duration_ms:1};
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: async () => stream.return() };
  },
}));
const {loadConfig} = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({rules:{...config.rules,enabled:false},preferences:{}});
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const {createBackend} = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({cwd:process.cwd(),orcMcp:false,executionHost:null});
try {
  const beforeSend = Date.now();
  await session.send("Fixture request");
  const texts = [];
  for await (const event of session.events()) {
    if (event.type === "text") texts.push(event.data);
    if (event.type === "result") {
      const usage = event.data.promptCache;
      if (usage?.readTokens !== 2000 || usage.inputTokens !== 2015)
        throw new Error("Expected the latest top-level request usage");
      if (usage.expiresNoEarlierThan < beforeSend + 300_000)
        throw new Error("Expected a request-based cache deadline");
    }
  }
  console.log(JSON.stringify(texts));
} finally { await session.close(); }
`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({
    exitCode: 0,
  });
  expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "[]")).toEqual([
    "Hel",
    "lo",
    "\n\n",
    "Done",
    "\n\n",
    "Missing deltas",
    "\n\n",
    "Partial",
    " text",
  ]);
});

test("should not repeat streamed main-thread text when a subagent tool call interleaves", () => {
  const script = `
import { mock } from "bun:test";
const start = { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
const delta = (text) => ({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: () => {
    const stream = (async function* () {
      yield {type:"system",subtype:"init",session_id:"subagent-fixture"};
      yield start; yield delta("Working");
      yield { type: "assistant", parent_tool_use_id: "task-1", message: { content: [{ type: "tool_use", id: "sub-1", name: "Read", input: {} }] } };
      yield { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "Working" }] } };
      yield {type:"result",subtype:"success",session_id:"subagent-fixture",is_error:false,usage:{},duration_ms:1};
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: async () => stream.return() };
  },
}));
const {loadConfig} = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({rules:{...config.rules,enabled:false},preferences:{}});
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const {createBackend} = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const session = await createBackend("claude").startSession({cwd:process.cwd(),orcMcp:false,executionHost:null});
try {
  await session.send("Fixture request");
  const texts = [];
  for await (const event of session.events()) if (event.type === "text") texts.push(event.data);
  console.log(JSON.stringify(texts));
} finally { await session.close(); }
`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({
    exitCode: 0,
  });
  expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "[]")).toEqual([
    "Working",
  ]);
});

test("should keep queued session messages when a resumed Claude query fails and deliver them through the prompt hook", () => {
  const script = `
import { mock } from "bun:test";
const prompts = [];
const hookOutputs = [];
let mode = "fail";
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: ["UserPromptSubmit"],
  query: ({options}) => {
    prompts.push(options.systemPrompt.append);
    if (mode === "fail") throw new Error("spawn claude ENOENT");
    const stream = (async function* () {
      yield {type:"system",subtype:"init",session_id:"resume-fixture"};
      const hook = options.hooks.UserPromptSubmit[0].hooks[0];
      hookOutputs.push(await hook({hook_event_name:"UserPromptSubmit",session_id:"resume-fixture",prompt:"Fixture request",cwd:process.cwd(),transcript_path:""}, undefined, {signal: options.abortController.signal}));
      yield {type:"result",subtype:"success",session_id:"resume-fixture",is_error:false,usage:{},duration_ms:1};
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: async () => stream.return() };
  },
}));
const {createTestDb, closeDb, getSqlite} = await import("@orcai/db/client");
const {SessionMessageStore} = await import("@orcai/db/session-messages");
createTestDb();
const sqlite = getSqlite();
sqlite.run("INSERT INTO bridge_chats (id, platform, chat_id) VALUES ('fixture-chat', 'test', 'fixture-chat')");
sqlite.run("INSERT INTO gateway_sessions (id, chat_id, backend, mode, runtime_session_id, status) VALUES ('fixture-session', 'fixture-chat', 'claude', 'direct', 'resume-fixture', 'idle')");
const store = new SessionMessageStore(sqlite);
const message = store.create({ session_id: "resume-fixture", body: "Use the compact layout." }, { kind: "human", label: "human relay (web)" });
const {loadConfig} = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({rules:{...config.rules,enabled:false},preferences:{}});
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const {createBackend} = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
const turn = async () => {
  const session = await createBackend("claude").resumeSession("resume-fixture", {cwd:process.cwd(),orcMcp:false,executionHost:null});
  try {
    await session.send("Fixture request");
    const events = [];
    for await (const event of session.events()) events.push(event.type);
    return events;
  } finally { await session.close(); }
};
try {
  const failed = await turn();
  const afterFailure = store.get(message.id).state;
  mode = "succeed";
  const succeeded = await turn();
  const delivered = store.get(message.id);
  console.log(JSON.stringify({
    failed: failed.includes("error"),
    afterFailure,
    promptLeaked: prompts.some((append) => append.includes("Use the compact layout.")),
    succeeded: succeeded.includes("result"),
    state: delivered.state,
    via: delivered.delivered_via,
    hookContext: JSON.stringify(hookOutputs).includes("Use the compact layout."),
  }));
} finally { closeDb(); }
`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({
    exitCode: 0,
  });
  expect(JSON.parse(result.stdout.toString().trim().split("\n").at(-1) ?? "{}")).toEqual({
    failed: true,
    afterFailure: "queued",
    promptLeaked: false,
    succeeded: true,
    state: "delivered",
    via: "hook",
    hookContext: true,
  });
});

test("only the explicit first Claude resume miss is safe to replay", () => {
  const script = `
import { mock } from "bun:test";
mock.module("@anthropic-ai/claude-agent-sdk", () => ({
  HOOK_EVENTS: [],
  query: ({options}) => {
    const stream = (async function* () {
      if (options.resume === "late") yield {type:"system",subtype:"init",session_id:"late"};
      yield {
        type:"result",subtype:"error_during_execution",session_id:options.resume === "older-cli" ? "replacement" : options.resume,
        is_error:true,num_turns:0,duration_api_ms:0,
        errors:["No conversation found with session ID: " + options.resume],
      };
    })();
    return { [Symbol.asyncIterator]: () => stream, close: () => {}, return: () => stream.return() };
  },
}));
const {loadConfig} = await import(${JSON.stringify(new URL("../../../core/src/config.ts", import.meta.url).href)});
const config = loadConfig();
loadConfig({rules:{...config.rules,enabled:false}});
await import(${JSON.stringify(new URL("../claude-sdk.ts", import.meta.url).href)});
const {createBackend} = await import(${JSON.stringify(new URL("../registry.ts", import.meta.url).href)});
for (const id of ["missing", "older-cli", "late"]) {
  const session = await createBackend("claude").resumeSession(id,{cwd:process.cwd(),orcMcp:false,executionHost:null});
  try {
    await session.send("Fixture request");
    const events = await Array.fromAsync(session.events());
    if (!events.some(event => event.type === "error")) throw new Error("No normalized error");
    const retryable = events.some(event => event.type === "error" && event.nativeSessionUnavailable);
    if (retryable !== (id !== "late")) throw new Error("Wrong resume classification: " + id);
  } finally { await session.close(); }
}
const {NativeSessionUnavailableError} = await import(${JSON.stringify(new URL("../types.ts", import.meta.url).href)});
const session = await createBackend("claude").resumeSession("older-cli",{cwd:process.cwd(),orcMcp:false,executionHost:null});
try {
  session.setGoal(null);
  const error = await session.send("Fixture request").then(() => null, error => error);
  if (!(error instanceof NativeSessionUnavailableError)) throw new Error("Clearing a goal hid the lost session: " + error);
} finally { await session.close(); }
`;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: resolve(import.meta.dir, "../.."),
    timeout: 15000,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toMatchObject({
    exitCode: 0,
  });
});
