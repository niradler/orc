import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

// Stands in for the opencode, codex and claude programs: each streams "AL" and
// "PHA", starts one tool call and then stays busy until the daemon is killed.
const args = process.argv.slice(2);
const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
const time = (): string => new Date().toISOString();

function send(value: object): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function startTranscript(path: string, lines: object[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  for (const line of lines) appendFileSync(path, `${JSON.stringify(line)}\n`);
}

type Message = {
  id?: number | string;
  type?: string;
  method?: string;
  request_id?: string;
  request?: { subtype?: string };
  params?: { cwd?: string };
};

function answerOpenCode({ id, method }: Message): void {
  const reply = (result: object): void => send({ jsonrpc: "2.0", id, result });
  const update = (value: object): void =>
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "ses_restart", update: value },
    });
  const configOptions = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "a/b",
      options: [{ value: "a/b", name: "Example" }],
    },
  ];
  if (method === "initialize")
    reply({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
    });
  else if (method === "session/new") reply({ sessionId: "ses_restart", configOptions });
  else if (method === "session/set_config_option") reply({ configOptions });
  else if (method === "session/prompt") {
    for (const text of ["AL", "PHA"])
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    update({
      sessionUpdate: "tool_call",
      toolCallId: "step-1",
      title: "sleep",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "sleep" },
    });
  }
}

const codexThread = "019b0000-0000-7000-8000-000000000825";
let codexDirectory = home;

function recordCodexThread(rollout: string): void {
  const db = new Database(join(home, ".codex", "state_5.sqlite"), { create: true });
  db.exec(
    "CREATE TABLE threads (id TEXT, title TEXT, name TEXT, cwd TEXT, preview TEXT, first_user_message TEXT, tokens_used INTEGER, rollout_path TEXT, created_at_ms INTEGER, created_at INTEGER, updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER, source TEXT)",
  );
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  db.query(
    "INSERT INTO threads VALUES (?1, 'go', NULL, ?2, 'go', 'go', 1, ?3, ?4, ?5, ?4, ?5, 0, 'appServer')",
  ).run(codexThread, codexDirectory, rollout, now, seconds);
  db.close();
}

function answerCodex({ id, method, params }: Message): void {
  const notify = (name: string, value: object): void =>
    send({ method: name, params: { threadId: codexThread, turnId: "turn-1", ...value } });
  if (method === "initialize") send({ id, result: {} });
  else if (method === "config/read") send({ id, result: { config: {} } });
  else if (method === "model/list")
    send({ id, result: { data: [{ model: "fixture", isDefault: true }] } });
  else if (method === "thread/start") {
    codexDirectory = params?.cwd ?? codexDirectory;
    send({ id, result: { thread: { id: codexThread }, model: "fixture" } });
  } else if (method === "turn/start") {
    send({ id, result: { turn: { id: "turn-1" } } });
    notify("item/agentMessage/delta", { itemId: "message-1", delta: "AL" });
    notify("item/agentMessage/delta", { itemId: "message-1", delta: "PHA" });
    notify("item/started", {
      item: { id: "item_1", type: "commandExecution", command: "sleep", cwd: codexDirectory },
    });
    const rollout = join(
      home,
      ".codex",
      "sessions",
      "2027",
      "01",
      "01",
      `rollout-${codexThread}.jsonl`,
    );
    startTranscript(rollout, [
      {
        timestamp: time(),
        type: "session_meta",
        payload: {
          id: codexThread,
          timestamp: time(),
          cwd: codexDirectory,
          originator: "orc",
          cli_version: "1.0.0",
        },
      },
      {
        timestamp: time(),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ALPHA" }],
        },
      },
      {
        timestamp: time(),
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: JSON.stringify({ command: "sleep" }),
          call_id: "call_1",
        },
      },
    ]);
    recordCodexThread(rollout);
  } else if (id !== undefined && method) send({ id, result: {} });
}

const sessionFlag = args.indexOf("--session-id");
const claudeSession =
  (sessionFlag >= 0 ? args[sessionFlag + 1] : undefined) ?? "0b000000-0000-4000-8000-000000000825";
let claudeStarted = false;

function answerClaude(message: Message): void {
  if (message.type === "control_request") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response:
          message.request?.subtype === "initialize"
            ? { commands: [], models: [], account: {}, output_style: "default" }
            : {},
      },
    });
    return;
  }
  if (message.type !== "user" || claudeStarted) return;
  claudeStarted = true;
  registerClaudeSession();
  const session = { session_id: claudeSession, parent_tool_use_id: null };
  const tool = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep" } };
  send({
    type: "system",
    subtype: "init",
    uuid: crypto.randomUUID(),
    session_id: claudeSession,
    cwd: process.cwd(),
    tools: [],
    mcp_servers: [],
    model: "fixture",
    permissionMode: "default",
    slash_commands: [],
    apiKeySource: "none",
  });
  for (const text of ["AL", "PHA"])
    send({
      type: "stream_event",
      uuid: crypto.randomUUID(),
      ...session,
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    });
  const recorded = [{ type: "text", text: "ALPHA" }, tool].map((block) => ({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "fixture",
    content: [block],
    stop_reason: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  for (const entry of recorded)
    send({ type: "assistant", uuid: crypto.randomUUID(), ...session, message: entry });
  const line = (type: string, value: object): object => ({
    type,
    uuid: crypto.randomUUID(),
    sessionId: claudeSession,
    cwd: process.cwd(),
    timestamp: time(),
    message: value,
  });
  startTranscript(
    join(
      home,
      ".claude",
      "projects",
      process.cwd().replace(/[^a-zA-Z0-9]/g, "-"),
      `${claudeSession}.jsonl`,
    ),
    [line("user", { role: "user", content: "go" }), ...recorded.map((e) => line("assistant", e))],
  );
}

function registerClaudeSession(): void {
  const directory = join(home, ".claude", "sessions");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${process.pid}.json`),
    JSON.stringify({
      pid: process.pid,
      sessionId: claudeSession,
      cwd: process.cwd(),
      entrypoint: "sdk-ts",
      startedAt: Date.now(),
      updatedAt: Date.now(),
    }),
  );
}

function pickAnswer(): ((message: Message) => void) | undefined {
  if (args.includes("acp")) return answerOpenCode;
  if (args.includes("app-server")) return answerCodex;
  return args.includes("stream-json") ? answerClaude : undefined;
}

const answer = pickAnswer();
if (!answer) {
  console.log(args.includes("mcp") ? "[]" : "1.0.0");
  process.exit(0);
}
const input = createInterface({ input: process.stdin });
input.on("line", (line) => answer(JSON.parse(line)));
input.on("close", () => process.exit(0));
