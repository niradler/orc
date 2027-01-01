import { afterAll, beforeAll, expect, test } from "bun:test";
import { type ChatEvent, ChatSettingsSchema, ChatThreadSchema } from "@orcai/core/chat";
import type { HumanRequest } from "@orcai/core/human-requests";
import {
  type NotificationPage,
  notificationGroup,
  type OrcNotification,
} from "@orcai/core/notifications";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { publishJobNotification, publishNotification } from "@orcai/db/notification-producers";
import { NotificationStore } from "@orcai/db/notifications";
import { executeJob } from "@orcai/runner/executor";
import {
  answerChatNotification,
  maintainNotifications,
  recordChatNotification,
  recordObservedNotification,
  retireChatNotifications,
} from "../notifications.js";
import { formatNativeStarter } from "../sessions/native-starter.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
beforeAll(() => {
  app = setupTestApp();
});
afterAll(teardownTestApp);

test("Assistant groups results by project and reads only the open handoff chain", async () => {
  const sqlite = getSqlite();
  const chats = new ChatStore(sqlite);
  const projectId = crypto.randomUUID();
  function save(previous?: string, instance = "assistant", project = projectId) {
    const thread = ChatThreadSchema.parse({
      id: crypto.randomUUID(),
      title: "Assistant",
      projectId: project,
      assistant: { id: instance, previous },
      config: ChatSettingsSchema.parse({}),
      cwd: process.cwd(),
      backend: "claude",
      host: null,
      runtimeId: null,
      sourceId: null,
      messages: [],
      updatedAt: Date.now(),
    });
    chats.save(thread);
    return thread;
  }
  const first = save();
  const second = save(first.id);
  const head = save(second.id);
  const fresh = save();
  const other = save(undefined, "helper");
  const separate = save(undefined, "assistant", crypto.randomUUID());
  recordChatNotification(first, "old", "finished");
  sqlite
    .query("UPDATE notifications SET path=? WHERE source_id=?")
    .run(`/chat?chatThread=${first.id}&project=${projectId}`, first.id);
  recordChatNotification(second, "failed", "failed");
  recordChatNotification(first, "pending", "approval");
  for (const thread of [head, fresh, other, separate])
    recordChatNotification(thread, "done", "finished");
  new NotificationStore(sqlite).syncAssistantResultPaths();
  const list = async (): Promise<NotificationPage> =>
    (await req(app, "GET", `/notifications?project_id=${projectId}`)).json();
  const before = await list();
  expect(before.unread).toBe(3);
  const results = before.notifications.filter(
    (item) => !item.requires_action && item.source_id !== other.id,
  );
  expect(results).toHaveLength(4);
  expect(new Set(results.map(notificationGroup)).size).toBe(1);
  expect(
    results.every((item) => item.path.includes("assistant=1") && !item.path.includes("chatThread")),
  ).toBe(true);
  expect(before.notifications.find((item) => item.source_id === other.id)?.path).toContain(
    "agentInstance=helper",
  );
  expect((await req(app, "POST", `/notifications/read?session_id=${head.id}`)).status).toBe(200);
  const after = await list();
  expect(
    after.notifications
      .filter((item) => item.read_at)
      .map((item) => item.source_id)
      .sort(),
  ).toEqual([first.id, second.id, head.id].sort());
  expect(after.notifications.find((item) => item.requires_action)?.read_at).toBeNull();
  const unrelated = new NotificationStore(sqlite).list(50, 0, true, separate.projectId);
  expect(unrelated.unread).toBe(1);
});

