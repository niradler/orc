import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changes } from "@orcai/core/changes";
import {
  ChannelConnectionSchema,
  ChannelMessageSchema,
  ChannelRouteSchema,
} from "@orcai/core/channels";
import { resetConfig } from "@orcai/core/config";
import { ChannelStore } from "@orcai/db/channels";
import { type ChannelTransport, ProviderFailure } from "./providers/base.js";
import { channelProvider } from "./providers/registry.js";
import { slackInbound } from "./providers/slack.js";
import { slackUserInbound } from "./providers/slack-user.js";
import { routeMessage } from "./routing.js";
import { ChannelService } from "./service.js";

const original = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ORC_HOME: process.env.ORC_HOME,
};
const home = mkdtempSync(join(tmpdir(), "orc-channels-"));
beforeAll(() => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.ORC_HOME = join(home, ".orc");
  resetConfig();
});
afterAll(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfig();
  rmSync(home, { recursive: true, force: true });
});
const inbound = {
  connection: "test",
  sender: "nir",
  chat: "private",
  text: "help deploy",
  message_id: "m1",
  kind: "message" as const,
  is_direct: true,
  is_mention: false,
};
const route = (id: string, condition: unknown) =>
  ChannelRouteSchema.parse({
    id,
    name: id,
    condition,
    action: { type: "agent", agent: "codex", project_id: "project" },
  });

test("ordered nested AND/OR/NOT routing is first-match and defaults to no route", () => {
  const a = route("a", {
    all: [
      { field: "is_direct", op: "is", value: true },
      {
        any: [
          { field: "text", op: "starts_with", value: "help" },
          { field: "command", op: "is", value: "deploy" },
        ],
      },
      { not: { field: "sender", op: "in", value: ["blocked"] } },
    ],
  });
  const b = route("b", { field: "is_direct", op: "is", value: true });
  expect(routeMessage([a, b], inbound)?.id).toBe("a");
  expect(routeMessage([{ ...a, enabled: false }, b], inbound)?.id).toBe("b");
  expect(routeMessage([a], { ...inbound, sender: "blocked" })).toBeUndefined();
  expect(() => route("bad", { all: [] })).toThrow();
  expect(() => route("bad", { field: "text", op: "matches", value: "(a+)+" })).toThrow();
});

test("a thread continuation still applies the route's condition to the current sender", () => {
  const block = ChannelRouteSchema.parse({
    id: "block-bob",
    name: "block-bob",
    condition: { field: "sender", op: "is", value: "bob" },
    action: { type: "ignore" },
  });
  const assistant = route("assistant", {
    all: [
      { field: "text", op: "starts_with", value: "asst" },
      { field: "sender", op: "in", value: ["nir", "dana"] },
    ],
  });
  const worker = route("worker", { field: "is_direct", op: "is", value: true });
  const opener = (r: { id: string }) => (r.id === "assistant" ? "asst hello" : undefined);
  const reply = { ...inbound, thread: "t1", is_followup: true, text: "no prefix" };
  expect(routeMessage([assistant, worker], reply, undefined, opener)?.id).toBe("assistant");
  expect(
    routeMessage([assistant, worker], { ...reply, sender: "dana" }, undefined, opener)?.id,
  ).toBe("assistant");
  expect(
    routeMessage([assistant, worker], { ...reply, sender: "eve" }, undefined, opener)?.id,
  ).toBe("worker");
  expect(
    routeMessage([block, assistant, worker], { ...reply, sender: "bob" }, undefined, opener)?.id,
  ).toBe("block-bob");
  const otherwise = ChannelRouteSchema.parse({
    id: "otherwise",
    name: "otherwise",
    condition: { always: true },
    action: { type: "ignore" },
  });
  expect(routeMessage([assistant, otherwise], reply, undefined, opener)?.id).toBe("assistant");
  expect(
    routeMessage([assistant, otherwise], { ...reply, sender: "eve" }, undefined, opener)?.id,
  ).toBe("otherwise");
  const dana = route("dana", { field: "sender", op: "is", value: "dana" });
  expect(
    routeMessage([dana, assistant, otherwise], { ...reply, sender: "dana" }, undefined, opener)?.id,
  ).toBe("dana");
  const open = route("open", { always: true });
  expect(
    routeMessage([block, open], { ...reply, sender: "bob" }, undefined, (r) =>
      r.id === "open" ? "hi" : undefined,
    )?.id,
  ).toBe("block-bob");
});

