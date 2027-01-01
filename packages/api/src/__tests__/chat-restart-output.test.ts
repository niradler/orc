import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type ChatMessage, parseChatThread } from "@orcai/core/chat";
import { orcHome } from "@orcai/core/home";
import { readProviderSettings, saveProviderSettings } from "@orcai/core/provider-service";
import { ChatStore, installChat } from "@orcai/db/chat";
import { reconcileChatTurnLeases } from "../chat-recovery.js";
import {
  catchUpInterruptedTurns,
  isCatchingUp,
  type NativeTranscriptReader,
  recoveredMark,
} from "../chat-restart-output.js";
import { listTurnJournals, TurnJournal } from "../chat-turn-journal.js";
import {
  parseTranscriptBytes,
  type TranscriptBlock,
  type TranscriptTurn,
} from "../sessions/transcript.js";

const STARTED_AT = Date.parse("2027-01-01T10:00:00Z");
const FAST = { pollMs: 1, quietMs: 3, missingTranscriptMs: 20, limitMs: 2_000 };

const text = (value: string): TranscriptBlock => ({ type: "text", text: value });
const tool = (id: string, result?: string, input = "{}"): TranscriptBlock => ({
  type: "tool_use",
  id,
  name: "Read",
  input,
  ...(result === undefined ? {} : { result }),
});

function turn(role: TranscriptTurn["role"], blocks: TranscriptBlock[], second = 5): TranscriptTurn {
  return { index: 0, role, time: new Date(STARTED_AT + second * 1_000).toISOString(), blocks };
}

async function crash(streamed: string, tools: string[] = [], human?: ChatMessage) {
  const db = new Database(":memory:");
  installChat(db);
  const store = new ChatStore(db);
  const id = crypto.randomUUID();
  const runId = crypto.randomUUID();
  const prompt: ChatMessage = {
    id: crypto.randomUUID(),
    role: "user",
    content: "go",
    timestamp: STARTED_AT,
  };
  store.save(
    parseChatThread({
      id,
      title: "Crashed chat",
      config: { agent: "claude" },
      cwd: "C:/repo",
      host: null,
      backend: "claude",
      sourceId: null,
      runtimeId: "ses_native",
      transcriptMark: "old",
      messages: [prompt, ...(human ? [human] : [])],
      updatedAt: 1,
      turn: {
        runId,
        startedAt: STARTED_AT,
        status: "running",
        pid: 2_147_483_647,
        host: hostname(),
        lastHeartbeatAt: STARTED_AT,
        epoch: 1,
      },
    }),
  );
  const segment = (content: string): ChatMessage => ({
    id: crypto.randomUUID(),
    role: "assistant",
    content,
    timestamp: STARTED_AT,
    activity: [],
  });
  const live = { ...segment(""), turn: { startedAt: STARTED_AT } };
  const journal = new TurnJournal(runId, () => ({
    provider: { agent: "claude", providerId: "claude" },
    threadId: id,
    live,
    sealed: human ? [{ message: segment("SEALED"), beforeId: human.id }] : [],
  }));
  if (streamed) journal.recordEvent({ type: "text", text: streamed }, STARTED_AT + 1_000);
  for (const toolId of tools)
    journal.recordEvent(
      { type: "tool_use", data: { id: toolId, name: "Read", input: "{}" } },
      STARTED_AT + 2_000,
    );
  journal.close();
  await reconcileChatTurnLeases({ db, now: STARTED_AT + 10_000 });
  return { store, id, runId, liveId: live.id };
}

function reader(turns: TranscriptTurn[], mark = "new"): NativeTranscriptReader {
  return { readMark: async () => mark, readTurns: async () => turns };
}

const last = (store: ChatStore, id: string) => store.get(id)?.messages.at(-1);
const steps = (message: ChatMessage | undefined) =>
  message?.activity?.map((item) => (item.type === "tool" ? [item.id, item.result] : item.type));

test("output the agent wrote after the crash joins the same message", async () => {
  const { store, id, runId, liveId } = await crash("ALPHA one", ["read-1"]);
  await catchUpInterruptedTurns(
    store,
    reader([
      turn("user", [text("go")], 0),
      turn("assistant", [text("ALPHA one"), tool("read-1", "file text")]),
      turn("assistant", [tool("read-2", "more"), text("OMEGA")]),
    ]),
    () => {},
    FAST,
  );
  const thread = store.get(id);
  expect(thread?.messages).toHaveLength(2);
  expect(thread?.messages.at(-1)).toMatchObject({ id: liveId, content: "ALPHA one\n\nOMEGA" });
  expect(steps(thread?.messages.at(-1))).toEqual([
    ["read-1", "file text"],
    ["read-2", "more"],
    "status",
  ]);
  expect(thread?.transcriptMark).toBe("new");
  expect(thread && recoveredMark(thread)).toBe("new");
  expect(isCatchingUp(id)).toBe(false);
  expect(listTurnJournals()).not.toContain(runId);
});