test("should keep one completion at the last active chat, isolating backend and execution host", async () => {
  const sqlite = getSqlite();
  const chats = new ChatStore(sqlite);
  const runtimeId = crypto.randomUUID();
  const nativeSourceId = `old-native-${runtimeId}`;
  const base = {
    title: "Session identity fixture",
    config: ChatSettingsSchema.parse({}),
    cwd: process.cwd(),
    runtimeId,
    sourceId: null,
    messages: [],
    updatedAt: Date.now(),
  };
  const first = ChatThreadSchema.parse({
    ...base,
    id: crypto.randomUUID(),
    backend: "codex-cli",
    host: null,
    sourceId: nativeSourceId,
  });
  const viewed = ChatThreadSchema.parse({
    ...base,
    id: crypto.randomUUID(),
    backend: "codex",
    host: null,
    sourceId: nativeSourceId,
  });
  const remote = ChatThreadSchema.parse({
    ...base,
    id: crypto.randomUUID(),
    backend: "codex-cli",
    host: "fixture-lab",
  });
  const otherBackend = ChatThreadSchema.parse({
    ...base,
    id: crypto.randomUUID(),
    backend: "claude",
    host: null,
  });
  chats.save(first);
  const now = Date.now();
  new NotificationStore(sqlite).publish({
    type: "agent.finished",
    source_key: `old-native:${runtimeId}`,
    source_id: nativeSourceId,
    title: "Earlier native turn",
    level: "done",
    path: "/sessions",
    created_at: now - 1000,
    expires_at: now + 60000,
  });
  recordChatNotification(first, "first", "finished");
  expect(
    sqlite.query("SELECT id FROM notifications WHERE source_id=?").get(nativeSourceId),
  ).toBeNull();
  const notifications = new NotificationStore(sqlite);
  const sources = new Set([first.id, viewed.id, remote.id, otherBackend.id]);
  const completions = () =>
    notifications
      .list()
      .notifications.filter(
        (item) => item.type === "agent.finished" && sources.has(item.source_id),
      );
  chats.save(viewed);
  expect(completions().map((item) => item.source_id)).toEqual([first.id]);
  for (const thread of [remote, otherBackend]) {
    chats.save(thread);
    recordChatNotification(thread, "separate", "finished");
  }
  await Bun.sleep(2);
  recordChatNotification(viewed, "active-turn", "finished");
  expect(completions()).toHaveLength(3);
  expect(completions().some((item) => item.source_id === first.id)).toBe(false);
  expect(completions().find((item) => item.source_id === viewed.id)?.path).toContain(
    `chatThread=${viewed.id}`,
  );
  retireChatNotifications(first);
  // Continuing the native session dismisses the alias view's completion too.
  expect(completions().some((item) => item.source_id === viewed.id)).toBe(false);
  expect(
    completions()
      .map((item) => item.source_id)
      .sort(),
  ).toEqual([otherBackend.id, remote.id].sort());
  expect(completions().every((item) => item.read_at === null)).toBe(true);
  expect(
    sqlite
      .query<{ count: number }, [string]>(
        "SELECT count(*) AS count FROM notifications WHERE source_id=? AND type='agent.finished'",
      )
      .get(first.id)?.count,
  ).toBe(0);
});

test("should backfill existing chat aliases before listing and remove superseded physical rows", async () => {
  const sqlite = getSqlite();
  const runtimeId = crypto.randomUUID();
  const chats = new ChatStore(sqlite);
  const ids: string[] = [];
  for (let index = 0; index < 2; index++) {
    const thread = ChatThreadSchema.parse({
      id: crypto.randomUUID(),
      title: "Legacy view",
      config: ChatSettingsSchema.parse({}),
      cwd: process.cwd(),
      host: null,
      runtimeId,
      backend: "codex-cli",
      sourceId: null,
      messages: [],
      updatedAt: Date.now(),
    });
    chats.save(thread);
    ids.push(thread.id);
    const now = Date.now();
    new NotificationStore(sqlite).publish({
      type: "agent.finished",
      source_id: thread.id,
      source_key: `legacy-view:${thread.id}`,
      title: "Legacy completion",
      level: "done",
      path: `/activity?chatThread=${thread.id}`,
      created_at: now + index,
      expires_at: now + 60000,
    });
  }
  // The list read is pure: legacy rows stay unbackfilled until the maintenance sweep.
  const unbackfilled = await req(app, "GET", "/notifications");
  expect(unbackfilled.status).toBe(200);
  const before = (await unbackfilled.json<NotificationPage>()).notifications.filter((item) =>
    ids.includes(item.source_id),
  );
  expect(before.map((item) => item.source_id).sort()).toEqual([...ids].sort());

  maintainNotifications();
  const response = await req(app, "GET", "/notifications");
  expect(response.status).toBe(200);
  const items = (await response.json<NotificationPage>()).notifications.filter((item) =>
    ids.includes(item.source_id),
  );
  const latestId = ids[1];
  if (!latestId) throw new Error("Missing latest view");
  expect(items.map((item) => item.source_id)).toEqual([latestId]);
  expect(
    sqlite
      .query<{ count: number }, [string, string]>(
        "SELECT count(*) AS count FROM notifications WHERE source_id IN (?,?)",
      )
      .get(ids[0] ?? "", ids[1] ?? "")?.count,
  ).toBe(1);
});

