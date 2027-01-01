import { expect, test } from "bun:test";
import type { ArchiveSession } from "@orcai/core/session-archive";
import type { LiveSession, Terminal } from "../../src/api/client";
import {
  chatHistoryList,
  countedState,
  folderLabels,
  folderLocation,
  folderProjectName,
  groupByStarter,
  historyEntryState,
  nativeHistoryEntry,
  nestedLabel,
  sessionModeLabel,
  sessionModelName,
  withDescendants,
} from "../../src/lib/chat-history-list";
import { filterCounts } from "../../src/lib/session-filter";
import type { SeenRecord } from "../../src/lib/session-seen";

const saved = {
  id: "90000000-0000-4000-8000-000000000001",
  title: "Saved alias",
  updatedAt: 1,
  running: false,
  agent: "codex",
  runtimeId: "native-runtime",
  host: null,
  sourceId: "live-source",
};
const live: LiveSession = {
  id: "live-source",
  session_id: "native-runtime",
  name: "Native alias",
  agent: "codex",
  summary: null,
  tokens_used: null,
  tokens_estimated: false,
  cwd: null,
  host: null,
  pid: null,
  status: "stopped",
  project_id: "project-a",
  task: null,
  created_at: "2026-10-30T00:00:00Z",
  last_activity_at: "2026-10-30T00:00:00Z",
};
const archive: ArchiveSession = {
  id: "archive-source",
  native_id: "native-runtime",
  agent: "codex",
  project_id: "project-b",
  source_id: "source",
  title: "Archive alias",
  metadata: { subdirectory: "" },
  revision: 1,
  content_hash: "hash",
  index_revision: 1,
  embedding_error: null,
  created_at: "2026-10-30T00:00:00Z",
  updated_at: "2026-10-30T00:00:01Z",
};

test("should merge Cursor CLI aliases without merging Cursor IDE archives", () => {
  const entries = chatHistoryList(
    [],
    [{ ...saved, agent: "cursor", sourceId: null }],
    [{ ...live, agent: "cursor-agent" }],
    [
      { ...archive, agent: "cursor-agent" },
      { ...archive, id: "ide", agent: "cursor" },
    ],
  );
  expect(entries).toHaveLength(2);
  expect(entries.some((entry) => entry.id === "archive:ide")).toBe(true);
  // The saved chat keeps the row; the discovered Cursor CLI session aliases it.
  expect(entries.some((entry) => entry.id === `chat:${saved.id}`)).toBe(true);
});

test("every discovered provider appears in the chat history, including Cursor", () => {
  for (const agent of ["claude", "codex", "gemini", "opencode", "pi", "cursor", "cursor-agent"]) {
    const rows = chatHistoryList([], [], [{ ...live, agent }], []);
    expect(rows.map((row) => row.id)).toEqual(["native:live-source"]);
  }
});

test("content-search hits keep their snippets and matched fields", () => {
  const hit = {
    ...live,
    snippets: ["the phrase inside the transcript"],
    matched: ["transcript"],
    score: 2,
  };
  const [entry] = chatHistoryList([], [], [hit], []);
  expect(entry.snippets).toEqual(["the phrase inside the transcript"]);
  expect(entry.matched).toEqual(["transcript"]);
  // A transcript-only hit survives the keyword filter that would drop its title.
  expect(chatHistoryList([], [], [hit], [], "phrase", "all")).toHaveLength(1);
  expect(
    chatHistoryList([], [], [{ ...live, snippets: [], matched: [] }], [], "phrase"),
  ).toHaveLength(0);
});

test("archive project metadata cannot overwrite an authoritative native association", () => {
  for (const archiveProject of ["project-b", null]) {
    const entries = chatHistoryList(
      [],
      [saved],
      [live],
      [{ ...archive, project_id: archiveProject }],
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].projectId).toBe("project-a");
    expect(
      chatHistoryList(
        [],
        [saved],
        [live],
        [{ ...archive, project_id: archiveProject }],
        "",
        "project-a",
      ),
    ).toHaveLength(1);
    expect(
      chatHistoryList(
        [],
        [saved],
        [live],
        [{ ...archive, project_id: archiveProject }],
        "",
        "unassigned",
      ),
    ).toHaveLength(0);
  }
});

test("unknown saved ownership is accessible in All and never guessed to be Unassigned", () => {
  expect(chatHistoryList([], [saved], [], [], "", "all")).toHaveLength(1);
  expect(chatHistoryList([], [saved], [], [], "", "unassigned")).toHaveLength(0);
  expect(chatHistoryList([], [saved], [], [], "", "project-a")).toHaveLength(0);
});

test("only explicit null sources belong to Unassigned while aliases stay deduplicated", () => {
  const entries = chatHistoryList(
    [],
    [saved],
    [{ ...live, project_id: null }],
    [archive],
    "",
    "unassigned",
  );
  expect(entries).toHaveLength(1);
  expect(entries[0].id).toBe(`chat:${saved.id}`);
  expect(entries[0].projectId).toBeNull();
});

test("a merged native session is seen through any of its aliases and reads Done until then", () => {
  const [entry] = chatHistoryList([], [saved], [{ ...live, status: "idle" }], []);
  expect(entry.seenKeys).toEqual([`chat:${saved.id}`, "native:live-source"]);
  const finished = entry.updatedAt;
  expect(historyEntryState(entry, { since: finished - 1, seen: {} })).toBe("done");
  expect(
    historyEntryState(entry, { since: finished - 1, seen: { "native:live-source": finished } }),
  ).toBe("idle");
  expect(historyEntryState(entry, { since: finished + 1, seen: {} })).toBe("idle");
  expect(historyEntryState(entry, { since: finished - 1, seen: {} }, true)).toBe("idle");
});