test("Otherwise is explicit, last, optional and does not shadow earlier enabled rules", () => {
  const specific = route("specific", { field: "is_direct", op: "is", value: true });
  const fallback = route("otherwise", { always: true });
  expect(routeMessage([specific, fallback], inbound)?.id).toBe("specific");
  expect(routeMessage([specific, fallback], { ...inbound, is_direct: false })?.id).toBe(
    "otherwise",
  );
  expect(routeMessage([{ ...specific, enabled: false }, fallback], inbound)?.id).toBe("otherwise");
  expect(routeMessage([{ ...fallback, enabled: false }], inbound)).toBeUndefined();
  const connection = {
    id: "test",
    name: "test",
    provider: "telegram",
    routes: [specific, fallback],
  };
  expect(ChannelConnectionSchema.parse(connection).routes).toHaveLength(2);
  expect(() =>
    ChannelConnectionSchema.parse({ ...connection, routes: [fallback, specific] }),
  ).toThrow("Otherwise rule must be last");
  expect(() =>
    ChannelConnectionSchema.parse({
      ...connection,
      routes: [fallback, { ...fallback, id: "second" }],
    }),
  ).toThrow("Otherwise rule must be last");
  expect(() => route("bad", { always: false })).toThrow();
  expect(() => route("bad", { not: { always: true } })).toThrow();
});

test("Otherwise never grants an unapproved sender or a forbidden project access", async () => {
  const db = new Database(":memory:");
  const service = new ChannelService(new ChannelStore(db));
  const current = ChannelConnectionSchema.parse({
    id: "test",
    name: "test",
    provider: "telegram",
    enabled: true,
    targets: [
      {
        id: "me",
        name: "me",
        chat_id: "private",
        user_ids: ["nir"],
        project_ids: ["allowed"],
        inbound: true,
      },
    ],
    routes: [route("otherwise", { always: true })],
  });
  service.connections = () => [current];
  let calls = 0;
  service.handler = async () => {
    calls++;
  };
  await service.receive({ ...inbound, sender: "intruder" });
  await service.receive(inbound);
  expect(calls).toBe(0);
  current.routes[0] = {
    ...route("otherwise", { always: true }),
    action: {
      type: "agent",
      project_id: "allowed",
      agent: "default",
      session: "continue",
      permissions: "ask",
    },
  };
  await service.receive({ ...inbound, message_id: "allowed" });
  expect(calls).toBe(1);
  db.close();
});

test("Markdown renders natively, escapes HTML and preserves links/code", () => {
  const msg = ChannelMessageSchema.parse({
    text: "**Done** [Open](https://example.com)\n\n`<secret>` <script>",
  });
  const telegram = channelProvider("telegram").render(msg).payloads[0];
  expect(telegram?.text).toContain("<b>Done</b>");
  expect(telegram?.text).toContain('<a href="https://example.com">Open</a>');
  expect(telegram?.text).toContain("<code>&lt;secret&gt;</code>");
  expect(telegram?.text).not.toContain("<script>");
  expect(channelProvider("slack").render(msg).payloads[0]?.text).toContain("*Done*");
});