test("should leave a completed turn linked to its active chat and move the next native turn to its native location", async () => {
  const sqlite = getSqlite();
  const runtimeId = crypto.randomUUID();
  const nativeId = `observed-${runtimeId}`;
  const thread = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Active location",
    config: ChatSettingsSchema.parse({}),
    cwd: process.cwd(),
    host: null,
    runtimeId,
    backend: "codex-cli",
    sourceId: null,
    messages: [],
    updatedAt: Date.now(),
  });
  new ChatStore(sqlite).save(thread);
  recordChatNotification(thread, "managed-turn", "finished");
  const event = {
    id: nativeId,
    backend: "codex",
    host: null,
    nativeId: runtimeId,
    title: "Native location",
    projectId: null,
    previous: "running",
    status: "idle",
    waiting: false,
    wasWaiting: false,
    activity: Date.now() - 1000,
  };
  recordObservedNotification(event, () => true);
  recordObservedNotification({ ...event, activity: Date.now() + 2000 }, () => true);
  await Bun.sleep(1100);
  const store = new NotificationStore(sqlite);
  const items = () =>
    store.list().notifications.filter((item) => [thread.id, nativeId].includes(item.source_id));
  expect(items()).toHaveLength(1);
  expect(items()[0]?.path).toContain(`chatThread=${thread.id}`);
  recordObservedNotification(
    { ...event, previous: "idle", status: "running", activity: Date.now() },
    () => true,
  );
  // The agent continued, so the previous completion is dismissed, not just read.
  expect(items()).toHaveLength(0);
  await Bun.sleep(2);
  recordObservedNotification({ ...event, activity: Date.now() + 60_000 }, () => true);
  await Bun.sleep(1100);
  expect(items()).toHaveLength(1);
  // The native session now opens through the chat page's live-session link.
  expect(items()[0]?.path).toContain(`/chat?sessionLive=${nativeId}`);
  expect(items()[0]?.read_at).toBeNull();
  expect(sqlite.query("SELECT id FROM notifications WHERE source_id=?").get(thread.id)).toBeNull();
});

test("should alert for a started run only when it was started from a shell and waits", async () => {
  const sqlite = getSqlite();
  const starter = crypto.randomUUID();
  const links = {
    shell: formatNativeStarter({ kind: "shell", id: starter }),
    app: formatNativeStarter({ kind: "app", id: starter }),
    none: null,
  };
  const setting = (enabled: boolean) =>
    req(app, "PATCH", "/settings", { notify_external_sessions: enabled });
  expect((await setting(true)).status).toBe(200);
  sqlite
    .query("INSERT INTO bridge_chats(id,platform,chat_id) VALUES (?,'test',?)")
    .run(starter, starter);
  const ids: string[] = [];
  for (const [kind, link] of Object.entries(links))
    for (const waiting of [true, false]) {
      const id = `${starter}-${kind}-${waiting ? "question" : "finished"}`;
      ids.push(id);
      sqlite
        .query(
          "INSERT INTO gateway_sessions(id,chat_id,backend,mode,runtime_session_id,status,native_starter_id) VALUES (?,?,'claude','headless',?,'running',?)",
        )
        .run(id, starter, id, link);
      recordObservedNotification(
        {
          id,
          backend: "claude",
          host: null,
          nativeId: id,
          title: id,
          projectId: null,
          previous: "running",
          status: waiting ? "running" : "idle",
          waiting,
          wasWaiting: false,
          activity: Date.now(),
        },
        () => true,
      );
    }
  await Bun.sleep(1100);
  expect((await setting(false)).status).toBe(200);
  const sent = new NotificationStore(sqlite)
    .list()
    .notifications.filter((item) => ids.includes(item.source_id))
    .map((item) => `${item.source_id.slice(starter.length + 1)}:${item.type}`);
  expect(sent.sort()).toEqual([
    "none-finished:agent.finished",
    "none-question:agent.question",
    "shell-question:agent.question",
  ]);
});