test("unseen Done never hides a session that needs you or is working", () => {
  const waiting = chatHistoryList(
    [],
    [],
    [{ ...live, status: "running", waiting_for_human: true }],
    [],
  )[0];
  const working = chatHistoryList([], [], [{ ...live, status: "running" }], [])[0];
  const empty = { since: 0, seen: {} };
  expect(historyEntryState(waiting, empty)).toBe("needs-you");
  expect(historyEntryState(working, empty)).toBe("working");
});

test("a saved chat whose children work reads Working, and a waiting child reads Needs you", () => {
  const own = { ...saved, sourceId: null };
  const empty = { since: 0, seen: {} };
  const [idle] = chatHistoryList([], [own], [], []);
  const [working] = chatHistoryList([], [{ ...own, workingChildren: 2 }], [], []);
  const [waiting] = chatHistoryList([], [{ ...own, waitingChildren: 1 }], [], []);
  expect(historyEntryState(idle, empty, true)).toBe("idle");
  expect(historyEntryState(working, empty, true)).toBe("working");
  expect(historyEntryState(waiting, empty, true)).toBe("needs-you");
  // A native parent rolls up the same way through the shared live state.
  const [native] = chatHistoryList([], [], [{ ...live, status: "idle", working_children: 1 }], []);
  expect(historyEntryState(native, empty, true)).toBe("working");
});

const terminal: Terminal = {
  id: "term-1",
  name: "claude · repo",
  kind: "claude",
  cwd: "/repo",
  status: "running",
  exit_code: null,
  pid: 1,
  live_session_id: null,
  host: null,
  created_at: "2026-10-30T00:00:02Z",
};

test("an agent running in an ORC terminal joins the list once and shell terminals stay out", () => {
  const linked = { ...terminal, live_session_id: live.id };
  const entries = chatHistoryList([], [], [live], [], "", "all", [
    linked,
    { ...terminal, id: "term-2", kind: "shell" },
    { ...terminal, id: "term-3", status: "exited" },
  ]);
  expect(entries).toHaveLength(1);
  expect(entries[0].terminalId).toBe("term-1");

  const [own] = chatHistoryList([], [], [], [], "", "all", [terminal]);
  expect(own.id).toBe("terminal:term-1");
  expect(own.kind === "terminal" && own.terminal).toBe(terminal);
  expect(own.terminalId).toBe("term-1");
  expect(historyEntryState(own, { since: 0, seen: {} })).toBe("unknown");
  expect(chatHistoryList([], [], [], [], "", "project-a", [terminal])).toHaveLength(0);
  expect(chatHistoryList([], [], [], [], "claude", "all", [terminal])).toHaveLength(1);
  expect(chatHistoryList([], [], [], [], "nomatch", "all", [terminal])).toHaveLength(0);
});

test("folder scopes place native aliases under their project before filtering, and plain shells stay out", () => {
  const projects = [{ id: "orc", scope: "C:/Projects/orc" }];
  const native = { ...live, project_id: null, cwd: "C:\\projects\\ORC\\packages\\web" };
  const shell = { ...terminal, kind: "shell", cwd: "c:/Projects/orc" };
  const rows = chatHistoryList([], [saved], [native], [], "", "orc", [shell], projects);
  expect(rows).toHaveLength(1);
  expect(rows.map((row) => row.projectId)).toEqual(["orc"]);
  expect(rows.some((row) => row.terminalId === shell.id)).toBe(false);
  expect(rows.some((row) => row.id === `chat:${saved.id}`)).toBe(true);
  expect(
    chatHistoryList([], [], [{ ...native, project_id: "assigned" }], [], "", "orc", [], projects),
  ).toHaveLength(0);
  expect(
    chatHistoryList(
      [],
      [],
      [],
      [],
      "",
      "orc",
      [{ ...shell, cwd: "C:/Projects/orchestra" }],
      projects,
    ),
  ).toHaveLength(0);
});

test("recency follows the conversation date: opening keeps its place, a new message moves it up", () => {
  const older = {
    ...live,
    id: "live-older",
    session_id: "runtime-older",
    project_id: null,
    created_at: "2026-10-29T00:00:00Z",
    last_activity_at: "2026-10-30T00:00:00Z",
  };
  const newer = {
    ...live,
    id: "live-newer",
    session_id: "runtime-newer",
    project_id: null,
    created_at: "2026-10-29T00:00:00Z",
    last_activity_at: "2026-10-30T01:00:00Z",
  };
  // A resumed thread carries the native session's activity date, not the open time.
  const resumed = {
    ...saved,
    id: "90000000-0000-4000-8000-000000000002",
    sourceId: "live-older",
    runtimeId: "runtime-older",
    updatedAt: Date.parse(older.last_activity_at),
  };
  const opened = chatHistoryList([], [resumed], [older, newer], []);
  expect(opened.map((entry) => entry.id)).toEqual(["native:live-newer", `chat:${resumed.id}`]);
  // Sending a message bumps the conversation date and moves it to the top.
  const sent = { ...resumed, updatedAt: Date.parse("2026-10-30T02:00:00Z") };
  const afterSend = chatHistoryList([], [sent], [older, newer], []);
  expect(afterSend.map((entry) => entry.id)).toEqual([`chat:${resumed.id}`, "native:live-newer"]);
});

