import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import type { Monitor } from "@orcai/core/monitors";
import { closeDb, getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { publishJobNotification } from "@orcai/db/notification-producers";
import { SessionMessageStore } from "@orcai/db/session-messages";
import type { GithubDeps } from "../git/github.js";
import { checkMonitors } from "../monitors.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const url = "https://github.com/orc-demo/example/pull/42";
const source = { kind: "github_pr", url };
let app: ReturnType<typeof setupTestApp>;
let now: number;
let store: MonitorStore;
let head: string;
type Check =
  | { id: string; name: string; conclusion: string | null }
  | { id: string; context: string; state: string };
function checks(state: string, ...nodes: Check[]) {
  return { state, contexts: { nodes } };
}
function run(conclusion: string | null, id = "check", name = "test fixture-value") {
  return { id, name, conclusion };
}
function thread(id: string, isResolved: boolean, comment: string) {
  return { id, isResolved, comments: { nodes: [{ id: comment, body: "private fixture-value" }] } };
}
let rollup: ReturnType<typeof checks> | null;
let threads: ReturnType<typeof thread>[];
let decision: string | null;
let mergeable: string;
let review: string;
let state: string;

beforeEach(() => {
  app = setupTestApp();
  const db = getSqlite();
  now = Math.floor(Date.now() / 1000);
  store = new MonitorStore(db, () => now);
  head = "a".repeat(40);
  rollup = checks("SUCCESS", run("SUCCESS"));
  threads = [];
  decision = null;
  mergeable = "MERGEABLE";
  state = "OPEN";
  review = "r1";
  db.exec(`
    INSERT INTO projects(id,name) VALUES ('p1','first'),('p2','second');
    INSERT INTO bridge_chats(id,platform,chat_id) VALUES ('b','test','test');
    INSERT INTO gateway_sessions(id,chat_id,backend,mode,runtime_session_id,status,project_id) VALUES
      ('owner','b','claude','direct','native-a','idle','p1'),
      ('other','b','claude','direct','native-b','idle','p2'),
      ('cursor','b','cursor','direct','native-c','running','p1');
    INSERT INTO jobs(id,name,project_id,command,trigger_type,notify_on) VALUES ('job','job','p1','exit 0','manual','always');
    INSERT INTO job_runs(id,job_id,status) VALUES ('build','job','running');
  `);
  db.query(
    "INSERT INTO session_meta(session_id,kind,target_id) VALUES ('owner','github_pr',?)",
  ).run(url);
});
afterEach(teardownTestApp);

function github(): GithubDeps {
  return {
    token: "fixture-value",
    run: async () => ({ code: 1, stdout: "", stderr: "" }),
    fetch: (async (input, init) => {
      expect(input).toBe("https://api.github.com/graphql");
      expect(init?.redirect).toBe("error");
      const { query } = JSON.parse(String(init?.body));
      const withState = /reviewThreads\(last:100\)\s*\{\s*nodes\s*\{\s*id\s+isResolved/.test(query);
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              headRefOid: head,
              state,
              mergeable,
              reviewDecision: decision,
              reviews: { nodes: [{ id: review, state: "COMMENTED" }] },
              comments: { nodes: [] },
              reviewThreads: {
                nodes: withState ? threads : threads.map(({ comments }) => ({ comments })),
              },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: head,
                      statusCheckRollup: rollup,
                    },
                  },
                ],
              },
            },
          },
        },
      });
    }) as typeof fetch,
  };
}

async function create(overrides: Record<string, unknown> = {}) {
  const res = await req(app, "POST", "/monitors", {
    session_id: "owner",
    timeout_secs: 86400,
    source,
    ...overrides,
  });
  if (res.status !== 201) throw new Error(`create: ${res.status} ${await res.text()}`);
  const { monitor } = await res.json<{ monitor: Monitor }>();
  now = Math.max(now, monitor.created_at);
  return monitor;
}

const job = { kind: "job_run", run_id: "build" };
const events = () =>
  getSqlite()
    .query<{ summary: string; receipt: string | null }, []>(
      "SELECT summary,receipt FROM monitor_events ORDER BY rowid",
    )
    .all();
const inbox = () =>
  getSqlite()
    .query<{ body: string; path: string }, []>("SELECT body,path FROM notifications")
    .all();
const tick = () => checkMonitors({ store, pullDeps: github });
const renew = () => {
  now += 60;
  return tick();
};