test("should store only the latest managed turn completion", async () => {
  const previousMock = process.env.ORC_E2E_CHAT_MOCK;
  process.env.ORC_E2E_CHAT_MOCK = "1";
  try {
    const first = await req(app, "POST", "/chat/stream", {
      messages: [{ role: "user", content: "First turn" }],
    });
    expect(first.status).toBe(200);
    const events = (await first.text())
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line): ChatEvent => JSON.parse(line.slice(5)));
    const event = events.find((event) => event.type === "thread");
    if (event?.type !== "thread") throw new Error("Missing thread event");
    const thread = ChatThreadSchema.parse(event.thread);
    const store = new NotificationStore(getSqlite());
    const previous = store.list().notifications.find((item) => item.source_id === thread.id);
    expect(previous?.type).toBe("agent.finished");
    expect(previous?.read_at).toBeNull();
    const next = await req(app, "POST", "/chat/stream", {
      threadId: thread.id,
      messages: [{ role: "user", content: "Continue" }],
    });
    expect(next.status).toBe(200);
    await next.text();
    const history = store.list().notifications.filter((item) => item.source_id === thread.id);
    expect(history).toHaveLength(1);
    expect(history.some((item) => item.id === previous?.id)).toBe(false);
    expect(history.filter((item) => item.read_at === null)).toHaveLength(1);
  } finally {
    if (previousMock === undefined) delete process.env.ORC_E2E_CHAT_MOCK;
    else process.env.ORC_E2E_CHAT_MOCK = previousMock;
  }
});

test("should dismiss every alert for an observed session that runs again", () => {
  const store = new NotificationStore(getSqlite());
  const now = Date.now();
  const base = {
    source_id: "continued",
    title: "Continued",
    path: "/sessions",
    created_at: now,
    expires_at: now + 60000,
  };
  const item = store.publish({
    ...base,
    type: "agent.finished",
    source_key: "observed:continued:old",
    level: "done",
  });
  store.publish({
    ...base,
    type: "agent.question",
    source_key: "observed:continued:question",
    level: "needs-you",
    requires_action: true,
  });
  store.publish({
    ...base,
    type: "agent.failed",
    source_key: "observed:continued:failed",
    level: "needs-you",
  });
  recordObservedNotification(
    {
      id: "continued",
      backend: "codex",
      host: null,
      nativeId: "native-continued",
      title: "Continued",
      projectId: null,
      previous: "idle",
      status: "running",
      waiting: false,
      wasWaiting: false,
      activity: now,
    },
    () => true,
  );
  expect(item).not.toBeNull();
  expect(store.list().notifications.some((entry) => entry.source_id === "continued")).toBe(false);
  expect(
    store.list(50, 0, true).notifications.some((entry) => entry.source_id === "continued"),
  ).toBe(false);
});