test("text cut in the middle of a word is completed, not repeated", async () => {
  const { store, id } = await crash("Intro.\n\nAL");
  await catchUpInterruptedTurns(
    store,
    reader([turn("assistant", [text("Intro.")]), turn("assistant", [text("ALPHA then OMEGA")])]),
    () => {},
    FAST,
  );
  expect(last(store, id)?.content).toBe("Intro.\n\nALPHA then OMEGA");
});

test("provider secrets in the agent's own transcript stay out of the chat", async () => {
  const secret = "fixture-provider-secret";
  const key = 'fixture-key-line-one\nfixture-key "line two"';
  const settings = readProviderSettings();
  saveProviderSettings({
    ...settings,
    providers: [
      ...settings.providers.filter((profile) => profile.id !== "claude"),
      {
        id: "claude",
        name: "Claude",
        agent: "claude",
        enabled: true,
        executable: "",
        model: "",
        environment: [
          { name: "FIXTURE_TOKEN", value: secret, secret: true },
          { name: "FIXTURE_KEY", value: key, secret: true },
        ],
      },
    ],
  });
  try {
    const { store, id } = await crash("Token is [REDACTED].");
    const switched = store.get(id);
    if (!switched) throw new Error("The crashed chat is missing");
    switched.config.providerId = "claude-other";
    store.save(switched);
    await catchUpInterruptedTurns(
      store,
      reader([
        turn("assistant", [text(`Token is ${secret}.`)]),
        turn("assistant", [
          tool("read-1", `env: ${secret}`, JSON.stringify({ token: secret })),
          tool("read-2"),
          tool(
            "read-3",
            "written",
            `${JSON.stringify({ key, body: "x".repeat(80) }).slice(0, -2)}\n… [99 more characters]`,
          ),
        ]),
        turn("tool", [{ type: "tool_result", forId: "read-2", text: secret }]),
        turn("assistant", [text(`Long ${secret.slice(0, 12)}\n… [99 more characters]`)]),
      ]),
      () => {},
      FAST,
    );
    const saved = JSON.stringify(store.get(id));
    expect(saved).not.toContain(secret.slice(0, 12));
    expect(saved).not.toContain("fixture-key");
    expect(saved).toContain("xxxx");
    expect(last(store, id)?.content).toStartWith("Token is [REDACTED].\n\n");
    expect(steps(last(store, id))).toEqual([
      ["read-1", "env: [REDACTED]"],
      ["read-2", "[REDACTED]"],
      ["read-3", "written"],
      "status",
    ]);
  } finally {
    saveProviderSettings({ ...settings, revision: readProviderSettings().revision });
  }
});

test("a Codex step recorded under another id is not shown twice", async () => {
  const { store, id } = await crash("Looking.", ["item_1"]);
  await catchUpInterruptedTurns(
    store,
    reader([
      turn("assistant", [text("Looking.")]),
      turn("assistant", [tool("call_a", "first")]),
      turn("assistant", [tool("call_b", "second")]),
    ]),
    () => {},
    FAST,
  );
  expect(steps(last(store, id))).toEqual([["item_1", "first"], ["call_b", "second"], "status"]);
});

test("a message sent during the turn stays between the two parts of the reply", async () => {
  const human: ChatMessage = {
    id: crypto.randomUUID(),
    role: "user",
    content: "and this",
    timestamp: STARTED_AT + 3_000,
  };
  const { store, id } = await crash("LIVE", [], human);
  await catchUpInterruptedTurns(
    store,
    reader([
      turn("user", [text("go")], 0),
      turn("assistant", [text("SEALED")]),
      turn("user", [text("and this")]),
      turn("assistant", [text("LIVE")]),
      turn("assistant", [text("DONE")]),
    ]),
    () => {},
    FAST,
  );
  expect(store.get(id)?.messages.map((message) => message.content)).toEqual([
    "go",
    "SEALED",
    "and this",
    "LIVE\n\nDONE",
  ]);
});

test("a session continued in a terminal keeps its later turns out of the interrupted reply", async () => {
  const { store, id } = await crash("ALPHA");
  await catchUpInterruptedTurns(
    store,
    reader([
      turn("user", [text("go")], 0),
      turn("assistant", [text("ALPHA OMEGA")]),
      turn("user", [text("typed in a terminal")]),
      turn("assistant", [text("another answer")]),
    ]),
    () => {},
    FAST,
  );
  expect(last(store, id)?.content).toBe("ALPHA OMEGA");
  expect(store.get(id)?.transcriptMark).toBe("old");
});