test("authentication, session scope, PR link and job project boundaries", async () => {
  expect((await app.request("/api/monitors?session_id=owner")).status).toBe(401);
  const owner = { session_id: "owner", timeout_secs: 86400, source };
  for (const patch of [
    { interval_secs: 29 },
    { timeout_secs: 2592001 },
    { max_checks: 0 },
    { source: { kind: "command", command: "" } },
    { source: { ...source, url: "https://github.com@127.0.0.1/org/repo/pull/42" } },
    { source: { ...source, url: "https://github.com.example.org/org/repo/pull/42" } },
    { source: { ...source, events: ["review", "review"] } },
  ]) {
    expect((await req(app, "POST", "/monitors", { ...owner, ...patch })).status).toBe(400);
  }
  expect((await req(app, "POST", "/monitors", owner, { "X-ORC-Session": "native-b" })).status).toBe(
    403,
  );
  expect((await req(app, "POST", "/monitors", { ...owner, session_id: "other" })).status).toBe(404);
  expect(
    (await req(app, "POST", "/monitors", { session_id: "other", timeout_secs: 60, source: job }))
      .status,
  ).toBe(404);
  const monitor = await create({
    session_id: "native-a",
    source: { ...source, url: `${url}?ignored=never-save` },
  });
  expect(monitor).toMatchObject({
    session_id: "owner",
    project_id: "p1",
    source: { url },
    delivery: "notify",
  });
  expect((await req(app, "POST", "/monitors", owner)).status).toBe(201);
  const lookup = await req(app, "GET", "/monitors?session_id=native-a", undefined, {
    "X-ORC-Session": "owner",
  });
  expect((await lookup.json()).monitors).toHaveLength(2);
  const path = `/monitors/${monitor.id}`;
  for (const action of ["stop"]) {
    expect(
      (await req(app, "POST", `${path}/${action}`, {}, { "X-ORC-Session": "other" })).status,
    ).toBe(403);
  }
  expect((await req(app, "GET", path, undefined, { "X-ORC-Session": "other" })).status).toBe(403);
});

test("command inspection omits unavailable job metadata and retains the log summary", async () => {
  const monitor = store.create(
    {
      session_id: "owner",
      source: { kind: "command", job_id: "absentjob123" },
      delivery: "notify",
      interval_secs: 1,
      timeout_secs: 30,
    },
    "p1",
    "user",
  );
  const response = await req(app, "GET", `/monitors/${monitor.id}`);
  expect(response.status).toBe(200);
  expect((await response.json()).command).toEqual({
    log_tail: "",
    log_truncated: false,
    log_size_bytes: 0,
  });
});

test("stop cancels only this watch's queued wakes, fences late checks and keeps its source", async () => {
  const m = await create({ delivery: "queue" });
  const path = `/monitors/${m.id}/stop`;
  expect((await app.request(`/api${path}`, { method: "POST" })).status).toBe(401);
  expect((await req(app, "POST", path, undefined, { "X-ORC-Session": "other" })).status).toBe(403);
  await tick();
  rollup = checks("FAILURE", run("FAILURE"));
  await renew();
  const messages = new SessionMessageStore(getSqlite());
  expect(messages.queued("owner")).toHaveLength(1);
  now += 60;
  const claim = store.claim(1)[0];
  if (!claim) throw new Error("missing claim");
  expect((await req(app, "POST", path)).status).toBe(200);
  expect(messages.queued("owner")).toHaveLength(0);
  expect(store.get(m.id).state).toBe("stopped");
  store.settle(m.id, claim.lease, { error: "late" });
  expect(events()).toHaveLength(1);
  expect(store.list("owner")).toHaveLength(1);
  expect((await create()).id).not.toBe(m.id);
});

test("stopping a job monitor preserves the running job and owner", async () => {
  const m = await create({ source: job });
  expect(m.label).toBe("job");
  const listing = await req(app, "GET", "/monitors?session_id=owner");
  expect((await listing.json()).owner).toEqual({
    session_id: "owner",
    project_id: "p1",
    can_queue: true,
  });

  expect((await req(app, "POST", `/monitors/${m.id}/stop`)).status).toBe(200);
  expect(getSqlite().query("SELECT status FROM job_runs WHERE id='build'").get()).toEqual({
    status: "running",
  });
});

const summary = (detail: string) => `${url} @ ${head} — ${detail}`;
const hold = run("ACTION_REQUIRED", "check", "deploy\nfixture-value\u200b");
const visibleAlerts = () =>
  getSqlite()
    .query("SELECT session_id,body,requires_action FROM notifications WHERE dismissed_at IS NULL")
    .all();

function seedLegacy(id: string) {
  // Pre-upgrade ordered digest for r1, no PR comments and thread comments c1, c2.
  const baseline = {
    head,
    conflict: false,
    failed: true,
    failureIds: ["check"],
    decision: null,
    review: "fb6e40e0ac9efd240a64df380f719d36b96ef2a2fa77ce28afa2ad058b220dae",
    pending: ["checks"],
  };
  getSqlite().query("UPDATE monitors SET baseline=? WHERE id=?").run(JSON.stringify(baseline), id);
}