test("a dismissed question alert does not suppress a new question for the same session", async () => {
  const store = new NotificationStore(getSqlite());
  const now = Date.now();
  store.publish({
    type: "agent.question",
    source_key: "observed:flapped:question:old",
    source_id: "flapped",
    title: "Flapped",
    level: "needs-you",
    requires_action: true,
    path: "/sessions",
    created_at: now,
    expires_at: now + 60000,
  });
  // dismissSource leaves requires_action set; the dedup must still ignore the row.
  store.dismissSource("flapped");
  expect((await req(app, "PATCH", "/settings", { notify_external_sessions: true })).status).toBe(
    200,
  );
  recordObservedNotification(
    {
      id: "flapped",
      backend: "codex",
      host: null,
      nativeId: "native-flapped",
      title: "Flapped",
      projectId: null,
      previous: "running",
      status: "running",
      waiting: true,
      wasWaiting: false,
      activity: now,
    },
    () => true,
  );
  await Bun.sleep(1100);
  expect((await req(app, "PATCH", "/settings", { notify_external_sessions: false })).status).toBe(
    200,
  );
  const active = store.list().notifications.filter((item) => item.source_id === "flapped");
  expect(active).toHaveLength(1);
  expect(active[0]?.type).toBe("agent.question");
});

test("should authenticate notification operations and reject invalid inputs", async () => {
  for (const [method, path] of [
    ["GET", "/notifications"],
    ["PATCH", "/notifications/missing"],
    ["POST", "/notifications/read"],
  ] as const)
    expect((await app.request(`/api${path}`, { method })).status).toBe(401);
  for (const query of ["limit=0", "limit=101", "offset=-1", "unread=bad"])
    expect((await req(app, "GET", `/notifications?${query}`)).status).toBe(400);
  expect((await req(app, "PATCH", "/notifications/missing", {})).status).toBe(400);
});

test("should preserve generic types and share read/dismissal state without replaying sources", async () => {
  const now = Date.now();
  const store = new NotificationStore(getSqlite());
  const item = store.publish({
    type: "future.custom",
    source_key: "custom:api",
    source_id: "custom",
    title: "A future event",
    level: "done",
    path: "/activity",
    created_at: now,
    expires_at: now + 86400000,
  });
  if (!item) throw new Error("Expected notification");
  expect(
    (await (await req(app, "GET", "/notifications")).json<NotificationPage>()).notifications.some(
      (entry) => entry.type === "future.custom",
    ),
  ).toBe(true);
  expect((await req(app, "PATCH", `/notifications/${item.id}`, { read: true })).status).toBe(200);
  expect(
    (
      await (
        await req(app, "PATCH", `/notifications/${item.id}`, { dismissed: true })
      ).json<OrcNotification>()
    ).read_at,
  ).not.toBeNull();
  expect(
    (await (await req(app, "GET", "/notifications")).json<NotificationPage>()).notifications.some(
      (entry) => entry.id === item.id,
    ),
  ).toBe(false);
});

test("should connect human requests to history and keep notification dismissal independent", async () => {
  const response = await req(app, "POST", "/human-requests", {
    kind: "question",
    prompt: "Which color?",
    choices: ["Blue", "Green"],
    origin: { backend: "test", session_id: "notification-request", request_id: "color" },
  });
  expect(response.status).toBe(200);
  const request = await response.json<HumanRequest>();
  const page = await (await req(app, "GET", "/notifications")).json<NotificationPage>();
  const notification = page.notifications.find(
    (entry) => entry.type === "human.request" && entry.source_id === request.id,
  );
  if (!notification) throw new Error("Missing request notification");
  await req(app, "PATCH", `/notifications/${notification.id}`, { dismissed: true });
  expect(
    (await (await req(app, "GET", `/human-requests/${request.id}`)).json<HumanRequest>()).status,
  ).toBe("pending");
  const answered = await req(app, "POST", `/human-requests/${request.id}/respond`, {
    version: request.version,
    response: { kind: "question", answer: "Blue" },
  });
  expect(answered.status).toBe(200);
  const row = getSqlite()
    .query<{ requires_action: number }, [string]>(
      "SELECT requires_action FROM notifications WHERE id=?",
    )
    .get(notification.id);
  expect(row?.requires_action).toBe(0);
});