test("long text is split without losing content or Unicode", () => {
  const source = "😀<&>".repeat(2000);
  const rendered = channelProvider("telegram").render(
    ChannelMessageSchema.parse({ text: source, format: "plain" }),
  );
  expect(rendered.payloads.length).toBeGreaterThan(1);
  expect(rendered.payloads.every((p) => String(p.text).length < 4096)).toBe(true);
  expect(rendered.payloads.map((p) => p.text).join("")).toBe(
    source.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  );
});
test("long Telegram replies use full bounded chunks and preserve line/word boundaries", () => {
  const source = Array.from(
    { length: 90 },
    (_, i) =>
      `E2E_LINE_${String(i + 1).padStart(3, "0")} | Native Telegram chat continuity and controls verified.`,
  ).join("\n");
  const result = channelProvider("telegram").render(
    ChannelMessageSchema.parse({ text: source, format: "plain" }),
  );
  const chunks = result.payloads.map((p) => String(p.text));
  expect(chunks).toHaveLength(2);
  expect(chunks.join("")).toBe(source);
  expect(chunks[0]).toEndWith("\n");
  expect(chunks.every((chunk) => chunk.length <= 4000)).toBe(true);
  const words = "Preserve every complete word across Telegram messages. ".repeat(150);
  const split = channelProvider("telegram")
    .render(ChannelMessageSchema.parse({ text: words, format: "plain" }))
    .payloads.map((p) => String(p.text));
  expect(split.join("")).toBe(words);
  expect(split.slice(0, -1).every((chunk) => chunk.endsWith(" "))).toBe(true);
});
test("Slack common rendering preserves quotation marks and task-list state", () => {
  const result = channelProvider("slack").render(
    ChannelMessageSchema.parse({ text: 'A "quoted" summary\n\n- [x] Done\n- [ ] Pending' }),
  );
  expect(result.payloads[0]?.text).toContain('A "quoted" summary');
  expect(result.payloads[0]?.text).toContain("☑ Done");
  expect(result.payloads[0]?.text).toContain("☐ Pending");
  const links = [{ label: "Open task", url: "https://example.com/task" }];
  const long = channelProvider("slack").render(
    ChannelMessageSchema.parse({ text: "*<&>".repeat(1000), links }),
  );
  expect(long.payloads.length).toBeGreaterThan(1);
  expect(long.payloads.every((p) => p.mrkdwn === false)).toBe(true);
  const blocks = long.payloads.at(-1)?.blocks as { text?: { type: string; text: string } }[];
  expect(blocks[0]?.text?.type).toBe("plain_text");
  expect(blocks[0]?.text?.text.length).toBeLessThanOrEqual(3000);
  const plain = channelProvider("slack").render(
    ChannelMessageSchema.parse({ text: "*literal* <tag>", format: "plain", links }),
  );
  expect(
    (plain.payloads[0]?.blocks as { text: { text: string; type: string } }[] | undefined)?.[0]
      ?.text,
  ).toEqual({ type: "plain_text", text: "ORC: *literal* <tag>" });
  const labels = channelProvider("slack").render(
    ChannelMessageSchema.parse({
      text: "Task",
      links: [{ label: "a".repeat(100), url: "https://example.com/task" }],
    }),
  );
  expect(labels.warnings.join(" ")).toContain("75 characters");
  expect(JSON.stringify(labels.payloads)).toContain(`"text":"${"a".repeat(75)}"`);
});

test("queued messages recheck authorization before invoking an agent", async () => {
  const db = new Database(":memory:");
  const service = new ChannelService(new ChannelStore(db));
  let current = ChannelConnectionSchema.parse({
    id: "test",
    name: "test",
    provider: "telegram",
    enabled: true,
    targets: [{ id: "me", name: "me", chat_id: "private", user_ids: ["nir"], inbound: true }],
    routes: [route("route", { field: "is_direct", op: "is", value: true })],
  });
  service.connections = () => [current];
  let calls = 0;
  let release: () => void = () => {};
  const pause = new Promise<void>((r) => {
    release = r;
  });
  service.handler = async () => {
    calls++;
    await pause;
  };
  const first = service.receive(inbound);
  await Bun.sleep(0);
  const second = service.receive({ ...inbound, message_id: "queued" });
  await Bun.sleep(0);
  current = { ...current, targets: current.targets.map((t) => ({ ...t, user_ids: [] })) };
  release();
  await Promise.all([first, second]);
  expect(calls).toBe(1);
  db.close();
});

test("Telegram polling conflicts remain stopped until an explicit configuration save", async () => {
  const db = new Database(":memory:");
  let starts = 0;
  const transport: ChannelTransport = {
    identity: async () => ({ id: "bot", name: "bot" }),
    send: async () => "1",
    edit: async () => {},
    start: async (_receive, fail) => {
      starts++;
      fail("http_409_code_409");
    },
    stop: async () => {},
  };
  const service = new ChannelService(new ChannelStore(db), () => transport);
  await service.save({
    id: "conflict",
    name: "conflict",
    provider: "telegram",
    enabled: true,
    credentials: { token: "conflict" },
  });
  await service.reconcile();
  await service.reconcile();
  expect(starts).toBe(1);
  expect(service.list().find((c) => c.id === "conflict")?.error).toContain(
    "Another Telegram poller",
  );
  await service.save({ ...service.connection("conflict"), credentials: {} });
  expect(starts).toBe(2);
  await service.stop();
  db.close();
});

