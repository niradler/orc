import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import type { AgentBackend } from "@orcai/agent-runtime";
import { resetConfig } from "@orcai/core/config";
import { MonitorCreateSchema } from "@orcai/core/monitors";
import { closeDb, getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { SessionMessageStore } from "@orcai/db/session-messages";
import type { GithubDeps } from "../git/github.js";
import { checkMonitors, createMonitor, startMonitorScheduler } from "../monitors.js";
import { deliverIdleSessionMessages } from "../session-message-delivery.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const url = "https://github.com/example/repo/pull/42";
const source = { kind: "github_pr", url, wait_for: "checks" } as const;
const original = "a".repeat(40);
const replacement = "b".repeat(40);
let app: ReturnType<typeof setupTestApp>;
let store: MonitorStore;
let messages: SessionMessageStore;
let now: number;
let requests: number;
let head: string;
let state: string;
let rollup: ReturnType<typeof checks> | null;
let status: number;
let denied: string | undefined;

function checks(conclusion: string | null, totalCount = 1, state = "SUCCESS") {
  return {
    state,
    contexts: { totalCount, nodes: [{ id: "id", name: "test private-fixture\n", conclusion }] },
  };
}
function batch(...results: (string | null)[]) {
  return {
    state: "SUCCESS",
    contexts: {
      totalCount: results.length,
      nodes: results.map((conclusion, i) => ({ id: String(i), name: `build-${i}`, conclusion })),
    },
  };
}
function github(): GithubDeps {
  return {
    token: "private-fixture",
    run: async () => ({ code: 1, stdout: "", stderr: "" }),
    fetch: (async (input, init) => {
      requests++;
      expect(input).toBe("https://api.github.com/graphql");
      const { query, variables } = JSON.parse(String(init?.body));
      expect(variables).toEqual({ owner: "example", name: "repo", number: 42 });
      expect(query).toContain("totalCount");
      if (denied) return Response.json({ errors: [{ type: denied, message: "private-fixture" }] });
      return Response.json(
        {
          data: {
            repository: {
              pullRequest: {
                headRefOid: head,
                state,
                mergeable: "MERGEABLE",
                reviewDecision: "CHANGES_REQUESTED",
                reviews: { nodes: [] },
                comments: { nodes: [{ id: String(requests) }] },
                reviewThreads: { nodes: [] },
                commits: { nodes: [{ commit: { oid: head, statusCheckRollup: rollup } }] },
              },
            },
          },
        },
        { status },
      );
    }) as typeof fetch,
  };
}

beforeEach(() => {
  app = setupTestApp();
  const db = getSqlite();
  db.exec(`
    INSERT INTO projects(id,name) VALUES ('p','first'),('q','second');
    INSERT INTO bridge_chats(id,platform,chat_id) VALUES ('b','test','test');
    INSERT INTO gateway_sessions(id,chat_id,backend,mode,runtime_session_id,status,project_id) VALUES
      ('owner','b','claude','direct','native-a','idle','p'),
      ('other','b','claude','direct','native-b','idle','p');
  `);
  db.query(
    "INSERT INTO session_meta(session_id,kind,target_id) VALUES ('owner','github_pr',?)",
  ).run(url);
  now = Math.floor(Date.now() / 1000);
  store = new MonitorStore(db, () => now);
  messages = new SessionMessageStore(db);
  requests = 0;
  head = original;
  state = "OPEN";
  status = 200;
  denied = undefined;
  rollup = checks(null, 1, "PENDING");
});
afterEach(teardownTestApp);

async function start(delivery: "queue" | "notify" | undefined = "queue", timeout_secs = 86400) {
  const monitor = await createMonitor(
    MonitorCreateSchema.parse({
      session_id: "owner",
      source,
      timeout_secs,
      interval_secs: 30,
      delivery,
    }),
    "native-a",
    github,
  );
  now = Math.max(now, monitor.last_check_at ?? monitor.created_at);
  return monitor;
}
const tick = () => checkMonitors({ store, pullDeps: github });
const receipts = () =>
  getSqlite().query<{ receipt: string }, []>("SELECT receipt FROM monitor_events").all();
const stop = (id: string) =>
  req(app, "POST", `/monitors/${id}/stop`, {}, { "X-ORC-Session": "native-a" });

test("a wait is exclusive to linked PRs and cannot subscribe to passive events", async () => {
  for (const [patch, expected] of [
    [{ source: { ...source, events: ["review"] } }, 400],
    [{ source: { ...source, wait_for: "anything" } }, 400],
    [{ source: { kind: "job_run", run_id: "run", wait_for: "checks" } }, 400],
    [{ session_id: "other" }, 404],
  ] as const) {
    expect(
      (
        await req(app, "POST", "/monitors", {
          session_id: "owner",
          timeout_secs: 90,
          source,
          ...patch,
        })
      ).status,
    ).toBe(expected);
  }
  expect(requests).toBe(0);
});

for (const [result, reason] of [
  ["ACTION_REQUIRED", "action required"],
  ["FAILURE", "failed checks"],
] as const) {
  test(`initial ${result} settles immediately once and redacts source data`, async () => {
    rollup = checks(result, 1, "FAILURE");
    const monitor = await start();
    expect(monitor.state).toBe("fired");
    expect(monitor.last_event).toContain(original);
    expect(monitor.last_event).toContain(reason);
    now += 900;
    await tick();
    expect(requests).toBe(1);
    expect(receipts()).toHaveLength(1);
    expect(messages.queued("other")).toHaveLength(0);
    const queued = messages.queued("owner");
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ state: "queued", sender_kind: "system" });
    expect(queued[0]?.body).toContain("untrusted");
    expect(queued[0]?.body).not.toContain("private-fixture");
  });
}