test("should expire notifications and retain their independent audit events", async () => {
  const sqlite = getSqlite();
  const now = Date.now();
  const item = new NotificationStore(sqlite).publish({
    type: "custom.expiry",
    source_key: "api:expires",
    source_id: "expiring",
    title: "Expiring alert",
    level: "done",
    path: "/activity",
    created_at: now,
    expires_at: now + 86400000,
  });
  if (!item) throw new Error("Expected notification");
  sqlite.query("UPDATE notifications SET expires_at=? WHERE id=?").run(now - 1, item.id);
  expect(
    (await (await req(app, "GET", "/notifications")).json<NotificationPage>()).notifications.some(
      (entry) => entry.id === item.id,
    ),
  ).toBe(false);
  const audit = await (
    await req(app, "GET", "/audit?entity_type=notification&scope=all&snapshot=preview")
  ).json<{ entries: { action: string; subject_ids: string[] }[] }>();
  expect(
    audit.entries.some(
      (entry) => entry.action === "notification.expired" && entry.subject_ids.includes(item.id),
    ),
  ).toBe(true);
});

test("should let a person inspect an answer without claiming the agent received it", async () => {
  const created = await (
    await req(app, "POST", "/human-requests", {
      kind: "question",
      prompt: "A reply nobody collected",
      origin: { backend: "test", session_id: "view-only", request_id: "view" },
    })
  ).json<HumanRequest>();
  const answered = await (
    await req(app, "POST", `/human-requests/${created.id}/respond`, {
      version: created.version,
      response: { kind: "question", answer: "A response" },
    })
  ).json<HumanRequest>();
  for (let attempt = 0; attempt < 2; attempt++) {
    const viewed = await (
      await req(app, "GET", `/human-requests/${created.id}/view`)
    ).json<HumanRequest>();
    expect(viewed.seen_at).toBeNull();
    expect(viewed.status).toBe("answered");
  }
  expect(
    (await req(app, "POST", `/human-requests/${created.id}/cancel`, { version: answered.version }))
      .status,
  ).toBe(200);
});

test("should label notifications with the project name or the source folder", async () => {
  const sqlite = getSqlite();
  sqlite.query("INSERT INTO projects(id,name) VALUES(?,?)").run("label-project", "Label Project");
  const notifications = new NotificationStore(sqlite);
  const title = (sourceKey: string) =>
    notifications.list(50).notifications.find((item) => item.source_id === sourceKey)?.title;
  const now = Date.now();
  const thread = ChatThreadSchema.parse({
    id: crypto.randomUUID(),
    title: "Labelled session",
    config: ChatSettingsSchema.parse({}),
    cwd: "/work/label-folder",
    host: null,
    runtimeId: null,
    backend: "codex",
    sourceId: null,
    messages: [],
    updatedAt: now,
    projectId: "label-project",
  });
  new ChatStore(sqlite).save(thread);
  recordChatNotification(thread, "labelled", "question");
  expect(
    sqlite
      .query<{ title: string; project_label: string | null }, [string]>(
        "SELECT title,project_label FROM notifications WHERE source_key=?",
      )
      .get(`chat:${thread.id}:labelled`),
  ).toEqual({ title: "Labelled session", project_label: "Label Project" });
  expect(title(thread.id)).toBe("Label Project · Labelled session");

  sqlite.query("UPDATE projects SET name=? WHERE id=?").run("Renamed Project", "label-project");
  new NotificationStore(sqlite).relabelProject("label-project", "Renamed Project");
  expect(title(thread.id)).toBe("Renamed Project · Labelled session");

  expect((await req(app, "PATCH", "/settings", { notify_external_sessions: true })).status).toBe(
    200,
  );
  const observedId = `label-${crypto.randomUUID()}`;
  recordObservedNotification(
    {
      id: observedId,
      backend: "codex",
      host: null,
      nativeId: `native-${observedId}`,
      title: "Observed session",
      projectId: null,
      cwd: "/work/\u0007folder-label",
      previous: "running",
      status: "idle",
      waiting: false,
      wasWaiting: false,
      activity: now,
    },
    () => true,
  );
  await Bun.sleep(1100);
  expect((await req(app, "PATCH", "/settings", { notify_external_sessions: false })).status).toBe(
    200,
  );
  expect(title(observedId)).toBe("folder-label · Observed session");

  const bare = publishNotification(sqlite, {
    type: "future.label",
    source_key: "label:bare",
    source_id: "label-bare",
    title: "Bare title",
    level: "done",
    path: "/activity",
    created_at: now,
    expires_at: now + 60000,
    cwd: "/work/folder-label",
  });
  expect(bare?.title).toBe("folder-label · Bare title");

  new NotificationStore(sqlite).assignProject("label-bare", "label-project");
  expect(title("label-bare")).toBe("Renamed Project · Bare title");
  new NotificationStore(sqlite).assignProject("label-bare", null, "/work/folder-label");
  expect(title("label-bare")).toBe("folder-label · Bare title");
});

