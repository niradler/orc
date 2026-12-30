import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import type { ChatThread } from "@orcai/core/chat";
import { getDb, getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { flow_runs, goals, session_meta, tasks } from "@orcai/db/schema";
import type { GithubDeps } from "../git/github.js";
import * as pulls from "../git/pull-review.js";
import { checkMonitors } from "../monitors.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof setupTestApp>;
const previous = process.env.ORC_E2E_CHAT_MOCK;
beforeAll(() => {
  process.env.ORC_E2E_CHAT_MOCK = "1";
  app = setupTestApp();
});
afterAll(() => {
  teardownTestApp();
  if (previous === undefined) delete process.env.ORC_E2E_CHAT_MOCK;
  else process.env.ORC_E2E_CHAT_MOCK = previous;
});

async function send(
  content: string,
  threadId?: string,
  limit?: number,
  budget?: { messagesPerStop: number; maxStops: number },
) {
  const res = await req(app, "POST", "/chat/stream", {
    agent: "codex",
    threadId,
    supervisorOptions: { limit, ...budget, watchChecks: true, instructions: "Verify checkout." },
    messages: [
      { role: "user", content: threadId || content.startsWith("/") ? content : `/goal ${content}` },
    ],
  });
  expect(res.status).toBe(200);
  const data = (await res.text())
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)));
  return data.find((e) => e.type === "thread").thread.id as string;
}
async function read(id: string) {
  return (await req(app, "GET", `/chat/threads/${id}`)).json<ChatThread>();
}
async function final(id: string) {
  const deadline = Date.now() + 10000;
  let chat = await read(id);
  while (chat.supervision?.status === "monitoring" && Date.now() < deadline) {
    await Bun.sleep(25);
    chat = await read(id);
  }
  return chat;
}

test("a completion question carries the assignment across compaction without rewriting the worker message", async () => {
  const request = "Blocked checkout.";
  const id = await send(request);
  await final(id);
  await send("/compact", id);
  const question = "Did all checkout tests run?";
  await send(question, id);
  const chat = await final(id);
  expect(chat.supervision?.request).toBe(request);
  expect(chat.supervision?.history?.at(-1)?.question).toBeUndefined();
  expect(chat.messages.at(-2)?.content).toBe(question);
  expect(chat.supervision?.history?.[0]?.decision).toBe("continue");
  expect(chat.supervision).toMatchObject({ stops: 1, stopMessages: 1, followUps: 1 });
  await send("Only explain invoices.", id);
  expect((await final(id)).supervision).toEqual(chat.supervision);
});

test("only /goal begins or replaces a goal even after acceptance or an unrelated turn", async () => {
  const res = await req(app, "POST", "/chat/stream", {
    agent: "codex",
    supervisor: true,
    messages: [{ role: "user", content: "Ordinary chat" }],
  });
  const data = (await res.text())
    .split("\n")
    .find((line) => line.startsWith("data:") && line.includes('"type":"thread"'));
  if (!data) throw new Error("Missing chat thread");
  const id = JSON.parse(data.slice(5)).thread.id;
  expect((await read(id)).supervision).toBeUndefined();
  await send("/goal Run the checkout tests.", id);
  const done = await final(id);
  expect(done.supervision?.status).toBe("accept");
  await send("Did all checkout tests run?", id);
  const ordinary = await final(id);
  expect(ordinary.supervision).toEqual(done.supervision);
  expect(ordinary.messages.at(-1)?.turn?.supervisor).toBeUndefined();
  await send("/goal Blocked checkout.", id);
  const blocked = await final(id);
  expect(blocked.supervision?.status).toBe("blocked");
  await send("Only explain invoices.", id);
  const other = await final(id);
  expect(other.supervision?.request).toBe("Blocked checkout.");
  expect(other.supervision?.calls).toBe((blocked.supervision?.calls ?? 0) + 1);
  expect(other.supervision?.startedAt).toBe(blocked.supervision?.startedAt);
  expect(other.messages.at(-2)).toMatchObject({ role: "user", content: "Only explain invoices." });
  expect(other.messages.at(-2)?.automation).toBeUndefined();
  expect(other.messages.at(-1)?.content).toBe("Only explain invoices.");
});