test("provider failures surface readable messages in the connection list, verify and receipts", async () => {
  const db = new Database(":memory:");
  const service = new ChannelService(new ChannelStore(db), () => ({
    identity: async () => {
      throw new ProviderFailure("http_401_code_401");
    },
    send: async () => {
      throw new ProviderFailure("http_401_code_401");
    },
    edit: async () => {
      throw new ProviderFailure("http_401_code_401");
    },
    start: async () => {},
    stop: async () => {},
  }));
  await service.save({
    id: "bad-token",
    name: "Bad token",
    provider: "telegram",
    enabled: true,
    credentials: { token: "bad" },
    targets: [{ id: "me", name: "Me", chat_id: "1" }],
  });
  expect(service.list()[0]?.error).toBe(
    "Telegram rejected the bot token. Check the token from @BotFather and save the connection again.",
  );
  await expect(service.verify("bad-token")).rejects.toThrow("Telegram rejected the bot token");
  const receipt = await service.send({
    connection: "bad-token",
    target: "me",
    message: { text: "hello" },
  });
  expect(receipt).toMatchObject({
    status: "failed",
    error:
      "Telegram rejected the bot token. Check the token from @BotFather and save the connection again.",
  });
  await service.stop();
  db.close();
});

test("a transport stuck in error is restarted with backoff and saving restarts only a failing one", async () => {
  const db = new Database(":memory:");
  let now = 1_000_000;
  let starts = 0;
  let stops = 0;
  let mode: "fail" | "throw" | "ok" = "fail";
  let report: (code: string) => void = () => {};
  const transport: ChannelTransport = {
    identity: async () => ({ id: "bot", name: "bot" }),
    send: async () => "1",
    edit: async () => {},
    start: async (_receive, fail) => {
      starts++;
      report = fail;
      if (mode === "throw") throw new ProviderFailure("socket_connect_failed");
      fail(mode === "fail" ? "socket_disconnected" : "");
    },
    stop: async () => {
      stops++;
    },
  };
  const service = new ChannelService(
    new ChannelStore(db),
    () => transport,
    () => now,
  );
  const step = async (ms: number) => {
    now += ms;
    await service.reconcile();
    return starts;
  };
  await service.save({
    id: "stuck",
    name: "stuck",
    provider: "telegram",
    enabled: true,
    credentials: { token: "stuck" },
  });
  expect(starts).toBe(1);
  expect(await step(0)).toBe(1);
  expect(await step(60_000)).toBe(2);
  expect(await step(30_000)).toBe(2);
  mode = "throw";
  expect(await step(30_000)).toBe(3);
  expect(await step(120_000)).toBe(4);
  expect(await step(120_000)).toBe(4);
  mode = "ok";
  expect(await step(120_000)).toBe(5);
  expect(service.list().find((c) => c.id === "stuck")?.status).toBe("ready");
  expect(await step(3_600_000)).toBe(5);
  const stopped = stops;
  await service.save({ ...service.connection("stuck"), credentials: {} });
  expect([starts, stops]).toEqual([5, stopped]);
  report("socket_disconnected");
  await service.save({ ...service.connection("stuck"), credentials: {} });
  expect([starts, stops]).toEqual([6, stopped + 1]);
  await service.stop();
  db.close();
});

test("pairing offers and connection status changes publish a channels change, unchanged status does not", async () => {
  const db = new Database(":memory:");
  const seen: string[][] = [];
  const unsubscribe = changes.subscribe(({ resources }) => seen.push(resources));
  let fail: (code: string) => void = () => {};
  const transport: ChannelTransport = {
    identity: async () => ({ id: "bot", name: "bot" }),
    send: async () => "1",
    edit: async () => {},
    start: async (_receive, report) => {
      fail = report;
    },
    stop: async () => {},
  };
  const store = new ChannelStore(db);
  const service = new ChannelService(store, () => transport);
  try {
    await service.save({
      id: "status",
      name: "status",
      provider: "telegram",
      enabled: true,
      credentials: { token: "status" },
    });
    expect(seen).toEqual([["channels"]]);
    await service.reconcile();
    expect(seen).toHaveLength(1);
    fail("http_500");
    expect(seen).toHaveLength(2);
    const pairing = store.createPairing("status");
    store.offerPairing("status", pairing.token, { chat_id: "a", user_id: "a", name: "a" });
    expect(seen).toHaveLength(3);
    expect(seen.flat().every((resource) => resource === "channels")).toBe(true);
  } finally {
    unsubscribe();
    await service.stop();
    db.close();
  }
});