test("a hold and a failure on the same check each alert the owner once across restart", async () => {
  const m = await create();
  await tick();
  rollup = checks("FAILURE", hold);
  await renew();
  const action = "action required: deploy [REDACTED]";
  expect(store.get(m.id).last_event).toBe(summary(action));
  expect(visibleAlerts()).toEqual([{ session_id: "owner", body: action, requires_action: 1 }]);
  await renew();
  store = new MonitorStore(getSqlite(), () => now);
  await renew();
  rollup = checks("FAILURE", run("FAILURE"));
  await renew();
  const failure = "failed checks: test [REDACTED]";
  expect(visibleAlerts()).toEqual([{ session_id: "owner", body: failure, requires_action: 1 }]);
  rollup = checks("SUCCESS", run("SUCCESS"));
  await renew();
  expect(visibleAlerts()).toEqual([{ session_id: "owner", body: failure, requires_action: 0 }]);
  expect(events().map((e) => e.summary)).toEqual([summary(action), summary(failure)]);
});

test("initial holds stay quiet, a new head wakes only the owner and mixed blockers coalesce", async () => {
  const m = await create({ delivery: "queue" });
  rollup = checks("ERROR", hold);
  await tick();
  expect(store.get(m.id).last_event).toBe(`At start @ ${head}: action required: deploy [REDACTED]`);
  await renew();
  expect(events()).toHaveLength(0);
  head = "b".repeat(40);
  await renew();
  const timed = run("TIMED_OUT", "a", "unit");
  const legacy = { id: "b", state: "ERROR", context: "legacy" };
  rollup = checks("FAILURE", hold, timed, legacy);
  decision = "CHANGES_REQUESTED";
  await renew();
  rollup = checks("FAILURE", legacy, hold, timed);
  await renew();
  const messages = new SessionMessageStore(getSqlite());
  expect(messages.queued("other")).toHaveLength(0);
  expect(messages.queued("owner").map((m) => m.body.split("\n").at(-1))).toEqual([
    summary("action required: deploy [REDACTED]"),
    summary(
      "failed checks: unit, legacy; action required: deploy [REDACTED]; review updated (CHANGES_REQUESTED)",
    ),
  ]);
  expect(events()).toHaveLength(2);
});

test("pending and missing rollups stay quiet, aggregate failures still alert and recovery respects reviews", async () => {
  await create();
  await tick();
  rollup = checks("PENDING", run(null));
  await renew();
  rollup = null;
  await renew();
  rollup = checks("FAILURE");
  await renew();
  expect(events().map((e) => e.summary)).toEqual([summary("CI failed")]);
  rollup = checks("FAILURE", hold);
  decision = "CHANGES_REQUESTED";
  await renew();
  rollup = null;
  await renew();
  expect(visibleAlerts()).toMatchObject([{ requires_action: 1 }]);
  decision = "APPROVED";
  await renew();
  expect(visibleAlerts()).toMatchObject([{ requires_action: 0 }]);
});

test("swapping the same failing and held IDs is one bounded update", async () => {
  await create();
  const extra = run("STARTUP_FAILURE", "x", "setup");
  const other = run("FAILURE", "y", "extra");
  rollup = checks("FAILURE", hold, run("FAILURE", "b", "unit"), extra, other);
  await tick();
  rollup = checks("FAILURE", run("FAILURE"), run("ACTION_REQUIRED", "b", "unit"), extra, other);
  await renew();
  await renew();
  expect(events().map((e) => e.summary)).toEqual([
    summary("failed checks: test [REDACTED], setup; action required: unit"),
  ]);
});

test("legacy check IDs seed their unknown class once without hiding new IDs or heads", async () => {
  const m = await create({ source: { ...source, events: ["checks_failed"] } });
  seedLegacy(m.id);
  rollup = checks("FAILURE", hold);
  await tick();
  expect(events()).toHaveLength(0);
  rollup = checks("FAILURE", run("FAILURE"));
  await renew();
  expect(events().map((e) => e.summary)).toEqual([summary("failed checks: test [REDACTED]")]);
  seedLegacy(m.id);
  rollup = checks("FAILURE", hold, run("FAILURE", "new", "build"));
  await renew();
  expect(events()[1]?.summary).toBe(
    summary("failed checks: build; action required: deploy [REDACTED]"),
  );
  seedLegacy(m.id);
  head = "b".repeat(40);
  rollup = checks("FAILURE", hold);
  await renew();
  expect(events()[2]?.summary).toBe(summary("action required: deploy [REDACTED]"));
});