test("regular and Assistant history scope the same merged sessions", () => {
  const agent = { ...saved, assistantId: "assistant" };
  const regular = { ...saved, id: "regular", sourceId: null, runtimeId: null };
  const other = { ...regular, id: "other", assistantId: "other-agent" };
  const threads = [agent, regular, other];
  expect(chatHistoryList([], threads, [live], []).map((entry) => entry.id)).toEqual([
    "chat:regular",
  ]);
  expect(chatHistoryList([], threads, [live], [], "", "all", [], [], [])).toEqual([]);
  const heads = [{ id: agent.id, title: "First topic" }];
  expect(
    chatHistoryList([], threads, [live], [], "topic", "all", [], [], heads).map(
      (entry) => entry.title,
    ),
  ).toEqual(["First topic"]);
});

test("saved chats keep their recorded project after reload", () => {
  const projects = [{ id: "shop", scope: "C:/Projects/shop" }];
  const assigned = {
    ...saved,
    id: "90000000-0000-4000-8000-000000000010",
    sourceId: null,
    runtimeId: null,
    projectId: "shop",
  };
  expect(
    chatHistoryList([], [assigned], [], [], "", "shop", [], projects).map(
      (entry) => entry.projectId,
    ),
  ).toEqual(["shop"]);
  expect(chatHistoryList([], [assigned], [], [], "", "unassigned")).toHaveLength(0);
  expect(chatHistoryList([], [assigned], [], [], "", "all")).toHaveLength(1);
});

test("a folder's project name is a valid, unused slug", () => {
  expect(folderProjectName("/Users/nir/projects/nebius-ai-cloud-sft", [])).toBe(
    "nebius-ai-cloud-sft",
  );
  expect(folderProjectName("/srv/shop/api", ["API"])).toBe("shop-api");
  expect(folderProjectName("/srv/shop/api", ["api", "shop-api"])).toBe("api-2");
  expect(folderProjectName("C:\\Users\\Nir\\My Repo (old)\\", [])).toBe("My-Repo-old");
  expect(folderProjectName("/", [])).toBe("project");
  expect(folderProjectName(`/x/${"a".repeat(300)}`, [])).toHaveLength(90);
});

test("subagent sessions stay out of the list but lift their parent's state and recency", () => {
  const parent = {
    ...live,
    id: "parent",
    session_id: "p",
    name: "Review the PR",
    project_id: null,
  };
  const child = {
    ...live,
    id: "child",
    session_id: "c",
    parent_id: "parent",
    name: "Find callers",
    status: "running" as const,
    project_id: null,
    last_activity_at: "2026-10-31T00:00:00Z",
  };
  const orphan = { ...live, id: "orphan", session_id: "o", parent_id: "gone", project_id: null };
  const entries = chatHistoryList([], [], [child, parent, orphan], []);
  expect(entries.map((entry) => entry.id)).toEqual(["native:parent", "native:orphan"]);
  const [top] = entries;
  expect(top?.children).toBeUndefined();
  expect(top?.subagents).toBe(1);
  expect(entries.some((row) => row.spawned)).toBe(false);
  expect(entries[1]?.subagents).toBeUndefined();
  expect(top?.observedState).toBe("working");
  expect(top?.updatedAt).toBe(Date.parse("2026-10-31T00:00:00Z"));
  expect(top?.seenKeys).toContain("native:child");
  expect(chatHistoryList([], [], [child, parent], [], "callers").map((e) => e.id)).toEqual([
    "native:parent",
  ]);
});

test("a failed grandchild subagent marks the top session Needs you", () => {
  const parent = { ...live, id: "parent", session_id: "p", status: "idle" as const };
  const child = {
    ...live,
    id: "child",
    session_id: "c",
    parent_id: "parent",
    status: "idle" as const,
  };
  const grandchild = {
    ...live,
    id: "grandchild",
    session_id: "g",
    parent_id: "child",
    status: "error" as const,
  };
  const entries = chatHistoryList([], [], [grandchild, child, parent], [], "", "all");
  expect(entries.map((entry) => entry.id)).toEqual(["native:parent"]);
  const state = (entry: (typeof entries)[number] | undefined) =>
    entry && historyEntryState(entry, { since: 0, seen: {} }, false);
  expect(state(entries[0])).toBe("needs-you");
  const healthy = chatHistoryList(
    [],
    [],
    [{ ...grandchild, status: "idle" as const }, child, parent],
    [],
  );
  expect(healthy[0]?.observedState).toBe("idle");
});

test("an ORC chat whose last turn has a failed or waiting subagent needs you", () => {
  const tab = (status: "failed" | "waiting" | "completed") =>
    ({
      key: `tab-${status}`,
      thread: { id: `thread-${status}`, title: status, updatedAt: 1 },
      config: { agent: "claude" },
      messages: [
        {
          id: "m1",
          role: "assistant",
          content: "",
          activity: [
            { type: "subagent", id: "outer", status: "completed", activity: [] },
            { type: "subagent", id: "inner", parentId: "outer", status, activity: [] },
          ],
        },
      ],
      draft: "",
      files: [],
      queued: [],
      streaming: false,
      error: null,
      permissions: [],
      questions: [],
      activity: [],
    }) as unknown as Parameters<typeof chatHistoryList>[0][number];
  const entries = chatHistoryList([tab("failed"), tab("waiting"), tab("completed")], [], [], []);
  const state = (id: string) => entries.find((entry) => entry.id === id)?.observedState;
  expect(state("chat:thread-failed")).toBe("needs-you");
  expect(state("chat:thread-waiting")).toBe("needs-you");
  expect(state("chat:thread-completed")).toBeUndefined();
});