test("Supervisor retains its assignment over compaction and enforces the saved limit", async () => {
  const id = await send("Repeatedly defer checkout.", undefined, 1);
  const chat = await final(id);
  expect(chat.supervision).toMatchObject({
    status: "limit",
    request: "Repeatedly defer checkout.",
    calls: 3,
  });
  expect(chat.supervision?.questions).toHaveLength(1);
  expect(chat.messages[0]?.content).toBe("Repeatedly defer checkout.");
  expect(chat.config.supervisorOptions?.instructions).toBe("Verify checkout.");
  expect(
    (await req(app, "PATCH", `/chat/threads/${id}/config`, { supervisorOptions: { limit: 11 } }))
      .status,
  ).toBe(400);
  for (const supervisorOptions of [
    { maxStops: 0 },
    { messagesPerStop: 11 },
    { agent: "codex", model: "haiku" },
    { agent: "claude", model: "terra" },
  ]) {
    expect(
      (await req(app, "PATCH", `/chat/threads/${id}/config`, { supervisorOptions })).status,
    ).toBe(400);
  }
  await send("/compact", id);
  expect((await read(id)).supervision).toEqual(chat.supervision);
});

test("Supervisor reviews an answer that stops short of acting and remembers both exchanges", async () => {
  const id = await send("Run checkout and report failures.");
  const chat = await final(id);
  expect(chat.supervision?.status).toBe("accept");
  expect(chat.supervision?.questions).toHaveLength(2);
  expect(chat.supervision?.history?.slice(1)).toMatchObject([
    {
      question: chat.supervision?.questions[0],
      answer: "The checkout suite still needs to run.",
      decision: "continue",
    },
    {
      question: chat.supervision?.questions[1],
      answer: "Ran the requested checkout tests. All 12 passed.",
      decision: "accept",
    },
  ]);
  await send("/compact", id);
  expect((await read(id)).supervision?.history).toEqual(chat.supervision?.history);
});

test("Supervisor escalates identical offers until the worker executes in the original chat", async () => {
  const chat = await final(await send("Defer checkout three times."));
  const nudges = chat.messages.filter((m) => m.automation === "supervisor");
  expect(nudges).toHaveLength(3);
  expect(nudges.map((m) => m.content)).toEqual(chat.supervision?.questions ?? []);
  expect(new Set(nudges.map((m) => m.content)).size).toBe(3);
  for (const nudge of nudges)
    expect(nudge.content).not.toMatch(/Supervisor|Act now|Break this down/);
  expect(chat.messages.at(-1)?.content).toContain("All 12 passed");
  expect(chat.supervision?.status).toBe("accept");
});

test("ordinary replies never count as failed automatic interventions", async () => {
  const id = await send("Blocked checkout.");
  const first = await final(id);
  expect(first.supervision?.status).toBe("blocked");
  for (let i = 0; i < 4; i++) {
    await send("I can run the requested tests if you like.", id);
    const state = (await final(id)).supervision;
    expect(state?.status).toBe("blocked");
    expect(state?.withoutProgress).toBe(0);
    expect(state?.history?.at(-2)?.question).toBeUndefined();
    expect(state?.goalMessageId).toBe(first.supervision?.goalMessageId);
  }
});

test("Supervisor stops after four ineffective interventions or a concrete blocker", async () => {
  const stuck = await final(await send("Repeatedly defer checkout."));
  expect(stuck.supervision).toMatchObject({ status: "stalled", followUps: 4, withoutProgress: 4 });
  expect(stuck.supervision?.questions.at(-1)).toContain("exit code");
  const blocked = await final(await send("Blocked checkout."));
  expect(blocked.supervision).toMatchObject({ status: "blocked", followUps: 1 });
});

test("Goal caps prompts for the same unresolved gap at eight", async () => {
  const partial = await final(await send("Process twelve batches without closing a gap."));
  expect(partial.supervision).toMatchObject({
    status: "limit",
    followUps: 8,
    stops: 1,
    stopMessages: 8,
  });
});

test("Goal caps distinct interventions at five", async () => {
  const different = await final(await send("Process twelve batches as distinct gaps."));
  expect(different.supervision).toMatchObject({
    status: "limit",
    followUps: 5,
    stops: 5,
    stopMessages: 1,
  });
});

test("Goal resets the message counter only on a new gap and accepts the last reply", async () => {
  const mixed = await final(
    await send("Process twelve batches.", undefined, undefined, {
      messagesPerStop: 3,
      maxStops: 2,
    }),
  );
  expect(mixed.supervision).toMatchObject({
    status: "limit",
    followUps: 6,
    stops: 2,
    stopMessages: 3,
  });
  const finalReply = await final(
    await send("Run checkout and report failures.", undefined, undefined, {
      messagesPerStop: 2,
      maxStops: 1,
    }),
  );
  expect(finalReply.supervision).toMatchObject({
    status: "accept",
    followUps: 2,
    stops: 1,
    stopMessages: 2,
  });
});