test("review threads resolve and reopen once across restart without clearing check attention", async () => {
  const m = await create();
  threads = [thread("t1", false, "c1")];
  await tick();
  rollup = checks("FAILURE", run("FAILURE"));
  await renew();
  threads = [thread("t1", true, "c1")];
  await renew();
  expect(store.get(m.id).last_event).toBe(summary("review thread resolved"));
  await renew();
  store = new MonitorStore(getSqlite(), () => now);
  await renew();
  threads = [thread("t1", false, "c1")];
  await renew();
  expect(events().map((e) => e.summary)).toEqual([
    summary("failed checks: test [REDACTED]"),
    summary("review thread resolved"),
    summary("review thread reopened"),
  ]);
  expect(visibleAlerts()).toEqual([
    { session_id: "owner", body: "review thread reopened", requires_action: 1 },
  ]);
});

test("sample order and disappearance are quiet, a comment and resolution wake the owner once", async () => {
  await create({ delivery: "queue" });
  const one = thread("t1", false, "c1");
  const two = thread("t2", true, "c2");
  threads = [one, two];
  await tick();
  threads = [two, one];
  await renew();
  threads = [one];
  await renew();
  expect(events()).toHaveLength(0);
  threads = [thread("t1", true, "c3")];
  await renew();
  await renew();
  const messages = new SessionMessageStore(getSqlite());
  expect(messages.queued("other")).toHaveLength(0);
  expect(messages.queued("owner")).toHaveLength(1);
  expect(messages.queued("owner")[0]?.body).toEndWith(
    summary("new review or comment; review thread resolved"),
  );
  expect(events()).toHaveLength(1);
});

test("a returning thread is visible without claiming a new comment or a resolution", async () => {
  await create();
  const other = thread("t2", false, "c2");
  threads = [thread("t1", false, "c1"), other];
  await tick();
  threads = [other];
  await renew();
  threads = [thread("t1", true, "c1"), other];
  await renew();
  await renew();
  expect(events().map((e) => e.summary)).toEqual([summary("review thread now visible")]);
  expect(visibleAlerts()).toEqual([
    { session_id: "owner", body: "review thread now visible", requires_action: 0 },
  ]);
});

test("legacy review hashes seed silently unless a comment changed during upgrade", async () => {
  const m = await create({ source: { ...source, events: ["review"] } });
  seedLegacy(m.id);
  threads = [thread("t1", true, "c1"), thread("t2", false, "c2")];
  await tick();
  expect(events()).toHaveLength(0);
  seedLegacy(m.id);
  threads = [thread("t1", true, "c3"), thread("t2", false, "c2")];
  await renew();
  await renew();
  decision = "APPROVED";
  await renew();
  expect(events().map((e) => e.summary)).toEqual([
    summary("new review or comment"),
    summary("review updated (APPROVED)"),
  ]);
});

test("disabled check and review events never wake or set an initial check status", async () => {
  const m = await create({ source: { ...source, events: ["closed"] } });
  rollup = checks("FAILURE", hold);
  threads = [thread("t1", false, "c1")];
  await tick();
  rollup = checks("FAILURE", run("FAILURE"));
  threads = [thread("t1", true, "c2")];
  decision = "CHANGES_REQUESTED";
  await renew();
  expect(store.get(m.id).last_event).toBeNull();
  expect(events()).toHaveLength(0);
  expect(inbox()).toHaveLength(0);
});

test("PR comments stay passive and the watch stays actionable until every blocker clears", async () => {
  const m = await create({ delivery: "notify" });
  await tick();
  const visible = () =>
    getSqlite()
      .query(
        "SELECT session_id,level,requires_action FROM notifications WHERE source_id=? AND dismissed_at IS NULL",
      )
      .all(m.id);
  review = "r2";
  await renew();
  expect(visible()).toEqual([{ session_id: "owner", level: "done", requires_action: 0 }]);
  rollup = checks("FAILURE", run("FAILURE"));
  mergeable = "CONFLICTING";
  await renew();
  expect(visible()).toEqual([{ session_id: "owner", level: "needs-you", requires_action: 1 }]);
  review = "r3";
  rollup = checks("SUCCESS", run("SUCCESS"));
  await renew();
  expect(visible()).toEqual([{ session_id: "owner", level: "done", requires_action: 1 }]);
  mergeable = "MERGEABLE";
  await renew();
  expect(visible()).toEqual([{ session_id: "owner", level: "done", requires_action: 0 }]);
  decision = "CHANGES_REQUESTED";
  await renew();
  expect(visible()).toEqual([{ session_id: "owner", level: "needs-you", requires_action: 1 }]);
  state = "MERGED";
  await renew();
  expect(visible()).toEqual([{ session_id: "owner", level: "done", requires_action: 0 }]);
});
test("initial failure is visible without waking the owner, distinct PR transitions coalesce, merge stops polling", async () => {
  const m = await create({ delivery: "queue" });
  rollup = checks("FAILURE", run("FAILURE"));
  await tick();
  expect(store.get(m.id).last_event).toContain("failed checks: test [REDACTED]");
  expect(events()).toHaveLength(0);
  await renew();
  expect(events()).toHaveLength(0);
  head = "b".repeat(40);
  decision = "CHANGES_REQUESTED";
  mergeable = "CONFLICTING";
  await renew();
  expect(events()).toHaveLength(1);
  expect(events()[0]?.summary).toContain("CHANGES_REQUESTED");
  expect(events()[0]?.summary).toContain("merge conflict");
  expect(events()[0]?.summary).toContain(head);
  expect(events()[0]?.summary).not.toContain("fixture-value");
  expect(events()[0]?.receipt).toStartWith("session:");
  const messages = new SessionMessageStore(getSqlite());
  expect(messages.list("owner").filter((msg) => msg.state === "queued")).toHaveLength(1);
  expect(inbox()).toHaveLength(0);
  store = new MonitorStore(getSqlite(), () => now);
  await renew();
  expect(events()).toHaveLength(1);
  review = "r2";
  await renew();
  expect(events()).toHaveLength(2);
  state = "MERGED";
  await renew();
  await renew();
  expect(store.get(m.id).state).toBe("fired");
  expect(events()).toHaveLength(3);
  expect(events()[2]?.summary).toContain("merged");
});