test("native overrides pass arbitrary provider fields intact; credentials are hidden; sends are idempotent", async () => {
  const db = new Database(":memory:");
  const sent: unknown[] = [];
  const transport: ChannelTransport = {
    identity: async () => ({ id: "bot", name: "bot" }),
    send: async (payload) => {
      sent.push(payload);
      return "1";
    },
    edit: async () => {},
    start: async () => {},
    stop: async () => {},
  };
  const service = new ChannelService(new ChannelStore(db), () => transport);
  await service.save({
    id: "test",
    name: "Test",
    provider: "telegram",
    enabled: true,
    credentials: { token: "private-token" },
    targets: [{ id: "me", name: "Nir", chat_id: "private" }],
  });
  expect(JSON.stringify(service.list())).not.toContain("private-token");
  const input = {
    connection: "test",
    target: "me",
    message: { text: "**generated**" },
    overrides: {
      text: "<i>native</i>",
      parse_mode: "HTML",
      future_provider_option: { array: [1, true, { nested: "unchanged" }] },
    },
    idempotency_key: "same",
  };
  const receipt = await service.send(input);
  expect(receipt.status).toBe("accepted");
  expect(sent[0]).toMatchObject({ ...input.overrides, chat_id: "private" });
  expect((await service.send(input)).id).toBe(receipt.id);
  expect(sent).toHaveLength(1);
  expect(service.send({ ...input, message: { text: "different" } })).rejects.toThrow("Idempotency");
  expect(service.send({ ...input, overrides: { chat_id: "outsider" } })).rejects.toThrow("routing");
  await service.stop();
  db.close();
});

test("pairing is expiring and single-use; leases isolate transport owners", () => {
  const db = new Database(":memory:");
  let time = 1000;
  const store = new ChannelStore(db, () => time);
  const p = store.createPairing("test");
  expect(store.offerPairing("wrong", p.token, { chat_id: "a", user_id: "a", name: "a" })).toBe(
    false,
  );
  expect(store.offerPairing("test", p.token, { chat_id: "a", user_id: "a", name: "a" })).toBe(true);
  expect(store.offerPairing("test", p.token, { chat_id: "b", user_id: "b", name: "b" })).toBe(
    false,
  );
  store.confirm(p.id);
  expect(() => store.confirm(p.id)).toThrow();
  expect(store.lease("bot", "one")).toBe(true);
  expect(store.lease("bot", "two")).toBe(false);
  time += 50000;
  expect(store.lease("bot", "two")).toBe(true);
  time += 600000;
  expect(() => store.pairing(p.id)).toThrow();
  db.close();
});