test("Supervisor continues while progress advances with bounded memory and checks the last allowed reply", async () => {
  const chat = await final(await send("Process twelve batches."));
  expect(chat.supervision).toMatchObject({
    status: "accept",
    followUps: 12,
    stops: 4,
    stopMessages: 3,
  });
  expect(chat.supervision?.questions).toHaveLength(10);
  expect(chat.supervision?.history).toHaveLength(11);
  const last = await final(await send("Run the checkout tests.", undefined, 1));
  expect(last.supervision).toMatchObject({ status: "accept", followUps: 1 });
});

const url = "https://github.com/demo/checkout/pull/42";
const revision = "a".repeat(40);
for (const mode of [
  "failure",
  "legacy failure",
  "legacy pause",
  "paused",
  "changed head",
  "push during review",
  "question during watch",
  "report replacement",
  "checks restart",
  "unlinked",
]) {
  test(`Supervisor checks only attached work and fences CI follow-ups on ${mode}`, async () => {
    const id = await send("Inspect checkout");
    const db = getDb();
    const taskId = crypto.randomUUID();
    db.insert(tasks)
      .values({ id: taskId, title: "Verify totals", body: "Include mobile", status: "doing" })
      .run();
    db.insert(flow_runs)
      .values({
        id: taskId,
        task_id: taskId,
        flow_name: "checkout",
        flow_source: "task",
        definition: { nodes: {} },
        visits: { check: 2 },
        vars: { check_exit: 1 },
        started_at: new Date(),
      })
      .run();
    db.insert(goals)
      .values({
        id: taskId,
        task_id: taskId,
        flow_run_id: taskId,
        objective: "Validate mobile checkout",
        spec: { budget: { iterations: 5 } },
      })
      .run();
    db.insert(session_meta)
      .values([
        { session_id: id, kind: "task", target_id: taskId },
        { session_id: id, kind: "github_pr", target_id: url },
        { session_id: id, kind: "github_issue", target_id: "demo/checkout#12" },
      ])
      .run();
    let failed = false;
    let reviewed = false;
    const deps: GithubDeps = {
      token: "fixture-token",
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
      fetch: (async (_, init) => {
        const changed =
          failed && (mode === "changed head" || (mode === "push during review" && reviewed));
        const head = changed ? "b".repeat(40) : revision;
        const failing = failed && !(reviewed && mode === "checks restart");
        const monitor = String(init?.body).includes("OrcMonitor");
        // Change the remote after the review snapshot, before the final dispatch.
        if (failed && !monitor) {
          reviewed = true;
          if (mode === "unlinked")
            getSqlite()
              .query("DELETE FROM session_meta WHERE session_id = ? AND kind = 'github_pr'")
              .run(id);
        }
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                title: "Checkout",
                headRefName: "checkout",
                headRefOid: head,
                state: "OPEN",
                isDraft: false,
                mergeable: "MERGEABLE",
                reviewDecision: null,
                reviews: { nodes: [] },
                comments: { nodes: [] },
                reviewThreads: {
                  nodes: monitor
                    ? []
                    : [{ isResolved: false, comments: { nodes: [{ bodyText: "Verify mobile" }] } }],
                },
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: head,
                        statusCheckRollup: {
                          state: failing ? "FAILURE" : "PENDING",
                          contexts: {
                            totalCount: 1,
                            nodes: [
                              { id: "1", name: "Checkout", conclusion: failing ? "FAILURE" : null },
                            ],
                          },
                        },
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
    const stub = spyOn(pulls, "linkedPullDeps").mockReturnValue(deps);
    try {
      await send("/goal Waiting for CI.", id);
      const waiting = await read(id);
      expect(waiting.supervision?.work).toMatchObject({
        tasks: [{ id: taskId, status: "doing", title: "Verify totals" }],
        goals: [
          {
            taskId,
            objective: "Validate mobile checkout",
            status: "active",
            iteration: 2,
            limit: 5,
            lastExit: 1,
          },
        ],
        pulls: [{ url, state: "open", ci: "pending", feedbackCount: 1 }],
        issues: ["demo/checkout#12"],
      });
      expect(waiting.supervision?.watch?.head).toBe(revision);
      const store = new MonitorStore(getSqlite());
      const watchId = waiting.supervision?.watch?.id;
      if (!watchId) throw new Error("Missing check watch");
      expect(store.get(watchId).label).toBe("Goal review");
      if (mode.startsWith("legacy "))
        getSqlite().query("UPDATE monitors SET label = 'Supervisor' WHERE id = ?").run(watchId);
      if (mode === "report replacement") {
        await send("/goal Status only: report the current result.", id);
        expect((await read(id)).supervision?.status).toBe("paused");
        expect(store.list(id).some((m) => m.state === "active")).toBe(false);
        return;
      }
      if (mode === "question during watch") {
        await send("Did all checkout tests run?", id);
        const updated = await final(id);
        expect(updated.supervision?.request).toBe("Waiting for CI.");
        expect(updated.messages.at(-2)?.content).toBe("Did all checkout tests run?");
        expect(updated.supervision?.watch).toBeUndefined();
        expect(store.list(id).some((m) => m.state === "active")).toBe(false);
        return;
      }
      if (mode === "paused" || mode === "legacy pause")
        expect(
          (await req(app, "PATCH", `/chat/threads/${id}/config`, { supervisor: false })).ok,
        ).toBe(true);
      failed = true;
      await checkMonitors({
        store,
        pullDeps: () => deps,
        only: waiting.supervision?.watch?.id ?? "",
      });
      const chat = await final(id);
      expect(chat.messages.filter((m) => m.automation === "supervisor")).toHaveLength(
        mode.endsWith("failure") ? 1 : 0,
      );
      expect(chat.supervision?.watch).toBeUndefined();
      expect(chat.supervision?.status).toBe(mode.endsWith("failure") ? "accept" : "paused");
    } finally {
      stub.mockRestore();
    }
  });
}

test("a session goal replaces prior scope, survives two compactions and clears independently of preferences", async () => {
  const id = await send("Run the checkout tests.");
  await final(id);
  const path = `/chat/threads/${id}/config`;
  expect((await req(app, "PATCH", path, { supervisor: false })).ok).toBe(true);
  for (const invalid of ["/goal", "/goal /compact", `/goal ${"x".repeat(3001)}`]) {
    expect(
      (
        await req(app, "POST", "/chat/stream", {
          threadId: id,
          messages: [{ role: "user", content: invalid }],
        })
      ).status,
    ).toBe(400);
  }
  expect((await read(id)).config.supervisor).toBe(false);
  await send("/goal Did all checkout tests run?", id);
  const chat = await final(id);
  expect(chat.config.supervisor).toBe(true);
  expect(chat.supervision?.request).toBe("Did all checkout tests run?");
  expect(chat.messages.filter((m) => m.role === "user").at(-1)?.content).toBe(
    "Did all checkout tests run?",
  );
  await send("/compact", id);
  await send("/compact", id);
  expect((await read(id)).supervision?.checklist).toEqual(chat.supervision?.checklist);
  expect((await req(app, "PATCH", path, { clearGoal: true })).ok).toBe(true);
  const cleared = await read(id);
  expect(cleared.supervision).toBeUndefined();
  expect(cleared.config.supervisor).toBe(false);
  expect(cleared.config.supervisorOptions?.instructions).toBe("Verify checkout.");
});

test("status only pauses the existing plan without supervisor calls or follow-ups", async () => {
  const id = await send("/goal Blocked checkout.");
  const before = await final(id);
  await send("Status only. Do not run anything else.", id);
  const after = await read(id);
  if (!before.supervision) throw new Error("Expected an active goal");
  expect(after.supervision).toEqual({
    ...before.supervision,
    status: "paused",
    endedAt: expect.any(Number),
  });
  expect(after.messages.length).toBe(before.messages.length + 2);
});

test("a fresh slash goal honors its budget, resumes saved evidence and replaces conditional scope", async () => {
  const response = await req(app, "POST", "/chat/stream", {
    agent: "codex",
    supervisorOptions: { limit: 1 },
    messages: [{ role: "user", content: "/goal Repeatedly defer checkout." }],
  });
  expect(response.ok).toBe(true);
  const event = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((e) => e.type === "thread");
  const id = event.thread.id;
  const before = await final(id);
  expect(before.supervision?.status).toBe("limit");
  expect(before.supervision?.questions).toHaveLength(1);
  expect(before.supervision?.goalMessageId).toBe(before.messages[0]?.id);
  expect((await req(app, "PATCH", `/chat/threads/${id}/config`, { supervisor: false })).ok).toBe(
    true,
  );
  await send("/compact", id);
  await send("/compact", id);
  await send("/goal resume", id);
  const resumed = await final(id);
  expect(resumed.supervision?.questions).toEqual(before.supervision?.questions);
  expect(resumed.supervision?.history?.length).toBe((before.supervision?.history?.length ?? 0) + 1);
  expect(resumed.supervision?.goalMessageId).toBe(before.supervision?.goalMessageId);
  expect(resumed.supervision?.status).toBe("limit");
  const condition = "Verify payment. Do not continue if production access is needed.";
  await send(`/goal ${condition}`, id);
  const next = await final(id);
  expect(next.supervision?.request).toBe(condition);
  expect(next.supervision?.questions).toEqual([]);
  expect(next.supervision?.goalMessageId).not.toBe(before.supervision?.goalMessageId);
});