test("should label job notifications with their project or working folder", async () => {
  const sqlite = getSqlite();
  sqlite.query("INSERT INTO projects(id,name) VALUES(?,?)").run("job-label-project", "Job Project");
  const job = await (
    await req(app, "POST", "/jobs", {
      name: "Labelled job",
      trigger_type: "manual",
      command: "label fixture",
      notify_on: "always",
      project_id: "job-label-project",
      working_dir: "/work/job-folder",
    })
  ).json<{ id: string }>();
  const runId = await executeJob({
    jobId: job.id,
    execution: {
      argv: [process.execPath, "-e", "process.exit(0)"],
      stdin: "",
      timeout_ms: 10000,
      cwd: process.cwd(),
    },
  });
  publishJobNotification(sqlite, runId);
  expect(
    sqlite
      .query<{ title: string; project_label: string | null }, [string]>(
        "SELECT title,project_label FROM notifications WHERE source_id=?",
      )
      .get(runId),
  ).toEqual({ title: "Labelled job finished", project_label: "Job Project" });
  expect(
    new NotificationStore(sqlite).list(100).notifications.find((item) => item.source_id === runId)
      ?.title,
  ).toBe("Job Project · Labelled job finished");
});

test("should publish real job outcomes according to notify_on and deduplicate repeats", async () => {
  for (const [policy, exit] of [
    ["always", 0],
    ["failure", 0],
    ["failure", 1],
    ["never", 1],
  ] as const) {
    const job = await (
      await req(app, "POST", "/jobs", {
        name: `notification-${policy}-${exit}`,
        trigger_type: "manual",
        command: "notification fixture",
        notify_on: policy,
      })
    ).json<{ id: string }>();
    const runId = await executeJob({
      jobId: job.id,
      execution: {
        argv: [process.execPath, "-e", `process.exit(${exit})`],
        stdin: "",
        timeout_ms: 10000,
        cwd: process.cwd(),
      },
    });
    publishJobNotification(getSqlite(), runId);
    const row = getSqlite()
      .query<{ count: number }, [string]>(
        "SELECT count(*) AS count FROM notifications WHERE source_key=?",
      )
      .get(`job:${runId}`);
    expect(row?.count).toBe(policy === "always" || (policy === "failure" && exit !== 0) ? 1 : 0);
  }
  const failed = getSqlite()
    .query<{ title: string; body: string; path: string }, []>(
      "SELECT title, body, path FROM notifications WHERE title LIKE 'notification-failure-1 %'",
    )
    .get();
  expect(failed?.title).toBe("notification-failure-1 failed");
  expect(failed?.body).toMatch(/after \d+s, exit 1/);
  expect(failed?.body).toContain("Open the run for logs.");
  expect(failed?.path).toContain("run=");
});