test("a subagent opened as a chat stays out of the list", () => {
  const parent = { ...live, id: "parent", session_id: "p", project_id: null };
  const child = { ...live, id: "child", session_id: "c", parent_id: "parent", project_id: null };
  const opened = { ...saved, id: "90000000-0000-4000-8000-000000000002", sourceId: "child" };
  const entries = chatHistoryList([], [opened], [child, parent], []);
  expect(entries.map((entry) => entry.id)).toEqual(["native:parent"]);
  expect(entries[0]?.children).toBeUndefined();
});

test("independent sessions nest under the session that started them, in a tree", () => {
  const root = { ...live, id: "root", session_id: "r", name: "SFT training", project_id: null };
  const child = {
    ...live,
    id: "child",
    session_id: "c",
    spawned_from_id: "root",
    name: "Dataset v3",
    project_id: null,
  };
  const grand = {
    ...live,
    id: "grand",
    session_id: "g",
    spawned_from_id: "child",
    name: "Benchmark baselines",
    status: "running" as const,
    project_id: null,
    last_activity_at: "2026-11-01T00:00:00Z",
  };
  const subagent = { ...live, id: "sub", session_id: "s", parent_id: "root", project_id: null };
  const orcSpawn = {
    ...saved,
    id: "90000000-0000-4000-8000-000000000003",
    title: "Spawned through ORC",
    agent: "claude",
    runtimeId: "orc-run",
    sourceId: null,
    spawnedFrom: "root",
  };
  const entries = chatHistoryList([], [orcSpawn], [grand, child, root, subagent], []);
  expect(entries.map((entry) => entry.id)).toEqual(["native:root"]);
  const [top] = entries;
  expect(top?.children?.map((entry) => [entry.id, !!entry.spawned])).toEqual([
    ["native:child", true],
    [`chat:${orcSpawn.id}`, true],
  ]);
  expect(top?.children?.[0]?.children?.map((entry) => entry.id)).toEqual(["native:grand"]);
  expect(top?.observedState).toBe("working");
  expect(top?.updatedAt).toBe(Date.parse("2026-11-01T00:00:00Z"));
  expect(nestedLabel(top?.children ?? [])).toBe("2 sessions");
  expect(withDescendants(top as NonNullable<typeof top>).map((entry) => entry.id)).toContain(
    "native:grand",
  );
  expect(chatHistoryList([], [], [grand, child, root], [], "baselines").map((e) => e.id)).toEqual([
    "native:root",
  ]);
  const loop = [
    { ...root, spawned_from_id: "child" },
    { ...child, spawned_from_id: "root" },
  ];
  expect(chatHistoryList([], [], loop, []).map((entry) => entry.id)).toHaveLength(1);
});

const worker = {
  ...saved,
  id: "worker",
  title: "Delivery rates",
  agent: "pi",
  sourceId: "live-worker",
  runtimeId: "pi-run",
  spawnedFrom: saved.id,
  projectId: "shop",
};
const parentAlias = { ...saved, id: "new-parent", updatedAt: 2 };
const workerAlias = { ...worker, id: "new-worker", updatedAt: 3, spawnedFrom: null };

for (const alias of [parentAlias, workerAlias]) {
  test(`${alias.id} preserves the verified launch path across saved and live aliases`, () => {
    const grandchild = {
      ...live,
      id: "grandchild",
      session_id: "grand",
      spawned_from_id: worker.id,
      status: "running" as const,
      last_activity_at: "2026-11-02T00:00:00Z",
    };
    const nativeWorker = {
      ...live,
      id: worker.sourceId,
      agent: "pi",
      session_id: worker.runtimeId,
    };
    const sub = { ...live, id: "sub", session_id: "sub", parent_id: nativeWorker.id };
    const rows = chatHistoryList(
      [],
      [saved, worker, alias],
      [live, nativeWorker, sub, grandchild],
      [],
    );
    expect(rows).toHaveLength(1);
    const [root] = rows;
    expect(root.id).toBe(`chat:${alias === parentAlias ? alias.id : saved.id}`);
    expect(root.children?.map((child) => child.id)).toEqual([
      `chat:${alias === workerAlias ? alias.id : worker.id}`,
    ]);
    expect(root.children?.[0]).toMatchObject({ projectId: "shop", subagents: 1 });
    expect(root.children?.[0].children?.map((child) => child.id)).toEqual(["native:grandchild"]);
    expect(root.updatedAt).toBe(Date.parse(grandchild.last_activity_at));
    expect(historyEntryState(root, { since: 0, seen: {} })).toBe("working");
  });
}

function opened(
  thread: typeof saved,
  identity: {
    host?: string;
    sourceId?: string;
    runtimeId?: string;
    spawnedBy?: { sessionId: string; at: number };
  } = {},
) {
  return {
    key: "open",
    config: { agent: thread.agent },
    thread: { id: thread.id, title: thread.title, updatedAt: 5, ...identity },
    messages: [],
    permissions: [],
    questions: [],
  } as unknown as Parameters<typeof chatHistoryList>[0][number];
}

for (const thread of [saved, worker]) {
  test(`opening the original ${thread.agent} chat merges newer saved and live aliases`, () => {
    const nativeWorker = {
      ...live,
      id: worker.sourceId,
      agent: "pi",
      session_id: worker.runtimeId,
    };
    const rows = chatHistoryList(
      [opened(thread)],
      [saved, worker, parentAlias, workerAlias],
      [live, nativeWorker],
      [],
    );
    expect(rows).toHaveLength(1);
    expect(rows.flatMap(withDescendants).map((row) => row.id)).toEqual([
      thread === saved ? `chat:${saved.id}` : "chat:new-parent",
      thread === worker ? "chat:worker" : "chat:new-worker",
    ]);
  });
}