test("twelve checks report one aggregate failure including holds while other checks are still running", async () => {
  rollup = batch("FAILURE", "ACTION_REQUIRED", "CANCELLED", null, ...Array(8).fill("SUCCESS"));
  const m = await start();
  expect(m.state).toBe("fired");
  expect(m.last_event).toContain("12 checks");
  expect(m.last_event).toContain("1 failed");
  expect(m.last_event).toContain("1 action required");
  expect(m.last_event).toContain("8 passed");
  expect(m.last_event).toContain("1 pending");
  expect(m.last_event).toContain("1 cancelled");
  expect(m.last_event).toContain("build-0");
  expect(m.last_event).toContain("build-1");
  expect(messages.queued("owner")).toHaveLength(1);
  expect(requests).toBe(1);
});

test("a late registration and a changed check identity restart the green confirmation", async () => {
  rollup = batch("SUCCESS");
  const m = await start();
  expect(m.state).toBe("active");
  now += 14;
  await tick();
  expect(requests).toBe(1);
  rollup = batch(...Array(12).fill("SUCCESS"));
  now++;
  await tick();
  rollup.contexts.nodes[0] = { id: "new", name: "new job", conclusion: "SUCCESS" };
  now += 15;
  await tick();
  expect(receipts()).toHaveLength(0);
  now += 15;
  await tick();
  expect(receipts()).toHaveLength(1);
  expect(messages.queued("owner")[0]?.body).toContain("12 checks passed");
  expect(requests).toBe(4);
});

test("an aggregate separates skipped and neutral checks and tolerates reordered evidence", async () => {
  rollup = batch("SUCCESS", "SKIPPED", "NEUTRAL");
  const m = await start();
  rollup.contexts.nodes.reverse();
  now += 15;
  await tick();
  expect(store.get(m.id).last_event).toContain("1 passed, 1 skipped, 1 neutral");
  expect(receipts()).toHaveLength(1);
});

test("late red evidence overrides the pending green confirmation", async () => {
  rollup = batch("SUCCESS");
  const m = await start();
  rollup = batch(...Array(8).fill("SUCCESS"), "FAILURE", null, null, null);
  now += 15;
  await tick();
  expect(store.get(m.id).last_event).toContain("8 passed, 1 failed, 3 pending");
  expect(messages.queued("owner")).toHaveLength(1);
  expect(requests).toBe(2);
});

test("a first green at the request limit cannot spend a 33rd read or wake the owner", async () => {
  const m = await start();
  for (let i = 0; i < 30; i++) {
    now += 300;
    await tick();
  }
  rollup = checks("SUCCESS");
  now += 300;
  await tick();
  now += 15;
  await tick();
  expect(requests).toBe(32);
  expect(store.get(m.id).last_error).toContain("budget");
  expect(messages.queued("owner")).toHaveLength(0);
});

test("a deadline during green confirmation is recorded without delivery", async () => {
  rollup = checks("SUCCESS");
  const m = await start("queue", 10);
  now += 15;
  await tick();
  expect(store.get(m.id).state).toBe("expired");
  expect(receipts()).toHaveLength(0);
  expect(requests).toBe(1);
});