test("ORCs answer each other only by name, and stop after five until a person writes", async () => {
  const db = new Database(":memory:");
  try {
    const service = new ChannelService(new ChannelStore(db));
    const current = ChannelConnectionSchema.parse({
      id: "test",
      name: "Slack",
      provider: "slack",
      enabled: true,
      targets: [{ id: "team", name: "Team", chat_id: "C1", user_ids: ["*"], inbound: true }],
      routes: [route("all", { always: true })],
    });
    service.connections = () => [current];
    const handled: string[] = [];
    service.handler = async (_route, message) => {
      handled.push(message.message_id);
    };
    service.control = async () => {
      throw new Error("An ORC reached chat controls");
    };
    service.followup = () => true;
    const orc = (ts: string, text: string, extra = {}) => {
      const inbound = slackInbound(
        {
          payload: { event: { type: "message", user: "U2", channel: "C1", ts, text, ...extra } },
        },
        "test",
        "U1",
      );
      if (!inbound) throw new Error("The ORC message was discarded");
      return inbound;
    };
    await service.receive(orc("1", "ORC: <@U1> hi"));
    expect(handled).toEqual([]);

    const target = current.targets[0];
    if (!target) throw new Error("Missing recipient");
    target.user_ids = ["*", "U2"];
    await service.receive(orc("2", "ORC: nobody named", { thread_ts: "1" }));
    await service.receive(orc("3", "<@U1> in a DM", { bot_id: "B2", channel_type: "im" }));
    expect(handled).toEqual([]);

    const routes = current.routes;
    current.routes = [];
    for (let i = 0; i < 6; i++)
      await service.receive(orc(`0${i}`, "<@U1> no route", { bot_id: "B2" }));
    current.routes = routes;
    await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        service.receive(orc(`1${i}`, "<@U1> again", { bot_id: "B2", thread_ts: `${i}` })),
      ),
    );
    expect(handled).toHaveLength(5);

    service.control = async () => true;
    await service.receive({ ...orc("19", "button"), kind: "action" });
    await service.receive(orc("19b", "ORC: <@U1> after a button"));
    expect(handled).toHaveLength(5);

    service.control = async () => false;
    current.routes = [route("mentions", { field: "is_mention", op: "is", value: true })];
    await service.receive(orc("20", "a person talks"));
    await service.receive(orc("21", "ORC: <@U1> one more"));
    expect(handled).toHaveLength(6);
  } finally {
    db.close();
  }
});

test("Slack messages keep the ORC mark when native content replaces the text", async () => {
  const db = new Database(":memory:");
  try {
    const sent: unknown[] = [];
    const service = new ChannelService(new ChannelStore(db), () => ({
      identity: async () => ({ id: "B", username: "bot", name: "Bot" }),
      send: async (payload) => `${sent.push(payload.text)}`,
      edit: async (_id, payload) => void sent.push(payload.text),
      start: async () => {},
      stop: async () => {},
    }));
    const current = ChannelConnectionSchema.parse({
      id: "test",
      name: "Slack",
      provider: "slack-user",
      enabled: true,
      credentials: { token: "fixture", cookie: "fixture" },
      targets: [{ id: "room", name: "room", chat_id: "C1", outbound: true }],
    });
    service.connections = () => [current];
    const base = { connection: "test", target: "room", idempotency_key: "one" };
    const message = { text: "hello", format: "plain" as const, links: [] };
    const receipt = await service.send({ ...base, message, overrides: { text: "native" } });
    await service.edit(receipt.id, { message, overrides: { text: "edited" } });
    await service.send({
      ...base,
      idempotency_key: "two",
      message: { ...message, text: "long ".repeat(10_000) },
      overrides: { blocks: [] },
    });
    expect(sent.slice(0, 2)).toEqual(["ORC: native", "ORC: edited"]);
    expect(sent[2]).toStartWith("ORC: long");
  } finally {
    db.close();
  }
});

test("a shared channel message for someone else gets no setup notice", async () => {
  const db = new Database(":memory:");
  try {
    const service = new ChannelService(new ChannelStore(db));
    const current = ChannelConnectionSchema.parse({
      id: "test",
      name: "Slack",
      provider: "slack-user",
      enabled: true,
      targets: [{ id: "room", name: "room", chat_id: "C1", user_ids: ["U_SELF"], inbound: true }],
      routes: [],
    });
    service.connections = () => [current];
    const noticed: string[] = [];
    service.unmatched = async (message) => {
      noticed.push(message.text);
    };
    for (const [ts, text] of [
      ["1", "<@U_OTHER> what is the status?"],
      ["2", "@orc what is the status?"],
    ] as const) {
      const inbound = slackUserInbound(
        { channel: "C1", channel_type: "channel", user: "U_SELF", ts, text },
        "test",
        "U_SELF",
        "me",
        ["@orc"],
      );
      if (!inbound) throw new Error("The message was discarded");
      await service.receive(inbound);
    }
    expect(noticed).toEqual(["@orc what is the status?"]);
  } finally {
    db.close();
  }
});