test("a partial tab never adopts a conflicting saved identity", () => {
  for (const identity of [{ host: "remote" }, { sourceId: "other" }, { runtimeId: "other" }]) {
    const rows = chatHistoryList([opened(saved, identity)], [saved, parentAlias], [live], []);
    expect(rows.map((row) => row.kind).sort()).toEqual(["local", "saved"]);
  }
  const differentAgent = opened({ ...saved, agent: "pi" });
  const rows = chatHistoryList([differentAgent], [saved, parentAlias], [live], []);
  expect(rows.map((row) => row.kind).sort()).toEqual(["local", "saved"]);
});

test("opening a worker without launch metadata keeps its saved link and unread activity", () => {
  const rows = chatHistoryList([opened(worker)], [saved, worker], [], []);
  expect(rows.map((row) => row.id)).toEqual([`chat:${saved.id}`]);
  expect(rows[0].children?.[0]).toMatchObject({ kind: "local", id: "chat:worker" });
  expect(historyEntryState(rows[0], { since: 2, seen: {} })).toBe("done");
  expect(historyEntryState(rows[0], { since: 2, seen: { "chat:worker": 5 } })).toBe("idle");
});

test("conflicting launch records stay independent while distinct hosts and projects keep their rows", () => {
  const other = { ...saved, id: "other", sourceId: null, host: "remote" };
  const conflict = { ...workerAlias, spawnedFrom: other.id };
  const unlinked = { ...workerAlias, id: "unlinked", sourceId: null, host: "remote" };
  const rows = chatHistoryList([], [saved, other, worker, conflict, unlinked], [], []);
  expect(rows.map((row) => row.id).sort()).toEqual(
    [`chat:${saved.id}`, "chat:other", "chat:new-worker", "chat:unlinked"].sort(),
  );
  const scoped = chatHistoryList([], [saved, parentAlias, worker, workerAlias], [], [], "", "shop");
  expect(scoped.map((row) => row.id)).toEqual(["chat:new-worker"]);
  const cycle = chatHistoryList(
    [],
    [{ ...saved, spawnedFrom: worker.id }, parentAlias, worker],
    [],
    [],
  );
  expect(cycle).toHaveLength(1);
  expect(cycle.flatMap(withDescendants)).toHaveLength(2);
});

test("a launch ID shared by different live and saved parents cannot identify the starter", () => {
  const other = { ...live, id: saved.id, session_id: "different-runtime" };
  const rows = chatHistoryList([], [saved, worker], [other], []);
  expect(rows.map((row) => row.id).sort()).toEqual(
    [`chat:${saved.id}`, `native:${other.id}`, "chat:worker"].sort(),
  );
  expect(rows.some((row) => row.spawned)).toBe(false);
});

test("recorded launches survive unavailable parents without marking manual or conflicting rows", () => {
  const [merged] = chatHistoryList([], [worker, workerAlias], [], []);
  expect(merged.spawned).toBe(true);
  const [tab] = chatHistoryList([opened(worker)], [worker], [], []);
  expect(tab.spawned).toBe(true);
  const [fromTab] = chatHistoryList(
    [opened(worker, { spawnedBy: { sessionId: saved.id, at: 1 } })],
    [],
    [],
    [],
  );
  expect(fromTab.spawned).toBe(true);
  const [standalone] = chatHistoryList([], [], [{ ...live, spawned_from_id: "hidden" }], []);
  expect(standalone.spawned).toBe(true);
  const [manual] = chatHistoryList([], [workerAlias], [], []);
  expect(manual.spawned).toBeUndefined();
  const [conflict] = chatHistoryList(
    [],
    [worker, { ...workerAlias, spawnedFrom: "other" }],
    [],
    [],
  );
  expect(conflict.spawned).toBeUndefined();
  const [self] = chatHistoryList([], [{ ...worker, spawnedFrom: worker.id }], [], []);
  expect(self.spawned).toBeUndefined();
});

test("a session started from a chat in another project still lists under its own project", () => {
  const coordinator = {
    ...saved,
    id: "90000000-0000-4000-8000-000000000020",
    title: "Coordinator",
    sourceId: null,
    runtimeId: null,
    projectId: null,
  };
  const worker = {
    ...saved,
    id: "90000000-0000-4000-8000-000000000021",
    title: "Worker",
    sourceId: null,
    runtimeId: null,
    projectId: "shop",
    spawnedFrom: coordinator.id,
  };
  const helper = {
    ...worker,
    id: "90000000-0000-4000-8000-000000000022",
    title: "Helper",
    spawnedFrom: worker.id,
  };
  const ids = (scope: string) =>
    chatHistoryList([], [coordinator, worker, helper], [], [], "", scope).map((entry) => [
      entry.id,
      entry.children?.map((child) => child.id),
    ]);
  expect(ids("shop")).toEqual([[`chat:${worker.id}`, [`chat:${helper.id}`]]]);
  expect(ids("unassigned")).toEqual([[`chat:${coordinator.id}`, [`chat:${worker.id}`]]]);
  expect(ids("all")).toEqual([[`chat:${coordinator.id}`, [`chat:${worker.id}`]]]);
});