test("active wait reuse respects revision, owner, original delivery and explicit retry", async () => {
  const [m, repeat] = await Promise.all([start("notify"), start()]);
  expect(repeat.id).toBe(m.id);
  expect(requests).toBe(1);
  expect(await start()).toMatchObject({ id: m.id, delivery: "notify", expires_at: m.expires_at });
  getSqlite()
    .query("INSERT INTO session_meta(session_id,kind,target_id) VALUES ('other','github_pr',?)")
    .run(url);
  const other = await createMonitor(
    MonitorCreateSchema.parse({ session_id: "other", source, timeout_secs: 600 }),
    "other",
    github,
  );
  expect(other.id).not.toBe(m.id);
  head = replacement;
  const next = await start();
  expect(next.id).not.toBe(m.id);
  expect(next.last_event).toContain(replacement);
  expect(receipts()).toHaveLength(0);
  rollup = checks("FAILURE", 1, "FAILURE");
  now += 60;
  await tick();
  expect(messages.queued("owner")).toHaveLength(1);
  expect(receipts()).toHaveLength(1);
  expect((await start()).id).not.toBe(next.id);
  expect(messages.queued("owner")).toHaveLength(1);
  const claimed = messages.claimTarget("owner");
  messages.deliver(
    claimed.map((m) => m.id),
    "chat",
  );
  await start();
  expect(messages.queued("owner")).toHaveLength(1);
  expect(receipts()).toHaveLength(2);
});

test("a missing check cannot turn green until the full count returns, even with replacement IDs", async () => {
  rollup = batch("SUCCESS", null);
  const m = await start();
  rollup = batch("SUCCESS");
  for (let i = 0; i < 2; i++) {
    now += 300;
    await tick();
  }
  expect(store.get(m.id).state).toBe("active");
  expect(receipts()).toHaveLength(0);
  rollup = batch("SUCCESS", "SUCCESS");
  rollup.contexts.nodes[1] = { id: "rerun", name: "rerun", conclusion: "SUCCESS" };
  now += 300;
  await tick();
  expect(receipts()).toHaveLength(0);
  now += 15;
  await tick();
  expect(receipts()).toHaveLength(1);
});

test("truncated evidence stays silent across repeated green reads", async () => {
  rollup = checks("SUCCESS", 101);
  const m = await start();
  now += 300;
  await tick();
  expect(store.get(m.id).state).toBe("active");
  expect(receipts()).toHaveLength(0);
});

test("pending, absent and inconsistent checks stay silent through backoff until verified success", async () => {
  const m = await start();
  expect(m.last_event).toContain(original);
  for (const [delay, next] of [
    [30, rollup],
    [60, null],
    [120, checks("UNKNOWN")],
    [240, checks(null)],
    [300, checks("SUCCESS")],
    [15, checks("SUCCESS")],
  ] as const) {
    expect(store.get(m.id).next_check_at).toBe(now + delay);
    expect(receipts()).toHaveLength(0);
    now += delay - 1;
    const before = requests;
    await tick();
    expect(requests).toBe(before);
    now++;
    rollup = next;
    await tick();
    expect(requests).toBe(before + 1);
  }
  expect(store.get(m.id).state).toBe("fired");
  expect(messages.queued("owner")[0]?.body).toContain("checks passed");
  expect(requests).toBe(7);
  expect(receipts()).toHaveLength(1);
});

test("empty evidence exhausts exactly 32 requests, with no later request or agent turn", async () => {
  rollup = null;
  const m = await start();
  for (let i = 1; i <= 33; i++) {
    now += 300;
    await tick();
  }
  expect(requests).toBe(32);
  expect(store.get(m.id)).toMatchObject({ checks: 32, state: "failed", next_check_at: null });
  expect(store.get(m.id).last_error).toContain("budget");
  expect(receipts()).toHaveLength(1);
  expect(messages.queued("owner")).toHaveLength(0);
});

test("continuous watches retain default events and waits expose an empty list with notify by default", async () => {
  const watch = await req(app, "POST", "/monitors", {
    session_id: "owner",
    source: { kind: "github_pr", url },
    timeout_secs: 60,
  });
  expect((await watch.json()).monitor.source.events).toEqual([
    "checks_failed",
    "review",
    "conflict",
    "closed",
  ]);
  rollup = checks("SUCCESS");
  const wait = await createMonitor(
    MonitorCreateSchema.parse({ session_id: "owner", source, timeout_secs: 60 }),
    "owner",
    github,
  );
  expect(wait).toMatchObject({ delivery: "notify", source: { events: [], wait_for: "checks" } });
  expect(messages.queued("owner")).toHaveLength(0);
  expect(requests).toBe(1);
});

