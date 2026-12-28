import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "@orcai/core/ids";
import { getDb, getSqlite } from "@orcai/db/client";
import { kbDigestCommand, kbDigestJobName } from "@orcai/db/kb-digest";
import { job_runs, sessions } from "@orcai/db/schema";
import { startScheduler, stopScheduler } from "@orcai/runner/scheduler";
import { eq } from "drizzle-orm";
import type { createApp } from "../server.js";
import { removeTempTree, req, setupTestApp, teardownTestApp } from "./helpers.js";

let app: ReturnType<typeof createApp>;

test("should paginate all jobs with enabled/project filters and reject invalid page bounds", async () => {
  const project = await (
    await req(app, "POST", "/projects", { name: "job-pagination-scope" })
  ).json();
  const expected: { id: string; enabled: boolean; project_id: string | null }[] = [];
  for (let index = 0; index < 105; index++) {
    const response = await req(app, "POST", "/jobs", {
      name: `pagination-${String(index).padStart(3, "0")}`,
      command: "echo pagination-fixture",
      trigger_type: "manual",
      enabled: index % 2 === 0,
      ...(index % 3 === 0 ? { project_id: project.id } : {}),
    });
    expect(response.status).toBe(201);
    expected.push(await response.json());
  }
  type Page = { jobs: { id: string }[]; offset: number; limit: number; next_offset: number | null };
  const read = async (query: string): Promise<Page> => {
    const response = await req(app, "GET", `/jobs?${query}`);
    expect(response.status).toBe(200);
    return response.json();
  };
  const collect = async (filter: string): Promise<string[]> => {
    const ids: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await read(`${filter}&limit=17&offset=${offset}`);
      expect(page.offset).toBe(offset);
      expect(page.limit).toBe(17);
      ids.push(...page.jobs.map((job) => job.id));
      offset = page.next_offset;
    }
    expect(new Set(ids).size).toBe(ids.length);
    return ids.filter((id) => expected.some((job) => job.id === id));
  };
  expect((await read("")).jobs).toHaveLength(50);
  expect(await collect("")).toEqual(expected.map((job) => job.id));
  expect(await collect("enabled=true")).toEqual(
    expected.filter((job) => job.enabled).map((job) => job.id),
  );
  expect(await collect(`project_id=${project.id}&enabled=false`)).toEqual(
    expected.filter((job) => job.project_id === project.id && !job.enabled).map((job) => job.id),
  );
  expect(await collect("project_id=unassigned")).toEqual(
    expected.filter((job) => !job.project_id).map((job) => job.id),
  );
  expect((await read("offset=10000")).next_offset).toBeNull();
  for (const query of [
    "offset=-1",
    "offset=0.5",
    "offset=invalid",
    "offset=9007199254740992",
    "limit=101",
  ])
    expect((await req(app, "GET", `/jobs?${query}`)).status).toBe(400);
  expect((await app.request("/api/jobs?offset=50")).status).toBe(401);
});

beforeAll(() => {
  app = setupTestApp();
});

afterAll(() => {
  teardownTestApp();
});