test("runs started from another project form one group in their own project", () => {
  const native = (id: string, project_id: string, starter = false) => ({
    ...live,
    id,
    session_id: `cli-${id}`,
    name: id,
    project_id,
    spawned_from_id: starter ? "starter" : null,
    starter: starter ? { id: "starter", title: "Plan release", project_id: "shop" } : null,
  });
  const starter = native("starter", "shop");
  const runs = [
    native("a", "billing", true),
    native("b", "billing", true),
    native("c", "billing", true),
  ];
  const same = native("same", "shop", true);
  const list = (sessions: LiveSession[], scope = "all", grouped = false) =>
    chatHistoryList([], [], sessions, [], "", scope, [], [], undefined, grouped);
  const all = [starter, ...runs, same];

  const [nested, ...rest] = list(all);
  expect(rest).toHaveLength(0);
  expect(nested.children).toHaveLength(4);

  const rows = list(all, "all", true);
  const parent = rows.find((row) => row.id === "native:starter");
  expect(parent?.children?.map((row) => row.id)).toEqual(["native:same"]);
  const billing = rows.filter((row) => row.projectId === "billing");
  expect(billing).toHaveLength(3);
  const [group, ...others] = groupByStarter(billing);
  expect(others).toHaveLength(0);
  expect(group).toMatchObject({ starter: { id: "native:starter", entry: { id: parent?.id } } });

  for (const grouped of [true, false]) {
    const scoped = groupByStarter(list([...runs, native("own", "billing")], "billing", grouped));
    expect(scoped).toHaveLength(2);
    expect(scoped).toContainEqual(
      expect.objectContaining({
        starter: { id: "native:starter", title: "Plan release", projectId: "shop" },
      }),
    );
  }
  expect(groupByStarter(list([same], "shop"))).toMatchObject([{ id: "native:same" }]);
});

const nativeRun = (id: string, project_id: string, from: string | null = null): LiveSession => ({
  ...live,
  id,
  session_id: `cli-${id}`,
  name: id,
  project_id,
  spawned_from_id: from,
  starter: null,
});
const tree = (entries: ReturnType<typeof chatHistoryList>): unknown[] =>
  entries.map((entry) => [entry.id, tree(entry.children ?? [])]);

for (const grouped of [true, false]) {
  const list = (sessions: LiveSession[], chats: (typeof saved)[] = [], scope = "all") =>
    chatHistoryList([], chats, sessions, [], "", scope, [], [], undefined, grouped);

  test(`only shell runs leave their starter in another project, grouped ${grouped}`, () => {
    const started = {
      ...saved,
      id: "orc-child",
      sourceId: null as never,
      runtimeId: "orc-child-run",
      running: true,
      projectId: "billing",
      spawnedFrom: "root",
    };
    const sessions = [nativeRun("root", "shop"), nativeRun("app-child", "billing", "root")];
    const [root, ...rest] = list(sessions, [started]);
    expect(rest).toHaveLength(0);
    expect(root?.children?.map((child) => child.id).sort()).toEqual([
      "chat:orc-child",
      "native:app-child",
    ]);
    expect(root?.observedState).toBe("working");

    const scoped = list(sessions, [started], "billing");
    expect(scoped.map((entry) => entry.id).sort()).toEqual(["chat:orc-child", "native:app-child"]);
    expect(groupByStarter(scoped)).toEqual(scoped);
  });

  test(`a chain that alternates projects stays one tree, grouped ${grouped}`, () => {
    const chain = [
      nativeRun("a1", "a"),
      nativeRun("b1", "b", "a1"),
      nativeRun("a2", "a", "b1"),
      nativeRun("b2", "b", "a2"),
    ];
    expect(tree(list(chain))).toEqual([
      ["native:a1", [["native:b1", [["native:a2", [["native:b2", []]]]]]]],
    ]);
  });

  test(`an ORC-started chat stays nested when a shell link agrees, grouped ${grouped}`, () => {
    const chat = { ...saved, id: "chat", projectId: "billing", spawnedFrom: "root" };
    const run = {
      ...nativeRun(saved.sourceId, "billing", "root"),
      starter: { id: "root", title: "root", project_id: "shop" },
    };
    expect(tree(list([nativeRun("root", "shop"), run], [chat]))).toEqual([
      ["native:root", [["chat:chat", []]]],
    ]);
  });
}

test("folder groups with the same name show enough of the path to tell them apart", () => {
  const folders = ["/tmp/a/e330/repo", "/tmp/a/e330b/repo", "/Users/nir/orc", null];
  const labels = folderLabels(folders);
  expect(folders.map((cwd) => labels.get(cwd))).toEqual([
    "e330/repo",
    "e330b/repo",
    "orc",
    "Unassigned",
  ]);
  expect(folderLabels(["/work/agentops"], ["agentops"]).get("/work/agentops")).toBe(
    "work/agentops",
  );
});

test("an open tab older than its saved thread still merges the native session and takes its title", () => {
  const thread = { ...saved, title: "Coding agent competition framework", updatedAt: 5 };
  const tab = {
    key: "tab-1",
    projectId: null,
    config: { agent: "codex" },
    thread: { id: saved.id, title: "finish the post and lets merge the pr", updatedAt: 1 },
    messages: [],
    draft: "",
    files: [],
    queued: [],
    permissions: [],
    questions: [],
  } as unknown as Parameters<typeof chatHistoryList>[0][number];
  const entries = chatHistoryList([tab], [thread], [live], []);
  expect(entries.map((entry) => [entry.id, entry.title])).toEqual([
    [`chat:${saved.id}`, "Coding agent competition framework"],
  ]);
});

test("a chat stays in the project it was started in when its session's folder maps elsewhere", () => {
  const thread = { ...saved, projectId: "project-chat" };
  const session = { ...live, project_id: "project-folder" };
  const [entry] = chatHistoryList([], [thread], [session], []);
  expect(entry?.projectId).toBe("project-chat");
  expect(chatHistoryList([], [thread], [session], [], "", "project-folder")).toEqual([]);
});