test("stop invalidates older in-flight claims, missed checks coalesce and expired leases recover", async () => {
  const m = await create();
  const [first] = store.claim(1);
  expect(store.claim(1)).toHaveLength(0);
  now += 300;
  const [next] = store.claim(1);
  if (!first || !next) throw new Error("Expected monitor claims");
  const result = {
    baseline: "old",
    terminal: true,
    event: { attention: false, summary: "old result" },
  };
  store.settle(m.id, first.lease, result);
  expect(store.get(m.id).checks).toBe(0);
  const path = `/monitors/${m.id}`;
  await req(app, "POST", `${path}/stop`);
  store.settle(m.id, next.lease, result);
  expect(events()).toHaveLength(0);
  expect(store.get(m.id).state).toBe("stopped");
  expect((await req(app, "POST", `${path}/resume`)).status).toBe(404);
});

test("job completion by run id shares one inbox notification with the normal job producer", async () => {
  const m = await create({ source: job });
  await tick();
  expect(store.get(m.id).state).toBe("active");
  getSqlite().run(
    "UPDATE job_runs SET status='success', ended_at=unixepoch(),exit_code=0 WHERE id='build'",
  );
  publishJobNotification(getSqlite(), "build");
  await renew();
  await renew();
  expect(store.get(m.id).state).toBe("fired");
  expect(inbox()).toHaveLength(1);
  expect(events()[0]?.receipt).toStartWith("inbox:");
  expect(new SessionMessageStore(getSqlite()).list("owner")).toHaveLength(0);
});

test("a wake stranded across expiry never interrupts the owner after restart", async () => {
  const m = await create({ delivery: "queue", timeout_secs: 30 });
  const [pending] = store.claim(1);
  if (!pending) throw new Error("Missing lease");
  store.settle(m.id, pending.lease, {
    terminal: false,
    baseline: "old",
    event: { attention: true, summary: "Stale wake" },
  });
  now = m.expires_at;
  store = new MonitorStore(getSqlite(), () => now);
  await tick();
  await tick();
  expect(events()[0]?.receipt).toBe("cancelled");
  expect(new SessionMessageStore(getSqlite()).list("owner")).toHaveLength(0);
  expect(inbox().map((item) => item.body)).toEqual(["Monitor expired"]);
});

test("failed wake delivery is separate from the normal job completion notice", async () => {
  await create({ delivery: "queue", source: job });
  const db = getSqlite();
  db.run("UPDATE job_runs SET status='success', ended_at=unixepoch(),exit_code=0 WHERE id='build'");
  publishJobNotification(db, "build");
  await tick();
  const messages = new SessionMessageStore(db);
  const [message] = messages.list("owner");
  if (!message) throw new Error("Missing wake");
  messages.failed([message.id], "cannot resume");
  await tick();
  publishJobNotification(db, "build");
  await tick();
  expect(inbox()).toHaveLength(2);
  expect(
    db.query("SELECT count(*) AS n FROM notifications WHERE source_key='job:build'").get(),
  ).toEqual({ n: 1 });
  expect(
    db
      .query(
        "SELECT level FROM notifications WHERE title='Monitor could not deliver to its session'",
      )
      .get(),
  ).toEqual({ level: "needs-you" });
});