describe("Jobs enable/disable against a live scheduler", () => {
  test("should keep a newly created cron job disabled and unscheduled unless explicitly enabled", async () => {
    const response = await req(app, "POST", "/jobs", {
      name: "disabled-default-cron",
      command: "echo disabled",
      trigger_type: "cron",
      cron_expr: "* * * * * *",
    });
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(created.enabled).toBe(false);
    expect(created.next_run_at).toBeNull();
    const invalid = await req(app, "POST", "/jobs", {
      name: "invalid-enable-job",
      command: "echo invalid",
      trigger_type: "manual",
      enabled: "true",
    });
    expect(invalid.status).toBe(400);
    const disabled = await (await req(app, "GET", "/jobs?enabled=false")).json();
    expect(disabled.jobs.some((job: { id: string }) => job.id === created.id)).toBe(true);
    const enabled = await (await req(app, "GET", "/jobs?enabled=true")).json();
    expect(enabled.jobs.some((job: { id: string }) => job.id === created.id)).toBe(false);
  });
  test("PATCH enabled=false stops a running cron job and enabled=true resumes it", async () => {
    await startScheduler();
    const created = await req(app, "POST", "/jobs", {
      name: "live-toggle-job",
      command: "echo live",
      trigger_type: "cron",
      cron_expr: "* * * * * *",
      enabled: true,
    });
    const { id } = await created.json();
    const countRuns = async () =>
      (
        await getDb().query.job_runs.findMany({
          where: eq(job_runs.job_id, id),
        })
      ).length;

    // Ticks and run-row inserts lag under worker load; poll for the positive
    // transitions instead of sleeping a fixed idle-machine interval.
    const waitForRuns = async (predicate: (count: number) => boolean) => {
      const deadline = Date.now() + 6_000;
      let count = await countRuns();
      while (!predicate(count) && Date.now() < deadline) {
        await Bun.sleep(100);
        count = await countRuns();
      }
      return count;
    };
    expect(await waitForRuns((count) => count >= 1)).toBeGreaterThanOrEqual(1);

    await req(app, "PATCH", `/jobs/${id}`, { enabled: false });
    // A tick that already read enabled=true can still insert its run row; let
    // it land (one cron period plus margin) before snapshotting. The negative
    // observation below must span at least one cron period.
    await Bun.sleep(1500);
    const afterDisable = await countRuns();
    await Bun.sleep(2500);
    expect(await countRuns()).toBe(afterDisable);

    await req(app, "PATCH", `/jobs/${id}`, { enabled: true });
    expect(await waitForRuns((count) => count > afterDisable)).toBeGreaterThan(afterDisable);

    await req(app, "DELETE", `/jobs/${id}`);
    stopScheduler();
  }, 20_000);
});