test("a live session shows a short model name and a readable permission mode", () => {
  const entry = (session: Partial<LiveSession>) =>
    ({ kind: "native", session: { ...live, ...session } }) as Parameters<
      typeof sessionModelName
    >[0];
  expect(sessionModelName(entry({ model: "claude-opus-5-5" }))).toBe("Opus 5.5");
  expect(sessionModelName(entry({ model: "gpt-6.1-terra" }))).toBe("GPT-6.1 Terra");
  expect(sessionModelName(entry({}))).toBe("");
  expect(sessionModeLabel("acceptEdits")).toBe("Allow edits");
  expect(sessionModeLabel("bypassPermissions")).toBe("Full access");
  expect(sessionModeLabel("plan")).toBe("Plan");
  expect(sessionModeLabel("build")).toBe("Build");
  expect(sessionModeLabel("never/danger-full-access")).toBe("Full access");
  expect(sessionModeLabel("on-request/workspace-write")).toBe("Workspace write");
  expect(sessionModeLabel("never/read-only")).toBe("Read only");
  expect(sessionModeLabel("custom")).toBe("custom");
});

test("saved and local chat sessions prefer observed runtimeModel over configured alias", () => {
  const savedEntry = {
    kind: "saved",
    thread: { ...saved, model: "opus", runtimeModel: "qwen4-max" },
  } as Parameters<typeof sessionModelName>[0];
  expect(sessionModelName(savedEntry)).toBe("Qwen4 Max");

  const localEntry = {
    kind: "local",
    tab: {
      config: { model: "default" },
      thread: { runtimeModel: "qwen4-max" },
    },
  } as unknown as Parameters<typeof sessionModelName>[0];
  expect(sessionModelName(localEntry)).toBe("Qwen4 Max");
});

test("folder identity respects host and platform aliases and combines missing paths", () => {
  const key = (cwd: string | null, host: string | null = null) =>
    folderLocation(nativeHistoryEntry({ ...live, cwd, host })).key;
  expect(key("C:\\Work\\App")).toBe(key("//?/c:/work/app/"));
  expect(key("/tmp/App")).not.toBe(key("/tmp/app"));
  expect(key("/tmp/app", "east")).not.toBe(key("/tmp/app", "west"));
  expect(key(null, "east")).toBe(key(" ", "west"));
});

test("a nested root wins without capturing sibling prefixes or explicit assignments", () => {
  const projects = [
    { id: "root", scope: "/code" },
    { id: "nested", scope: "/code/app" },
  ];
  const session = (cwd: string, project_id: string | null = null) =>
    chatHistoryList([], [], [{ ...live, cwd, project_id }], [], "", "all", [], projects)[0]
      ?.projectId;
  expect(session("/code/app/src")).toBe("nested");
  expect(session("/code/apple")).toBe("root");
  expect(session("/code/app/src", "other")).toBe("other");
});

type Tab = Parameters<typeof chatHistoryList>[0][number];
const openTab = (fields: Partial<Tab>): Tab =>
  ({
    key: "tab",
    thread: { id: saved.id, title: saved.title, updatedAt: saved.updatedAt },
    config: { agent: "codex" },
    messages: [],
    activity: [],
    draft: "",
    files: [],
    queued: [],
    permissions: [],
    questions: [],
    ...fields,
  }) as unknown as Tab;
const seenNothing = { since: 0, seen: {} };

test("a chat that failed or was cut off stays Failed until its next turn", () => {
  const state = (thread: object, native: LiveSession[] = [], tabs: Tab[] = []) => {
    const [entry] = chatHistoryList(
      tabs,
      [{ ...saved, updatedAt: Date.parse("2026-10-30T00:00:00Z"), ...thread }],
      native,
      [],
    );
    return entry && historyEntryState(entry, seenNothing);
  };
  for (const outcome of ["failed", "interrupted"] as const) {
    expect(state({ outcome })).toBe("failed");
    expect(state({ outcome }, [live])).toBe("failed");
    expect(state({ outcome }, [{ ...live, status: "running" }])).toBe("working");
    expect(state({ outcome }, [], [openTab({})])).toBe("failed");
  }
  expect(state({ outcome: "failed" }, [], [openTab({ streaming: true })])).toBe("working");
  const newer = { id: "m", role: "user" as const, content: "Again", timestamp: Date.now() };
  expect(state({ outcome: "failed" }, [], [openTab({ messages: [newer] })])).not.toBe("failed");
  expect(state({ running: true }, [], [openTab({})])).toBe("working");
});

const at = (minute: number) => Date.parse("2026-10-30T00:00:00Z") + minute * 60_000;
const counted = (entry: ReturnType<typeof chatHistoryList>[number], seen: SeenRecord) =>
  countedState(entry, historyEntryState(entry, seen), seen);

test("work finished in the agent's own CLI replaces an older failure, in a saved row and an open tab", () => {
  const thread = { ...saved, updatedAt: at(0), outcome: "failed" as const };
  const session = (status: LiveSession["status"], time: number): LiveSession => ({
    ...live,
    status,
    last_activity_at: new Date(time).toISOString(),
  });
  for (const tabs of [[], [openTab({})]]) {
    const state = (native: LiveSession) => {
      const [entry] = chatHistoryList(tabs, [thread], [native], []);
      return entry && historyEntryState(entry, { since: at(60), seen: {} });
    };
    expect(state(session("running", at(5)))).toBe("working");
    expect(state(session("idle", at(5)))).toBe("idle");
    expect(state(session("stopped", at(5)))).toBe("idle");
    expect(state(session("idle", at(-5)))).toBe("failed");
    // The failed turn's own last write can land just after the save.
    expect(state(session("idle", at(0) + 1_000))).toBe("failed");
  }
});