test("a failed wake enqueue falls back after three attempts and fails on exhausted inbox retries", async () => {
  const m = await create({ delivery: "queue", interval_secs: 600 });
  await tick();
  const db = getSqlite();
  db.exec(`CREATE TEMP TRIGGER reject_session BEFORE INSERT ON session_messages
    BEGIN SELECT RAISE(ABORT,'session unavailable'); END;
    CREATE TEMP TRIGGER reject_inbox BEFORE INSERT ON notifications
    BEGIN SELECT RAISE(ABORT,'inbox unavailable'); END`);
  now += 600;
  rollup = checks("FAILURE", run("FAILURE"));
  await tick();
  for (const delay of [5, 10]) {
    now += delay;
    await tick();
  }
  expect(db.query("SELECT wake,wake_failed,attempts FROM monitor_events").get()).toEqual({
    wake: 0,
    wake_failed: 1,
    attempts: 0,
  });
  for (const delay of [20, 5, 10]) {
    now += delay;
    await tick();
  }
  expect(store.get(m.id)).toMatchObject({
    state: "failed",
    next_check_at: null,
    last_error: "Monitor delivery failed after retries",
  });
  expect(events()[0]?.receipt).toBe("failed");
});

test("a broken owner cannot starve another, and retries back off then stop", async () => {
  const first = await create({ delivery: "queue" });
  await create({ session_id: "cursor", source: job });
  for (const { monitor, lease } of store.claim(2)) {
    store.settle(monitor.id, lease, {
      terminal: true,
      baseline: "terminal",
      event: { attention: false, summary: monitor.id },
    });
  }
  const db = getSqlite();
  db.exec(`CREATE TEMP TRIGGER reject_first BEFORE INSERT ON session_messages
    BEGIN SELECT RAISE(ABORT,'owner unavailable'); END;
    CREATE TEMP TRIGGER reject_fallback BEFORE INSERT ON notifications WHEN NEW.body LIKE '%${first.id}%'
    BEGIN SELECT RAISE(ABORT,'inbox unavailable'); END`);
  await tick();
  expect(inbox()).toHaveLength(1);
  expect(events()[0]?.receipt).toBeNull();
  const attempts = () =>
    db.query("SELECT attempts FROM monitor_events WHERE monitor_id=?").get(first.id);
  await tick();
  expect(attempts()).toEqual({ attempts: 1 });
  for (let i = 0; i < 7; i++) await renew();
  expect(events()[0]?.receipt).toBe("failed");
  expect(store.get(first.id).last_error).toContain("delivery failed");
  expect(attempts()).toEqual({ attempts: 3 });
});

test("failed receipt atomically rolls back enqueue, restart delivers both original and changed event once", async () => {
  const home = process.env.ORC_HOME;
  if (!home) throw new Error("Missing isolated test home");
  const path = join(home, "monitor.db");
  getSqlite().query("VACUUM INTO ?").run(path);
  closeDb();
  process.env.ORC_DB_PATH = path;
  resetConfig();
  const db = getSqlite();
  store = new MonitorStore(db, () => now);
  await create({ delivery: "queue" });
  await tick();
  db.exec(`CREATE TEMP TRIGGER interrupt_receipt BEFORE UPDATE OF receipt ON monitor_events
  WHEN NEW.receipt LIKE 'session:%'
  BEGIN SELECT RAISE(ABORT, 'interrupt acknowledgment'); END`);
  rollup = checks("FAILURE", run("FAILURE"));
  await renew();
  expect(new SessionMessageStore(db).list("owner")).toHaveLength(0);
  expect(events()[0]?.receipt).toBeNull();
  expect(db.query("SELECT attempts FROM monitor_events").get()).toEqual({ attempts: 1 });
  closeDb();
  store = new MonitorStore(getSqlite(), () => now);
  decision = "CHANGES_REQUESTED";
  await renew();
  await renew();
  expect(new SessionMessageStore(getSqlite()).list("owner")).toHaveLength(2);
  expect(events().filter((e) => e.receipt?.startsWith("session:"))).toHaveLength(2);
});

test("owner disappearing between observation and handoff falls back to inbox once", async () => {
  const m = await create({ delivery: "queue" });
  const [pending] = store.claim(1);
  if (!pending) throw new Error("Missing lease");
  store.settle(m.id, pending.lease, {
    terminal: true,
    baseline: "terminal",
    event: { attention: true, summary: "Review update" },
  });
  getSqlite().run("UPDATE gateway_sessions SET id='former-owner' WHERE id='owner'");
  await tick();
  await tick();
  expect(inbox()).toEqual([{ body: "Review update", path: "/notifications" }]);
  expect(events()[0]?.receipt).toStartWith("inbox:");
});