test("answering a chat question marks its chat and request notifications read", () => {
  const sqlite = getSqlite();
  const threadId = crypto.randomUUID();
  const requests = new HumanRequestStore(sqlite);
  const request = requests.create({
    kind: "question",
    prompt: "Which color?",
    choices: ["Blue", "Green"],
    origin: {
      backend: "claude",
      session_id: "answer-fixture",
      request_id: `answer-${threadId}`,
      chat_thread_id: threadId,
    },
  });
  const now = Date.now();
  new NotificationStore(sqlite).publish({
    type: "agent.question",
    source_key: `chat:${threadId}:run:q1`,
    source_id: threadId,
    title: "Chat question",
    level: "needs-you",
    requires_action: true,
    path: "/chat",
    created_at: now,
    expires_at: now + 60000,
  });
  requests.respond(request.id, request.version, { kind: "question", answer: "Blue" });
  answerChatNotification(threadId, "run:q1");
  const readAt = (key: string) =>
    sqlite
      .query<{ read_at: number | null }, [string]>(
        "SELECT read_at FROM notifications WHERE source_key=?",
      )
      .get(key)?.read_at ?? null;
  expect(readAt(`chat:${threadId}:run:q1`)).not.toBeNull();
  expect(readAt(`human:${request.id}`)).not.toBeNull();
});

test("fresh homes ignore external sessions", async () => {
  const sqlite = getSqlite();
  const event = {
    id: "external-quiet",
    backend: "codex",
    host: null,
    nativeId: "native-quiet",
    title: "External",
    projectId: null,
    previous: "running",
    status: "idle",
    waiting: false,
    wasWaiting: false,
    activity: Date.now(),
  };
  recordObservedNotification(event, () => true);
  await Bun.sleep(1100);
  expect(sqlite.query("SELECT 1 FROM notifications WHERE source_id=?").get(event.id)).toBeNull();
});
test("opening a session reads its whole group across pages without resolving action or touching another session", async () => {
  const db = getSqlite();
  const store = new NotificationStore(db);
  const now = Date.now();
  const project_id = "group-test";
  for (let i = 0; i < 55; i++)
    store.publish({
      source_id: `item-${i}`,
      source_key: `group-${i}`,
      session_id: i === 54 ? "other" : "owner",
      title: "Update",
      type: "monitor.failed",
      level: "needs-you",
      requires_action: true,
      path: "/chat",
      project_id,
      created_at: now,
      expires_at: now + 60000,
    });
  expect(store.list(1, 0, false, project_id).unread).toBe(2);
  expect((await req(app, "POST", "/notifications/read?session_id=")).status).toBe(400);
  expect((await req(app, "POST", "/notifications/read?session_id=owner")).status).toBe(200);
  expect(store.list(1, 0, false, project_id).unread).toBe(1);
  expect(store.list(100, 0, false, project_id, true).notifications).toHaveLength(55);
  expect(store.list(100, 0, true, project_id).notifications.map((n) => n.source_id)).toEqual([
    "item-54",
  ]);
});

test("native requests group by backend and host and stay actionable when read", async () => {
  const db = getSqlite();
  db.exec(`INSERT INTO bridge_chats(id,platform,chat_id) VALUES('native-group','test','native-group');
 INSERT INTO gateway_sessions(id,chat_id,backend,mode,runtime_session_id,status,execution_host) VALUES
 ('local-group','native-group','codex','direct','native-group','idle',NULL),
 ('remote-group','native-group','codex','direct','native-group','idle','dev'),
 ('other-group','native-group','claude','direct','native-group','idle',NULL);`);
  const store = new NotificationStore(db);
  const before = store.list().unread;
  for (const request_id of ["one", "two"]) {
    const result = await req(app, "POST", "/human-requests", {
      kind: "question",
      prompt: request_id,
      origin: { backend: "codex-cli", session_id: "native-group", request_id },
    });
    expect(result.status).toBe(200);
  }
  expect(store.list().unread).toBe(before + 1);
  expect((await req(app, "POST", "/notifications/read?session_id=local-group")).status).toBe(200);
  expect(store.list().unread).toBe(before);
  expect(
    store
      .list(100, 0, false, undefined, true)
      .notifications.filter((n) => n.session_id === "local-group" && n.read_at),
  ).toHaveLength(2);
});