for (const change of [
  "close",
  "merge",
  "cancel",
  "replace",
  "access",
  "FORBIDDEN",
  "NOT_FOUND",
] as const) {
  test(`${change} wins over green checks for a previously pinned revision`, async () => {
    const m = await start("notify");
    rollup = checks("SUCCESS");
    if (change === "close") state = "CLOSED";
    if (change === "merge") state = "MERGED";
    if (change === "cancel") rollup = checks("CANCELLED", 1, "FAILURE");
    if (change === "replace") head = replacement;
    if (change === "access") status = 403;
    if (change === "FORBIDDEN" || change === "NOT_FOUND") denied = change;
    now += 30;
    await tick();
    const end = store.get(m.id);
    expect(end.state).toBe(change === "access" || denied ? "failed" : "fired");
    expect(end.last_event).toContain(original);
    expect(end.last_event).not.toContain("passed");
    expect(messages.queued("owner")).toHaveLength(0);
    if (end.state === "fired") {
      expect(end.last_event).toContain(change === "replace" ? replacement : change);
      expect(receipts()).toHaveLength(0);
      return;
    }
    expect(end.last_error).toContain("access");
    expect(receipts()[0]?.receipt).toStartWith("inbox:");
    const notice = getSqlite().query<{ body: string }, []>("SELECT body FROM notifications").get();
    expect(notice?.body).toContain(`${url} @ ${original}`);
    expect(notice?.body).not.toContain("private-fixture");
  });
}

test("reordered failures and holds share one pending result even beyond the name limit", async () => {
  rollup = batch("FAILURE", "FAILURE", "FAILURE", "ACTION_REQUIRED", "ACTION_REQUIRED");
  const first = await start();
  rollup.contexts.nodes.reverse();
  const repeat = await start();
  expect(receipts()).toHaveLength(1);
  expect(messages.queued("owner")).toHaveLength(1);
  expect(repeat.last_event).toBe(first.last_event);
  expect(repeat.last_event).toContain("failed checks: build-0, build-1");
  expect(repeat.last_event).toContain("action required: build-3");
});

test("stop retracts only the owner's pending result after it fires", async () => {
  rollup = checks("FAILURE", 1, "FAILURE");
  const m = await start();
  head = replacement;
  const other = await start();
  expect(messages.queued("owner")).toHaveLength(2);
  expect((await stop(m.id)).status).toBe(200);
  await tick();
  expect(messages.queued("owner")).toHaveLength(1);
  expect(messages.queued("owner")[0]?.body).toContain(other.id);
  expect(store.get(m.id).state).toBe("stopped");
  expect(receipts().some((r) => r.receipt.startsWith("cancelled:"))).toBe(true);
});

for (const action of ["stop", "expire"] as const) {
  test(`${action} fences a response in flight`, async () => {
    const m = await start("queue", 60);
    now += 30;
    const pending = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    const deps = github();
    const run = checkMonitors({
      store,
      pullDeps: () => ({
        ...deps,
        fetch: (async (input, init) => {
          began.resolve();
          await pending.promise;
          return deps.fetch(input, init);
        }) as typeof fetch,
      }),
    });
    await began.promise;
    if (action === "stop") await stop(m.id);
    else now += 31;
    rollup = checks("SUCCESS");
    pending.resolve();
    await run;
    await tick();
    expect(store.get(m.id).state).toBe(action === "stop" ? "stopped" : "expired");
    expect(messages.queued("owner")).toHaveLength(0);
    expect(receipts()).toHaveLength(0);
  });
}