test("unsupported wake target and later failed delivery fall back to the inbox once", async () => {
  await create({ source: job, session_id: "cursor", delivery: "queue" });
  getSqlite().run("UPDATE job_runs SET status='failed',exit_code=1 WHERE id='build'");
  await tick();
  expect(inbox()).toHaveLength(1);
  await create({ delivery: "queue" });
  await tick();
  rollup = checks("FAILURE", run("FAILURE"));
  await renew();
  const messages = new SessionMessageStore(getSqlite());
  const [message] = messages.list("owner");
  if (!message) throw new Error("Expected message");
  messages.failed([message.id], "cannot resume");
  await tick();
  await tick();
  expect(inbox()).toHaveLength(2);
  expect(inbox().some((item) => item.body.startsWith("Could not confirm session delivery."))).toBe(
    true,
  );
  rollup = checks("SUCCESS", run("SUCCESS"));
  await renew();
  expect(
    getSqlite()
      .query(
        "SELECT requires_action FROM notifications WHERE body LIKE 'Could not confirm session delivery.%'",
      )
      .get(),
  ).toEqual({ requires_action: 1 });
});

test("repeated source errors back off and fail without recording credentials", async () => {
  const m = await create();
  const bad = () =>
    checkMonitors({
      store,
      pullDeps: () => {
        throw new Error("private error");
      },
    });
  await bad();
  expect(store.get(m.id).next_check_at).toBe(now + 120);
  now += 120;
  await bad();
  now += 240;
  await bad();
  expect(store.get(m.id)).toMatchObject({ state: "failed", checks: 3 });
  expect(JSON.stringify(inbox())).not.toContain("private error");
  expect(inbox()).toHaveLength(1);
});