test("a child's failure stops marking its parent once the parent carried on or the failure was seen", () => {
  const parent = { ...saved, id: "parent", runtimeId: "p", sourceId: "p", updatedAt: at(0) };
  const child = {
    ...saved,
    id: "child",
    runtimeId: "c",
    sourceId: "c",
    spawnedFrom: "parent",
    updatedAt: at(1),
    outcome: "failed" as const,
  };
  const state = (parentAt: number, seen: SeenRecord = { since: 0, seen: {} }) => {
    const [entry] = chatHistoryList([], [{ ...parent, updatedAt: parentAt }, child], [], []);
    return entry && historyEntryState(entry, seen);
  };
  expect(state(at(0))).toBe("needs-you");
  expect(state(at(2))).toBe("done");
  expect(state(at(2), { since: at(3), seen: {} })).toBe("idle");
  expect(state(at(0), { since: 0, seen: { "chat:child": at(2) } })).not.toBe("needs-you");
  expect(state(at(0), { since: at(2), seen: {} })).toBe("idle");
});

test("a failure counts as Needs you until it is opened, and keeps its Failed icon", () => {
  const [entry] = chatHistoryList(
    [],
    [{ ...saved, updatedAt: at(0), outcome: "interrupted" as const }],
    [],
    [],
  );
  if (!entry) throw new Error("Missing row");
  const needsYou = (seen: SeenRecord) => {
    expect(historyEntryState(entry, seen)).toBe("failed");
    return filterCounts([counted(entry, seen)])["needs-you"];
  };
  expect(needsYou({ since: at(-1), seen: {} })).toBe(1);
  expect(needsYou({ since: at(-1), seen: { [entry.id]: at(1) } })).toBe(0);
  expect(needsYou({ since: at(1), seen: {} })).toBe(0);
  const seen = { since: at(-1), seen: {} };
  expect(countedState(entry, historyEntryState(entry, seen, true), seen, true)).toBe("idle");
});

test("an error in an open chat counts until its tab is viewed", () => {
  const needsYou = (attention: boolean) => {
    const [entry] = chatHistoryList([openTab({ error: "Boom", attention })], [], [], []);
    return entry && filterCounts([counted(entry, seenNothing)])["needs-you"];
  };
  expect(needsYou(true)).toBe(1);
  expect(needsYou(false)).toBe(0);
});

test("an empty discovered session has no row until it has content", () => {
  const pending = { ...live, name: "New session", transcript_pending: true };
  const rows = (session: LiveSession, terminals: Terminal[] = []) =>
    chatHistoryList([], [], [session], [], "", "all", terminals).length;
  expect(rows(pending)).toBe(0);
  expect(rows({ ...pending, name: null })).toBe(0);
  expect(rows({ ...pending, name: "Fix the login page" })).toBe(1);
  expect(rows({ ...pending, transcript_pending: false })).toBe(1);
  expect(rows({ ...pending, status: "running" })).toBe(1);
  expect(rows({ ...pending, waiting_for_human: true })).toBe(1);
});

test("a native session called New session never renames its chat", () => {
  const native = { ...live, name: "New session", transcript_pending: true };
  for (const tabs of [[], [openTab({})]])
    expect(chatHistoryList(tabs, [saved], [native], []).map((entry) => entry.title)).toEqual([
      saved.title,
    ]);
});

test("a message the server never took shows Not sent, not Working or Failed", () => {
  const message = { id: "m", role: "user" as const, content: "Hi", timestamp: 2 };
  const state = (fields: Partial<Tab>) => {
    const [entry] = chatHistoryList([openTab(fields)], [], [], []);
    return entry && historyEntryState(entry, seenNothing);
  };
  expect(state({ streaming: true, reconnecting: true, sendingQueued: message })).toBe("not-sent");
  expect(state({ queued: [message], unsentId: "m" })).toBe("not-sent");
  expect(state({ streaming: true, reconnecting: true })).toBe("working");
  expect(state({ streaming: true, sendingQueued: message, unsentId: "m" })).toBe("working");
});

test("a failed shell run from another project marks its starter only where it is nested", () => {
  const starter = { id: "starter", title: "Plan release", project_id: "shop" };
  const run = { ...nativeRun("live-source", "billing", "starter"), starter };
  const chat = {
    ...saved,
    title: "Run",
    runtimeId: run.session_id ?? "",
    updatedAt: Date.parse("2026-10-30T00:01:00Z"),
    outcome: "failed" as const,
  };
  const root = nativeRun("starter", "shop");
  const list = (sessions: LiveSession[], grouped: boolean, scope = "all") =>
    chatHistoryList([], [chat], sessions, [], "", scope, [], [], undefined, grouped);
  const states = (rows: ReturnType<typeof list>) =>
    Object.fromEntries(rows.map((row) => [row.id, historyEntryState(row, seenNothing)]));

  expect(states(list([root, run], false))).toEqual({ "native:starter": "needs-you" });
  const grouped = list([root, run], true);
  expect(states(grouped)["native:starter"]).not.toBe("needs-you");
  expect(grouped.find((row) => row.id === `chat:${saved.id}`)).toMatchObject({
    observedState: "failed",
    startedBy: { id: "native:starter" },
  });
});

test("a run keeps its starter's name when the starter is an empty session without a row", () => {
  const starter = { id: "starter", title: "Plan release", project_id: "shop" };
  const root = { ...nativeRun("starter", "shop"), name: null, transcript_pending: true };
  const run = { ...nativeRun("run", "billing", "starter"), starter };
  const rows = chatHistoryList([], [], [root, run], [], "", "all", [], [], undefined, true);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: "native:run",
    startedBy: { id: "native:starter", title: "Plan release", projectId: "shop" },
  });
});