async function hook(project_id: string | null) {
  const response = await req(app, "POST", "/webhooks", {
    name: "CI",
    provider: "github",
    project_id,
  });
  expect(response.status).toBe(201);
  return response.json<{ token: string; secret: string }>();
}
test("only verified, deduplicated GitHub deliveries for this project, repo and revision accelerate a read", async () => {
  const m = await start();
  const local = await hook("p");
  const other = await hook("q");
  const global = await hook(null);
  async function send(
    id: string,
    opts: {
      hook?: typeof local;
      repo?: string;
      sha?: string;
      number?: number;
      bad?: boolean;
      event?: string;
    } = {},
  ) {
    const { token, secret } = opts.hook ?? local;
    const body = JSON.stringify({
      action: "completed",
      repository: { full_name: opts.repo ?? "Example/REPO" },
      check_run: {
        head_sha: opts.sha ?? original,
        pull_requests: [{ number: opts.number ?? 42 }],
        conclusion: "success",
        name: "untrusted-payload",
      },
      sha: opts.sha ?? original,
    });
    const response = await app.request(`/webhooks/${token}`, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": `sha256=${createHmac("sha256", opts.bad ? "wrong" : secret)
          .update(body)
          .digest("hex")}`,
        "x-github-event": opts.event ?? "check_run",
        "x-github-delivery": id,
      },
    });
    return response.status;
  }
  expect(await send("same", { bad: true })).toBe(401);
  expect(await send("wrong-project", { hook: other })).toBe(202);
  expect(await send("global", { hook: global })).toBe(202);
  expect(await send("repo", { repo: "example/other" })).toBe(202);
  expect(await send("sha", { sha: replacement })).toBe(202);
  expect(await send("number", { number: 43 })).toBe(202);
  expect(await send("review", { event: "pull_request_review" })).toBe(202);
  expect(store.get(m.id).next_check_at).toBe(m.next_check_at);
  expect(await send("same")).toBe(202);
  expect(await send("same")).toBe(409);
  for (let i = 0; i < 35; i++) expect(await send(`burst-${i}`)).toBe(202);
  now += 14;
  await tick();
  expect(requests).toBe(1);
  now++;
  await tick();
  expect(requests).toBe(2);
  expect(receipts()).toHaveLength(0);
  expect(await send("same")).toBe(409);
  expect(store.get(m.id).next_check_at).toBe(now + 60);
  expect(await send("done", { event: "status" })).toBe(202);
  rollup = checks("SUCCESS");
  now += 15;
  await tick();
  expect(requests).toBe(3);
  expect(receipts()).toHaveLength(0);
  expect(await send("after-green", { event: "status" })).toBe(202);
  now += 15;
  await tick();
  expect(receipts()).toHaveLength(0);
  now += 15;
  await tick();
  expect(messages.queued("owner")[0]?.body).toContain("checks passed");
  expect(messages.queued("owner")[0]?.body).not.toContain("untrusted-payload");
  expect(await send("late")).toBe(202);
  now += 90;
  await tick();
  expect(receipts()).toHaveLength(1);
  expect(requests).toBe(5);
});

for (const [event, payload, expected, blocker] of [
  ["pull_request", { action: "synchronize", number: 42 }, replacement],
  ["pull_request", { action: "closed", number: 42 }, "closed", "FAILURE"],
  ["status", { sha: original }, "failed checks", "FAILURE"],
  [
    "check_run",
    { check_run: { head_sha: original, pull_requests: [{ number: 42 }] } },
    "action required",
    "ACTION_REQUIRED",
  ],
  [
    "check_run",
    { check_run: { head_sha: original, pull_requests: [{ number: 42 }] } },
    "failed checks",
  ],
  ["status", { sha: original }, "failed checks"],
  [
    "check_suite",
    { check_suite: { head_sha: original, pull_requests: [{ number: 43 }] } },
    "checks pending",
  ],
] as const) {
  test(`signed ${event} during a ${blocker ?? "green"} read yields only the scoped result: ${expected}`, async () => {
    const local = await hook("p");
    const initial = expected !== "closed";
    const existing = initial ? null : await start();
    if (existing) now += 30;
    const unrelated = expected === "checks pending";
    rollup = unrelated ? checks(null, 1, "PENDING") : checks(blocker ?? "SUCCESS");
    const pending = Promise.withResolvers<void>();
    const began = Promise.withResolvers<void>();
    const deps = github();
    const pullDeps = () => ({
      ...deps,
      fetch: (async (input, init) => {
        const stale = await deps.fetch(input, init);
        began.resolve();
        await pending.promise;
        return stale;
      }) as typeof fetch,
    });
    const run = existing
      ? checkMonitors({ store, pullDeps })
      : createMonitor(
          MonitorCreateSchema.parse({
            session_id: "owner",
            source,
            timeout_secs: 600,
            delivery: "queue",
          }),
          "native-a",
          pullDeps,
        );
    await began.promise;
    const body = JSON.stringify({ ...payload, repository: { full_name: "example/repo" } });
    for (const delivery of ["first", "second"]) {
      const res = await app.request(`/webhooks/${local.token}`, {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": delivery,
          "x-hub-signature-256": `sha256=${createHmac("sha256", local.secret).update(body).digest("hex")}`,
        },
      });
      expect(res.status).toBe(202);
    }
    if (expected === replacement) head = replacement;
    else if (expected === "closed") state = "CLOSED";
    else rollup = blocker ? checks("SUCCESS") : checks("FAILURE", 1, "FAILURE");
    await tick();
    expect(requests).toBe(initial ? 1 : 2);
    pending.resolve();
    await run;
    const immediate = blocker && event !== "pull_request";
    expect(receipts()).toHaveLength(immediate ? 1 : 0);
    now += 16;
    await tick();
    expect(requests).toBe(unrelated || immediate ? 1 : initial ? 2 : 3);
    expect(receipts()).toHaveLength(expected === "failed checks" || immediate ? 1 : 0);
    const bodyText = store.list("owner")[0]?.last_event;
    expect(bodyText).toContain(original);
    expect(bodyText).toContain(expected);
    if (!unrelated) expect(bodyText).not.toContain("passed");
  });
}

test("real scheduler preserves only pinned, unexpired waits and one busy queue receipt across restart until idle acknowledgment", async () => {
  const home = process.env.ORC_HOME;
  if (!home) throw new Error("Missing isolated test home");
  const path = join(home, "wait.db");
  getSqlite().query("VACUUM INTO ?").run(path);
  process.env.ORC_DB_PATH = path;
  const scheduler = () => {
    closeDb();
    resetConfig();
    store = new MonitorStore(getSqlite(), () => now);
    messages = new SessionMessageStore(getSqlite());
    return startMonitorScheduler({ store, pullDeps: github });
  };
  let shutdown = await scheduler();
  try {
    rollup = checks("SUCCESS");
    const m = await start();
    expect(m.state).toBe("active");
    getSqlite()
      .query("INSERT INTO session_meta(session_id,kind,target_id) VALUES ('other','github_pr',?)")
      .run(url);
    const expired = await createMonitor(
      MonitorCreateSchema.parse({
        session_id: "other",
        source,
        delivery: "queue",
        timeout_secs: 10,
      }),
      "other",
      github,
    );
    const partial = store.create(
      {
        session_id: "owner",
        source: { ...source, events: [] },
        interval_secs: 30,
        delivery: "queue",
        timeout_secs: 300,
      },
      "p",
      "user",
    );
    await shutdown();
    expect(store.get(partial.id).state).toBe("interrupted");
    expect(store.get(m.id).state).toBe("active");
    now += 30;
    rollup = checks("SUCCESS");
    shutdown = await scheduler();
    for (let i = 0; i < 100 && store.get(m.id).state === "active"; i++) await Bun.sleep(10);
    expect(store.get(expired.id).state).toBe("expired");
    expect(store.get(m.id)).toMatchObject({ state: "fired", expires_at: m.expires_at, checks: 2 });
    expect(requests).toBe(3);
    const queued = messages.queued("owner");
    expect(queued).toHaveLength(1);
    await shutdown();
    shutdown = await scheduler();
    expect(messages.queued("owner")).toEqual(queued);
    const prompts: string[] = [];
    const deliver = (idle: boolean) =>
      deliverIdleSessionMessages({
        store: messages,
        target: async (sourceId) => ({
          sourceId,
          agent: "claude",
          backend: "claude",
          runtimeId: "native-a",
          host: null,
          cwd: process.cwd(),
          model: null,
          fingerprint: idle ? "idle" : "busy",
        }),
        idle: async () => idle,
        resumed: async () => {},
        backend: () => ({}) as AgentBackend,
        chatTurn: async (target, prompt, options) => {
          expect(target.sourceId).toBe("owner");
          expect(options?.origin).toBe("system");
          prompts.push(prompt);
        },
      });
    await deliver(false);
    expect(prompts).toHaveLength(0);
    expect(messages.queued("owner")).toHaveLength(1);
    await deliver(true);
    await deliver(true);
    await tick();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(original);
    expect(prompts[0]).toContain("checks passed");
    expect(messages.list("other")).toHaveLength(0);
    expect(receipts().filter((r) => r.receipt.startsWith("delivered:"))).toEqual([
      { receipt: `delivered:${queued[0]?.id}` },
    ]);
    expect(requests).toBe(3);
  } finally {
    await shutdown();
  }
});