test("bound MCP calls reach the same owner, reject an unrelated session and honor stop", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const path = new URL(String(input));
    if (!path.pathname.startsWith("/api/monitors")) throw new Error("Unexpected request");
    return app.request(path.pathname + path.search, init);
  }) as typeof fetch;
  try {
    const call = (name: string, args: object, sender = "native-a") =>
      req(app, "POST", "/mcp/tool", { name, args }, { "X-ORC-Session": sender });
    expect(
      (
        await req(app, "POST", "/mcp/tool", {
          name: "monitor_create",
          args: { type: "github_pr", url, timeout_secs: 3600 },
        })
      ).status,
    ).toBe(403);
    const created = await call("monitor_create", { type: "github_pr", url, timeout_secs: 3600 });
    expect(created.status).toBe(200);
    const { monitor } = JSON.parse((await created.json()).result);
    expect(monitor.session_id).toBe("owner");
    expect((await call("monitor_status", { id: monitor.id }, "native-b")).status).toBe(403);
    const listing = await call("monitor_status", {});
    expect(JSON.parse((await listing.json()).result).monitors).toHaveLength(1);
    for (const [name, state] of [["monitor_stop", "stopped"]] as const) {
      const response = await call(name, { id: monitor.id });
      expect(JSON.parse((await response.json()).result).monitor.state).toBe(state);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("PR detach stops the matching active watch and discards an outstanding check", async () => {
  const m = await create();
  const [pending] = store.claim(1);
  if (!pending) throw new Error("Missing lease");
  const resp = await req(app, "PATCH", "/sessions/live/owner", {
    association: { action: "detach", target: { kind: "github_pr", url } },
  });
  expect(resp.status).toBe(200);
  store.settle(m.id, pending.lease, {
    terminal: true,
    baseline: "stale",
    event: { attention: true, summary: "stale" },
  });
  expect(store.get(m.id).state).toBe("stopped");
  expect(events()).toHaveLength(0);
});

test("timeout persists and a session cannot accumulate unbounded monitors", async () => {
  const m = await create({ timeout_secs: 30 });
  expect(m.expires_at - m.created_at).toBe(30);
  await tick();
  now += 30;
  await tick();
  expect(store.get(m.id).state).toBe("expired");
  for (let i = 0; i < 10; i++) {
    const run_id = `run-${i}`;
    getSqlite()
      .query("INSERT INTO job_runs(id,job_id,status) VALUES(?,'job','running')")
      .run(run_id);
    await create({ source: { kind: "job_run", run_id } });
  }
  expect(
    (await req(app, "POST", "/monitors", { session_id: "owner", timeout_secs: 86400, source }))
      .status,
  ).toBe(429);
});

test("first poll observes a merge and independent subscriptions each fire", async () => {
  await create();
  await create();
  state = "MERGED";
  await tick();
  expect(events()).toHaveLength(2);
  expect(events()[0]?.summary).toContain("merged");
});

test("a stalled GitHub request does not delay other deliveries or later checks", async () => {
  const pull = await create();
  const build = await create({ source: job });
  getSqlite().run("UPDATE job_runs SET status='success',exit_code=0 WHERE id='build'");
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps = github();
  const running = checkMonitors({
    store,
    pullDeps: () => ({
      ...deps,
      fetch: (async (input, init) => {
        await blocked;
        return deps.fetch(input, init);
      }) as typeof fetch,
    }),
  });
  try {
    await Bun.sleep(0);
    expect(store.get(pull.id).checks).toBe(0);
    expect(store.get(build.id).state).toBe("fired");
    expect(inbox()).toHaveLength(1);
    const second = await create({ source: job });
    await tick();
    expect(store.get(second.id).state).toBe("fired");
  } finally {
    release();
    await running;
  }
  expect(store.get(pull.id).checks).toBe(1);
});

test("projectless sessions have independent capacity and stale history retires safely", async () => {
  const source = { kind: "job_run" as const, run_id: "test" };
  const input = { source, timeout_secs: 30, interval_secs: 30, delivery: "notify" as const };
  for (let i = 0; i < 51; i++)
    store.create({ ...input, session_id: `unbound-${Math.floor(i / 10)}` }, null, "user");
  expect(store.active()).toHaveLength(51);
  const old = store.active()[0];
  if (!old) throw new Error("missing monitor");
  store.stop(old.id, "user");
  now += 8 * 86400;
  store.prune(() => true);
  expect(store.list(old.session_id)).toHaveLength(9);
  expect(store.active()).toHaveLength(50);
});

test("cleanup passes unavailable files, retries and preserves events awaiting delivery", () => {
  const db = getSqlite();
  const add =
    db.query(`INSERT INTO monitors(id,session_id,source_id,source,delivery,interval_secs,ttl_secs,max_checks,state,created_at,expires_at)
 VALUES (?,'owner',?,?,'notify',1,30,0,?,?,?)`);
  const event = db.query(
    "INSERT INTO monitor_events(id,monitor_id,summary,attention,wake,created_at,receipt) VALUES(?,?,'done',0,0,?,?)",
  );
  for (let i = 0; i < 255; i++) {
    const id = String(i);
    add.run(
      id,
      `command:${id}`,
      JSON.stringify({ kind: "command", job_id: id.padStart(12, "0") }),
      i === 254 ? "stop_failed" : "fired",
      now,
      now + 30,
    );
    event.run(id, id, now, i === 253 ? null : i === 252 ? "session:waiting" : "inbox:ok");
  }
  const counts = () =>
    db
      .query("SELECT (SELECT count(*) FROM monitors) monitors,count(*) events FROM monitor_events")
      .get();
  now += 6 * 86400;
  store.prune(() => true);
  expect(counts()).toEqual({ monitors: 255, events: 255 });
  now += 2 * 86400;
  expect(
    store.prune((id) => {
      if (Number(id) < 50) throw new Error("file locked");
      return Number(id) >= 100;
    }),
  ).toEqual({ removed: 152, deferred: 100 });
  expect(counts()).toEqual({ monitors: 103, events: 103 });
  now += 3600;
  expect(store.prune(() => true)).toEqual({ removed: 100, deferred: 0 });
  expect(counts()).toEqual({ monitors: 3, events: 3 });
  expect(store.get("254").state).toBe("stop_failed");
});

test("event history retains the newest delivered events per monitor and preserves pending work", async () => {
  const m = await create();
  const other = await create();
  const insert = getSqlite().query(
    "INSERT INTO monitor_events(id,monitor_id,summary,attention,wake,created_at,receipt,retry_at) VALUES(?,?,?,0,0,?,?,?)",
  );
  insert.run("pending", m.id, "pending", now, null, now + 100);
  for (let i = 0; i < 110; i++) insert.run(String(i), m.id, String(i), now, null, 0);
  insert.run("other", other.id, "other", now, "inbox:other", 0);
  store.dispatch(() => "inbox:ok", 200);
  expect(events()).toHaveLength(102);
  expect(events()[1]?.summary).toBe("10");
  store.prune(() => true, 1, 2);
  expect(events().map((e) => e.summary)).toEqual(["pending", "108", "109", "other"]);
  now += 86401;
  expect(store.active()).toHaveLength(2);
});

test("a full batch of blocked logs cannot starve the next monitor", () => {
  const db = getSqlite();
  db.run(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1001)
 INSERT INTO monitors(id,session_id,source_id,source,delivery,interval_secs,ttl_secs,max_checks,state,created_at,expires_at)
 SELECT i,'owner','command:'||i,json_object('kind','command','job_id',printf('%012d',i)),'notify',1,30,0,'stopped',0,1 FROM seq`);
  expect(store.prune(() => false)).toEqual({ removed: 0, deferred: 1000 });
  now += 3600;
  expect(store.prune((id) => Number(id) === 1001)).toEqual({ removed: 1, deferred: 999 });
});