describe("Jobs CRUD", () => {
  let jobId: string;

  describe("POST /jobs", () => {
    test("creates a job with minimal fields", async () => {
      const res = await req(app, "POST", "/jobs", {
        name: "test-job",
        command: "echo hello",
        trigger_type: "manual",
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.name).toBe("test-job");
      expect(body.command).toBe("echo hello");
      expect(body.trigger_type).toBe("manual");
      expect(body.enabled).toBe(false);
      expect(body.timeout_secs).toBe(300);
      expect(body.max_retries).toBe(0);
      expect(body.overlap).toBe("skip");
      expect(body.notify_on).toBe("failure");
      jobId = body.id;
    });

    test("creates a job with all fields", async () => {
      const res = await req(app, "POST", "/jobs", {
        name: "full-job",
        enabled: true,
        description: "A full job",
        command: "bun run build",
        trigger_type: "cron",
        cron_expr: "0 * * * *",
        timeout_secs: 600,
        max_retries: 3,
        overlap: "queue",
        notify_on: "always",
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.name).toBe("full-job");
      expect(body.enabled).toBe(true);
      expect(body.description).toBe("A full job");
      expect(body.trigger_type).toBe("cron");
      expect(body.cron_expr).toBe("0 * * * *");
      expect(body.timeout_secs).toBe(600);
      expect(body.max_retries).toBe(3);
      expect(body.overlap).toBe("queue");
      expect(body.notify_on).toBe("always");
    });

    test("creates a job with project_id", async () => {
      const projRes = await req(app, "POST", "/projects", { name: "job-proj" });
      const proj = await projRes.json();

      const res = await req(app, "POST", "/jobs", {
        name: "proj-job",
        command: "echo scoped",
        trigger_type: "manual",
        project_id: proj.id,
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.project_id).toBe(proj.id);
    });

    test("rejects empty name", async () => {
      const res = await req(app, "POST", "/jobs", {
        name: "",
        command: "echo fail",
        trigger_type: "manual",
      });
      expect(res.status).toBe(400);
    });

    test("rejects empty command", async () => {
      const res = await req(app, "POST", "/jobs", {
        name: "no-cmd",
        command: "",
        trigger_type: "manual",
      });
      expect(res.status).toBe(400);
    });
  });

  describe("GET /jobs", () => {
    test("lists all jobs", async () => {
      const res = await req(app, "GET", "/jobs");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.jobs.length).toBeGreaterThanOrEqual(3);
    });

    test("filters by project_id", async () => {
      const projRes = await req(app, "GET", "/projects");
      const projects = await projRes.json();
      const projId = projects.projects[0]?.id;
      if (!projId) return;

      const res = await req(app, "GET", `/jobs?project_id=${projId}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      for (const j of body.jobs) {
        expect(j.project_id).toBe(projId);
      }
    });

    test("respects limit", async () => {
      const res = await req(app, "GET", "/jobs?limit=1");
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.jobs.length).toBeLessThanOrEqual(1);
    });
  });

  describe("GET /jobs/:id", () => {
    test("returns a job by ID", async () => {
      const res = await req(app, "GET", `/jobs/${jobId}`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.id).toBe(jobId);
      expect(body.name).toBe("test-job");
    });

    test("returns 404 for non-existent job", async () => {
      const res = await req(app, "GET", "/jobs/nonexistent-id");
      expect(res.status).toBe(404);
    });
  });

  describe("PATCH /jobs/:id", () => {
    test("updates name", async () => {
      const res = await req(app, "PATCH", `/jobs/${jobId}`, {
        name: "renamed-job",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.name).toBe("renamed-job");
    });

    test("updates command", async () => {
      const res = await req(app, "PATCH", `/jobs/${jobId}`, {
        command: "echo updated",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.command).toBe("echo updated");
    });

    test("updates enabled flag", async () => {
      const res = await req(app, "PATCH", `/jobs/${jobId}`, { enabled: false });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.enabled).toBe(false);
    });

    test("updates timeout and retries", async () => {
      const res = await req(app, "PATCH", `/jobs/${jobId}`, {
        timeout_secs: 120,
        max_retries: 5,
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.timeout_secs).toBe(120);
      expect(body.max_retries).toBe(5);
    });

    test("updates description", async () => {
      const res = await req(app, "PATCH", `/jobs/${jobId}`, {
        description: "New desc",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.description).toBe("New desc");
    });

    test("returns 404 for non-existent job", async () => {
      const res = await req(app, "PATCH", "/jobs/nonexistent-id", {
        name: "x",
      });
      expect(res.status).toBe(404);
    });
  });

  describe("POST /jobs/:id/trigger", () => {
    test("triggers a job and returns run_id", async () => {
      const res = await req(app, "POST", `/jobs/${jobId}/trigger`);
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.run_id).toBeTruthy();
      // The run continues in the background; let it finish before teardown closes the database.
      const status = () =>
        getDb()
          .select({ status: job_runs.status })
          .from(job_runs)
          .where(eq(job_runs.id, body.run_id))
          .get()?.status;
      const deadline = Date.now() + 15_000;
      while (["pending", "running"].includes(status() ?? "pending") && Date.now() < deadline)
        await Bun.sleep(100);
      expect(status()).toBe("success");
    });

    test("returns 404 for non-existent job", async () => {
      const res = await req(app, "POST", "/jobs/nonexistent-id/trigger");
      expect(res.status).toBe(404);
    });

    const syncJob = async (command: string, working_dir?: string) =>
      (await (
        await req(app, "POST", "/jobs", {
          name: `sync-${ulid()}`,
          command,
          trigger_type: "manual",
          ...(working_dir ? { working_dir } : {}),
        })
      ).json()) as { id: string };

    test("sync=true waits for the run and returns stdout parsed as JSON", async () => {
      const job = await syncJob(`echo '{"ok":true,"items":[1,2]}'`);
      const res = await req(app, "POST", `/jobs/${job.id}/trigger?sync=true`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        status: "success",
        exit_code: 0,
        result: { ok: true, items: [1, 2] },
      });
      expect(body.run_id).toBeTruthy();
    });

    test("sync=true returns plain output with a null result and reports failures", async () => {
      const plain = await req(
        app,
        "POST",
        `/jobs/${(await syncJob("echo not json")).id}/trigger?sync=true`,
      );
      expect(plain.status).toBe(200);
      expect(await plain.json()).toMatchObject({
        status: "success",
        stdout: "not json",
        result: null,
      });

      const failing = await req(
        app,
        "POST",
        `/jobs/${(await syncJob("echo boom >&2; exit 3")).id}/trigger?sync=true`,
      );
      expect(failing.status).toBe(200);
      expect(await failing.json()).toMatchObject({
        status: "failed",
        exit_code: 3,
        stderr: "boom",
        result: null,
      });
    });

    test("sync=true returns 202 while the run outlasts wait_secs and the run keeps going", async () => {
      const job = await syncJob("sleep 2; echo late");
      const res = await req(app, "POST", `/jobs/${job.id}/trigger?sync=true&wait_secs=1`);
      expect(res.status).toBe(202);
      const body = await res.json();
      expect(body.status).toBe("running");
      const run = () => getDb().select().from(job_runs).where(eq(job_runs.id, body.run_id)).get();
      // Shell startup and exit processing balloon under parallel-worker load;
      // poll on the suite's 20s budget (#598) instead of a fixed 5s window.
      const deadline = Date.now() + 15_000;
      while (run()?.status === "running" && Date.now() < deadline) await Bun.sleep(100);
      expect(run()).toMatchObject({ status: "success", stdout: "late" });
    });

    test("saves log lines while the run is still going", async () => {
      const dir = mkdtempSync(join(tmpdir(), "orc-job-logs-"));
      const release = join(dir, "release");
      try {
        // The run blocks on a release file instead of a fixed sleep, so "first
        // line saved while still running" is deterministic at any machine load.
        const job = await syncJob(
          "echo first; while [ ! -f release ]; do sleep 0.05; done; echo second",
          dir,
        );
        const { run_id } = await (await req(app, "POST", `/jobs/${job.id}/trigger`)).json();
        const lines = async () =>
          (
            (await (await req(app, "GET", `/jobs/${job.id}/runs/${run_id}/logs`)).json()) as {
              logs: { line: string }[];
            }
          ).logs.map((log) => log.line);
        const status = () =>
          getDb().select().from(job_runs).where(eq(job_runs.id, run_id)).get()?.status;
        const deadline = Date.now() + 15_000;
        while (!(await lines()).length && Date.now() < deadline) await Bun.sleep(50);
        expect(await lines()).toEqual(["first"]);
        expect(status()).toBe("running");
        writeFileSync(release, "");
        while (status() === "running" && Date.now() < deadline) await Bun.sleep(50);
        expect(status()).toBe("success");
        expect(await lines()).toEqual(["first", "second"]);
      } finally {
        writeFileSync(release, "");
        await removeTempTree(dir);
      }
    });

    test("rejects wait_secs beyond the server's idle limit", async () => {
      const res = await req(app, "POST", `/jobs/${jobId}/trigger?sync=true&wait_secs=600`);
      expect(res.status).toBe(400);
    });
  });

  describe("GET /jobs/:id/runs", () => {
    test("lists runs for a job", async () => {
      const res = await req(app, "GET", `/jobs/${jobId}/runs`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.runs.length).toBeGreaterThanOrEqual(1);
      for (const run of body.runs) {
        expect(run.job_id).toBe(jobId);
      }
    });
  });

  describe("DELETE /jobs/:id", () => {
    test("deletes a job", async () => {
      const createRes = await req(app, "POST", "/jobs", {
        name: "to-delete-job",
        command: "echo bye",
        trigger_type: "manual",
      });
      const created = await createRes.json();

      const res = await req(app, "DELETE", `/jobs/${created.id}`);
      expect(res.status).toBe(204);

      const getRes = await req(app, "GET", `/jobs/${created.id}`);
      expect(getRes.status).toBe(404);
    });

    test("returns 404 for non-existent job", async () => {
      const res = await req(app, "DELETE", "/jobs/nonexistent-id");
      expect(res.status).toBe(404);
    });

    test("deletes a job whose runs are referenced by a session", async () => {
      const createRes = await req(app, "POST", "/jobs", {
        name: "job-with-session-ref",
        command: "echo hi",
        trigger_type: "manual",
      });
      const created = await createRes.json();

      // A finished run referenced by a session is the real-world state that
      // previously made DELETE fail with a FK constraint violation (500).
      const db = getDb();
      const runId = ulid();
      await db.insert(job_runs).values({ id: runId, job_id: created.id, status: "success" });
      const sessionId = ulid();
      await db.insert(sessions).values({ id: sessionId, agent: "test", job_run_id: runId });

      const res = await req(app, "DELETE", `/jobs/${created.id}`);
      expect(res.status).toBe(204);

      // The session survives with its run reference nulled out.
      const session = await db.query.sessions.findFirst({
        where: eq(sessions.id, sessionId),
      });
      expect(session).toBeDefined();
      expect(session?.job_run_id).toBeNull();
    });

    test("deletes a digest job whose knowledge base is gone and keeps a live KB's digest job", async () => {
      const sqlite = getSqlite();
      const now = Date.now();
      sqlite
        .query("INSERT INTO knowledge_bases(id,name,created_at,updated_at) VALUES(?,?,?,?)")
        .run("kb-live", "Live KB", now, now);
      const insertJob = (id: string, kbId: string) =>
        sqlite
          .query(
            "INSERT INTO jobs(id,name,command,trigger_type,created_at,updated_at) VALUES(?,?,?,'manual',?,?)",
          )
          .run(id, kbDigestJobName(kbId), kbDigestCommand(kbId), now, now);
      insertJob("job-orphan-digest", "kb-gone");
      insertJob("job-live-digest", "kb-live");

      expect(await (await req(app, "GET", "/jobs/job-orphan-digest")).json()).toMatchObject({
        system: false,
      });
      expect(await (await req(app, "GET", "/jobs/job-live-digest")).json()).toMatchObject({
        system: true,
      });
      expect((await req(app, "DELETE", "/jobs/job-orphan-digest")).status).toBe(204);
      expect((await req(app, "GET", "/jobs/job-orphan-digest")).status).toBe(404);
      const live = await req(app, "DELETE", "/jobs/job-live-digest");
      expect(live.status).toBe(400);
      expect((await live.json()).error).toContain("remove the digest from the knowledge base");
    });
  });

  test("names the job and project that already use a job name", async () => {
    const owner = await (await req(app, "POST", "/projects", { name: "dup-name-owner" })).json();
    const other = await (await req(app, "POST", "/projects", { name: "dup-name-other" })).json();
    const first = await req(app, "POST", "/jobs", {
      name: "shared-job-name",
      command: "echo one",
      trigger_type: "manual",
      project_id: owner.id,
    });
    expect(first.status).toBe(201);
    const dup = await req(app, "POST", "/jobs", {
      name: "shared-job-name",
      command: "echo two",
      trigger_type: "manual",
      project_id: other.id,
    });
    expect(dup.status).toBe(409);
    expect((await dup.json()).error).toBe(
      'Job name "shared-job-name" is already used by a job in project "dup-name-owner"',
    );
    const second = await (
      await req(app, "POST", "/jobs", {
        name: "other-job-name",
        command: "echo two",
        trigger_type: "manual",
      })
    ).json();
    const rename = await req(app, "PATCH", `/jobs/${second.id}`, { name: "shared-job-name" });
    expect(rename.status).toBe(409);
    expect((await rename.json()).error).toContain('project "dup-name-owner"');
    expect((await req(app, "PATCH", `/jobs/${second.id}`, { name: "other-job-name" })).status).toBe(
      200,
    );
    getSqlite()
      .query("INSERT INTO assistant_bindings(instance_id,project_id) VALUES(?,?)")
      .run("dup-name-helper", owner.id);
    try {
      const hidden = await req(
        app,
        "POST",
        "/jobs",
        { name: "shared-job-name", command: "echo three", trigger_type: "manual" },
        { "X-ORC-Session": "dup-name-agent" },
      );
      expect(hidden.status).toBe(409);
      expect((await hidden.json()).error).toBe(
        'Job name "shared-job-name" is already used by another job',
      );
    } finally {
      getSqlite()
        .query("DELETE FROM assistant_bindings WHERE instance_id=?")
        .run("dup-name-helper");
    }
  });
});