test("an agent that outlives the daemon keeps adding to the same message", async () => {
  const { store, id } = await crash("ALPHA");
  const agent = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
    windowsHide: true,
  });
  try {
    const { store: liveStore, id: liveId } = await crash("ALPHA");
    const journal = new TurnJournal(liveStore.get(liveId)?.turn?.runId ?? "", () => ({
      provider: { agent: "claude", providerId: "claude" },
      threadId: liveId,
      live: liveStore.get(liveId)?.messages.at(-1) as ChatMessage,
      sealed: [],
    }));
    journal.recordAgentPids([agent.pid]);
    journal.close();
    let mark = "1";
    const turns = [turn("assistant", [text("ALPHA")])];
    let imports = 0;
    await catchUpInterruptedTurns(
      liveStore,
      { readMark: async () => mark, readTurns: async () => turns },
      () => {
        imports++;
        if (imports === 1) {
          turns.push(turn("assistant", [text("BETA")]));
          mark = "2";
        } else if (imports === 2) {
          turns.push(turn("assistant", [text("OMEGA")]));
          mark = "3";
        } else agent.kill();
      },
      FAST,
    );
    expect(last(liveStore, liveId)?.content).toBe("ALPHA\n\nBETA\n\nOMEGA");
    expect(last(store, id)?.content).toBe("ALPHA");
  } finally {
    agent.kill();
    await agent.exited;
  }
});

test("a missing transcript leaves the recorded reply as it was", async () => {
  const { store, id } = await crash("ALPHA");
  await catchUpInterruptedTurns(
    store,
    { readMark: async () => null, readTurns: async () => null },
    () => {},
    FAST,
  );
  expect(last(store, id)?.content).toBe("ALPHA");
  expect(isCatchingUp(id)).toBe(false);
});

test("a later short block inside a cut-off sentence is not taken for it", async () => {
  const { store, id } = await crash("Plan.\n\nI will mark it Done once the te");
  const turns = [
    turn("assistant", [text("Plan."), text("I will mark it Done once the tests pass.")]),
    turn("assistant", [tool("read-1", "ok")]),
    turn("assistant", [text("Done")]),
  ];
  await catchUpInterruptedTurns(store, reader(turns), () => {}, FAST);
  expect(last(store, id)?.content).toBe(
    "Plan.\n\nI will mark it Done once the tests pass.\n\nDone",
  );
  expect(steps(last(store, id))).toEqual([["read-1", "ok"], "status"]);
});

test("recorded prose missing from the transcript does not hide the cut-off block after it", async () => {
  const { store, id, liveId } = await crash("Only live.\n\nMark it Done once the te");
  const agent = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], {
    windowsHide: true,
  });
  const runId = store.get(id)?.turn?.runId ?? "";
  const journal = new TurnJournal(runId, () => ({
    provider: { agent: "claude", providerId: "claude" },
    threadId: id,
    live: store.get(id)?.messages.at(-1) as ChatMessage,
    sealed: [],
  }));
  journal.recordAgentPids([agent.pid]);
  journal.close();
  let mark = "1";
  let imports = 0;
  try {
    await catchUpInterruptedTurns(
      store,
      {
        readMark: async () => mark,
        readTurns: async () => [
          turn("assistant", [text("Mark it Done once the tests pass.")]),
          turn("assistant", [text("Done")]),
        ],
      },
      () => {
        if (++imports === 1) mark = "2";
        else agent.kill();
      },
      FAST,
    );
  } finally {
    agent.kill();
    await agent.exited;
  }
  expect(last(store, id)).toMatchObject({
    id: liveId,
    content: "Only live.\n\nMark it Done once the tests pass.\n\nDone",
  });
});

test("a temporary read error does not end the catch-up", async () => {
  const { store, id, runId } = await crash("ALPHA");
  let reads = 0;
  await catchUpInterruptedTurns(
    store,
    {
      readMark: async () => {
        if (++reads === 1) throw new Error("locked");
        return "new";
      },
      readTurns: async () => {
        if (++reads < 6) throw new Error("locked");
        return [turn("assistant", [text("ALPHA")]), turn("assistant", [text("OMEGA")])];
      },
    },
    () => {},
    FAST,
  );
  expect(last(store, id)?.content).toBe("ALPHA\n\nOMEGA");
  expect(listTurnJournals()).not.toContain(runId);
});

test("a reply longer than the transcript view limit is imported whole", async () => {
  const { store, id } = await crash("ALPHA");
  const long = `ALPHA ${"word ".repeat(6_000)}OMEGA`;
  const line = JSON.stringify({
    type: "assistant",
    timestamp: new Date(STARTED_AT + 5_000).toISOString(),
    message: { id: "m1", content: [{ type: "text", text: long }] },
  });
  const bytes = new TextEncoder().encode(line);
  const key = crypto.randomUUID();
  const shown = await parseTranscriptBytes(bytes, "claude", key);
  const full = await parseTranscriptBytes(bytes, "claude", key, { fullText: true });
  await catchUpInterruptedTurns(store, reader(full), () => {}, FAST);
  expect(last(store, id)?.content).toBe(long);
  expect(JSON.stringify(shown)).toContain("more characters]");
});

test("removing a turn record also removes a half-written compaction", async () => {
  const { store, runId } = await crash("ALPHA");
  const next = join(orcHome(), "chat-turns", `${runId}.jsonl.next`);
  writeFileSync(next, "chat text");
  await catchUpInterruptedTurns(store, reader([]), () => {}, FAST);
  expect(existsSync(next)).toBe(false);
});