test("Slack joins respect recipient and sender rules without triggering a reply", async () => {
  const db = new Database(":memory:");
  try {
    const service = new ChannelService(new ChannelStore(db));
    const current = ChannelConnectionSchema.parse({
      id: "test",
      name: "Slack",
      provider: "slack-user",
      enabled: true,
      targets: [{ id: "me", name: "me", chat_id: "C1", user_ids: ["U_SELF"], inbound: true }],
      routes: [route("all", { always: true })],
    });
    service.connections = () => [current];
    const calls: string[] = [];
    service.handler = async (selected) => {
      calls.push(selected.id);
    };
    service.unmatched = async () => {
      calls.push("unmatched");
    };
    service.control = async () => {
      calls.push("control");
      return false;
    };
    const base = {
      channel: "C1",
      user: "U_SELF",
      ts: "1",
      text: "<@U_SELF> has joined the channel",
    };
    const join = slackUserInbound({ ...base, subtype: "channel_join" }, "test", "U_SELF", "nir", [
      "@orc",
    ]);
    if (!join) throw new Error("The join event was discarded");
    await service.receive(join);
    expect(calls).toEqual([]);

    const target = current.targets[0];
    if (!target) throw new Error("Missing recipient");
    target.user_ids = ["*"];
    service.followup = () => true;
    current.routes = [
      route("mine", { field: "sender", op: "is", value: "U_SELF" }),
      route("mentions", { field: "is_mention", op: "is", value: true }),
      route("followup", { field: "is_followup", op: "is", value: true }),
    ];
    await service.receive({ ...join, thread: "1", message_id: "C1:2" });
    expect(calls).toEqual([]);

    current.routes.push(
      route("welcome", { field: "sender", op: "is", value: "slack:system:channel_join" }),
    );
    await service.receive({ ...join, message_id: "C1:3" });
    expect(calls).toEqual(["welcome"]);
    const own = slackUserInbound({ ...base, ts: "4", text: "hello" }, "test", "U_SELF", "nir", [
      "@orc",
    ]);
    if (!own) throw new Error("The user message was discarded");
    await service.receive(own);
    expect(calls).toEqual(["welcome", "control", "mine"]);
  } finally {
    db.close();
  }
});

test("unauthorized inbound and nonmatching event kinds never launch agents", async () => {
  const db = new Database(":memory:");
  const service = new ChannelService(new ChannelStore(db));
  let calls = 0;
  service.handler = async () => {
    calls++;
  };
  // Inject only configuration reading, keeping production dispatch/authorization/dedup intact.
  service.connections = () => [
    ChannelConnectionSchema.parse({
      id: "test",
      name: "test",
      provider: "telegram",
      enabled: true,
      targets: [{ id: "me", name: "me", chat_id: "private", user_ids: ["nir"], inbound: true }],
      routes: [
        route("route", {
          all: [
            { field: "kind", op: "is", value: "message" },
            { field: "is_direct", op: "is", value: true },
          ],
        }),
      ],
    }),
  ];
  await service.receive({ ...inbound, sender: "attacker" });
  await service.receive({ ...inbound, kind: "action" });
  expect(calls).toBe(0);
  await service.receive({ ...inbound, message_id: "m2" });
  await service.receive({ ...inbound, message_id: "m2" });
  expect(calls).toBe(1);
  db.close();
});

test("delivery options retain long-message chunking and edits stay bound to the original destination", async () => {
  const db = new Database(":memory:");
  const sent: Record<string, unknown>[] = [];
  const edits: Record<string, unknown>[] = [];
  let current = ChannelConnectionSchema.parse({
    id: "test",
    name: "Test",
    provider: "telegram",
    enabled: true,
    targets: [{ id: "me", name: "Me", chat_id: "original" }],
  });
  const transport: ChannelTransport = {
    identity: async () => ({ id: "bot", name: "bot" }),
    start: async () => {},
    stop: async () => {},
    send: async (payload) => {
      sent.push(payload);
      return String(sent.length);
    },
    edit: async (_id, payload) => {
      edits.push(payload);
    },
  };
  const service = new ChannelService(new ChannelStore(db), () => transport);
  service.connections = () => [current];
  const long = await service.send({
    connection: "test",
    target: "me",
    message: { text: "hello ".repeat(1500) },
    overrides: { disable_notification: true },
  });
  expect(long.status).toBe("accepted");
  expect(sent.length).toBeGreaterThan(1);
  expect(
    sent.every(
      (p) =>
        p.disable_notification === true && p.parse_mode === "HTML" && String(p.text).length < 4096,
    ),
  ).toBe(true);
  expect(long.warnings.length).toBe(1);
  const original = await service.send({
    connection: "test",
    target: "me",
    message: { text: "Original" },
    thread_id: "123",
  });
  await service.edit(original.id, { message: ChannelMessageSchema.parse({ text: "Updated" }) });
  expect(edits[0]?.message_thread_id).toBe(123);
  await expect(
    service.edit(original.id, {
      message: ChannelMessageSchema.parse({ text: "Wrong thread" }),
      thread_id: "124",
    }),
  ).rejects.toThrow("destination");
  current = { ...current, targets: current.targets.map((t) => ({ ...t, chat_id: "replacement" })) };
  await expect(
    service.edit(original.id, { message: ChannelMessageSchema.parse({ text: "Wrong chat" }) }),
  ).rejects.toThrow("destination");
  expect(edits).toHaveLength(1);
  db.close();
});

test("revoking outbound permissions stops remaining message chunks", async () => {
  const db = new Database(":memory:");
  let sends = 0;
  let current = ChannelConnectionSchema.parse({
    id: "test",
    name: "Test",
    provider: "telegram",
    enabled: true,
    targets: [{ id: "me", name: "Me", chat_id: "original" }],
  });
  const transport: ChannelTransport = {
    identity: async () => ({ id: "bot", name: "bot" }),
    start: async () => {},
    stop: async () => {},
    edit: async () => {},
    send: async () => {
      sends++;
      current = { ...current, targets: current.targets.map((t) => ({ ...t, outbound: false })) };
      return String(sends);
    },
  };
  const service = new ChannelService(new ChannelStore(db), () => transport);
  service.connections = () => [current];
  const result = await service.send({
    connection: "test",
    target: "me",
    message: { text: "long ".repeat(2000) },
  });
  expect(result.status).toBe("partial");
  expect(sends).toBe(1);
  expect(service.get(result.id).status).toBe("partial");
  db.close();
});

test("rotating an environment credential replaces only its owned transport", async () => {
  const db = new Database(":memory:");
  const previous = process.env.ORC_TELEGRAM_TOKEN;
  const tokens: string[] = [];
  let stops = 0;
  const service = new ChannelService(new ChannelStore(db), (_connection, credentials) => {
    tokens.push(credentials.token ?? "");
    return {
      identity: async () => ({ id: "bot", name: "bot" }),
      send: async () => "1",
      edit: async () => {},
      start: async () => {},
      stop: async () => {
        stops++;
      },
    };
  });
  try {
    process.env.ORC_TELEGRAM_TOKEN = "first-fixture";
    await service.save({
      id: "rotation",
      name: "Rotation",
      provider: "telegram",
      enabled: true,
      credentials: { token: "env:ORC_TELEGRAM_TOKEN" },
    });
    process.env.ORC_TELEGRAM_TOKEN = "second-fixture";
    await service.reconcile();
    expect(tokens).toEqual(["first-fixture", "second-fixture"]);
    expect(stops).toBe(1);
    expect(service.list().find((c) => c.id === "rotation")?.status).toBe("ready");
  } finally {
    await service.stop();
    db.close();
    if (previous === undefined) delete process.env.ORC_TELEGRAM_TOKEN;
    else process.env.ORC_TELEGRAM_TOKEN = previous;
  }
});

test("shutdown during identity verification cannot start a new listener afterward", async () => {
  const db = new Database(":memory:");
  let resolveIdentity: (value: { id: string; name: string }) => void = () => {};
  let starts = 0;
  const identity = new Promise<{ id: string; name: string }>((resolve) => {
    resolveIdentity = resolve;
  });
  const service = new ChannelService(new ChannelStore(db), () => ({
    identity: () => identity,
    send: async () => "1",
    edit: async () => {},
    start: async () => {
      starts++;
    },
    stop: async () => {},
  }));
  const connecting = service.save({
    id: "shutdown",
    name: "Shutdown",
    provider: "telegram",
    enabled: true,
    credentials: { token: "fixture" },
  });
  await Bun.sleep(0);
  const stopping = service.stop();
  resolveIdentity({ id: "bot", name: "bot" });
  await Promise.all([connecting, stopping]);
  expect(starts).toBe(0);
  expect(service.list().find((c) => c.id === "shutdown")?.status).not.toBe("ready");
  db.close();
});
