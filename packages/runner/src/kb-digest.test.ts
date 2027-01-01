import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type AgentEvent, registerBackend, type SessionOpts } from "@orcai/agent-runtime";
import { resetConfig } from "@orcai/core/config";
import * as execHost from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { createTestDb, getDb, getSqlite } from "@orcai/db/client";
import { KbDigestStore, kbDigestCommand } from "@orcai/db/kb-digest";
import { job_runs, jobs } from "@orcai/db/schema";
import { eq } from "drizzle-orm";
import { executeJob } from "./executor.js";
import { digestWhitelistWarning, type KbDigestAgentRun, runKbDigest } from "./kb-digest.js";

const kbId = "kb1";
const jobId = "job-digest";
let prompts: KbDigestAgentRun[] = [];

beforeAll(() => {
  process.env.ORC_DB_PATH = ":memory:";
  createTestDb();
  const now = Date.now();
  getDb()
    .insert(jobs)
    .values({
      id: jobId,
      name: `kb-digest:${kbId}`,
      command: kbDigestCommand(kbId),
      trigger_type: "manual",
      created_at: new Date(now),
      updated_at: new Date(now),
    })
    .run();
  const sqlite = getSqlite();
  sqlite
    .query(
      "INSERT INTO knowledge_bases(id, name, description, project_id, created_at, updated_at) VALUES (?, 'Learnings', 'Lessons', NULL, ?, ?)",
    )
    .run(kbId, now, now);
  sqlite
    .query(
      "INSERT INTO kb_digests(kb_id, instructions, backend, job_id, created_at, updated_at) VALUES (?, 'Keep it current.', 'codex', ?, ?, ?)",
    )
    .run(kbId, jobId, now, now);
  sqlite
    .query(
      "INSERT INTO kb_comments(id, kb_id, body, author, source, created_at, updated_at) VALUES ('c1', ?, 'Digest https://example.com/runbook', 'nir', 'ui', ?, ?)",
    )
    .run(kbId, now, now);
  sqlite
    .query(
      "INSERT INTO sessions(id, agent, summary, created_at) VALUES ('s1', 'codex', 'Found that the release needs --otp', unixepoch())",
    )
    .run();
});

beforeEach(() => {
  prompts = [];
});

afterAll(() => {
  delete process.env.ORC_DB_PATH;
});

const newRun = () => {
  const runId = ulid();
  getDb()
    .insert(job_runs)
    .values({ id: runId, job_id: jobId, status: "running", created_at: new Date() })
    .run();
  return runId;
};
const tokenOf = (prompt: string) => prompt.match(/token "([^"]+)"/)?.[1] ?? "";
const digest = () => new KbDigestStore(getSqlite()).row(kbId);
const runSession = (runId: string) =>
  getSqlite()
    .query<{ id: string; agent: string; summary: string }, [string]>(
      "SELECT id, agent, summary FROM sessions WHERE job_run_id = ?",
    )
    .get(runId);

describe("KB digest runner", () => {
  test("a digest waits for a free agent slot and never runs past the worker limit", async () => {
    getSqlite()
      .query(
        "INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role) VALUES('holder','claude','agent:claude','/tmp','verified-change/build: Ship it','__task-loop__','running','worker')",
      )
      .run();
    const run = runKbDigest(kbId, {
      runId: newRun(),
      triggerBy: "ui",
      timeoutMs: 1000,
      runAgent: async (agentRun) => {
        prompts.push(agentRun);
        return { trace: "", runtimeId: null, error: null };
      },
    });
    await Bun.sleep(1500);
    expect(prompts).toEqual([]);
    expect(digest()?.token).toBeNull();
    getSqlite().query("DELETE FROM gateway_sessions WHERE id='holder'").run();
    await expect(run).rejects.toThrow(/without completing kb_digest/);
    expect(prompts).toHaveLength(1);
  });

  test("a run that ends without completing kb_digest fails and keeps the watermark", async () => {
    const runId = newRun();
    await expect(
      runKbDigest(kbId, {
        runId,
        triggerBy: "ui",
        timeoutMs: 60_000,
        runAgent: async (run) => {
          prompts.push(run);
          return { trace: `worked on ${tokenOf(run.prompt)}`, runtimeId: "rt-1", error: null };
        },
      }),
    ).rejects.toThrow(/without completing kb_digest/);
    expect(digest()).toMatchObject({ last_status: "failed", last_success_at: null, token: null });
    expect(runSession(runId)?.summary).toContain("failed");
    const live = getSqlite()
      .query<{ status: string; summary: string }, [string]>(
        "SELECT status, summary FROM gateway_sessions WHERE id = ?",
      )
      .get(prompts[0]?.sessionId ?? "");
    expect(live?.status).toBe("error");
    // The claim token never reaches the stored trace.
    expect(live?.summary).toBe("worked on [digest claim]");
  });

  test("the prompt carries instructions, open comments and session summaries; completion moves the watermark", async () => {
    const runId = newRun();
    const note = await runKbDigest(kbId, {
      runId,
      triggerBy: "mcp",
      timeoutMs: 60_000,
      runAgent: async (run) => {
        prompts.push(run);
        new KbDigestStore(getSqlite()).complete(
          tokenOf(run.prompt),
          "applied",
          "added release notes",
          "codex",
        );
        return { trace: "done", runtimeId: null, error: null };
      },
    });
    expect(note).toBe("applied: added release notes");
    const run = prompts[0];
    expect(run?.backend).toBe("codex");
    expect(run?.prompt).toContain("Keep it current.");
    expect(run?.prompt).toContain("c1 by nir");
    expect(run?.prompt).toContain("Digest https://example.com/runbook");
    expect(run?.prompt).toContain("s1 (codex");
    expect(run?.prompt).toContain("never; this is the first run");
    expect(run?.prompt).toContain(`session_id "${run?.sessionId}"`);
    expect(digest()?.last_status).toBe("completed");
    expect(digest()?.last_success_at).not.toBeNull();
    expect(runSession(runId)).toMatchObject({ id: run?.sessionId, agent: "kb-digest" });
  });

  test("an agent error is the run's failure", async () => {
    await expect(
      runKbDigest(kbId, {
        runId: newRun(),
        triggerBy: "ui",
        timeoutMs: 60_000,
        runAgent: async () => ({ trace: "", runtimeId: null, error: "Digest timed out after 60s" }),
      }),
    ).rejects.toThrow("Digest timed out after 60s");
    expect(digest()?.last_note).toBe("Digest timed out after 60s");
  });

  test("a cron run with nothing new is skipped without starting an agent", async () => {
    getSqlite().query("UPDATE kb_comments SET status = 'resolved'").run();
    getSqlite()
      .query("UPDATE kb_digests SET last_success_at = ? WHERE kb_id = ?")
      .run(Date.now() + 1000, kbId);
    const runAgent = async () => {
      throw new Error("must not start");
    };
    expect(
      await runKbDigest(kbId, { runId: newRun(), triggerBy: "cron", timeoutMs: 60_000, runAgent }),
    ).toContain("Skipped");
    expect(digest()?.last_status).toBe("skipped");
  });

  test("a backend that cannot enforce the whitelist runs anyway and records a warning", async () => {
    getSqlite().query("UPDATE kb_digests SET backend = 'opencode' WHERE kb_id = ?").run(kbId);
    try {
      const runId = newRun();
      const warning = digestWhitelistWarning("opencode", "opencode");
      const note = await runKbDigest(kbId, {
        runId,
        triggerBy: "manual",
        timeoutMs: 60_000,
        runAgent: async (run) => {
          prompts.push(run);
          new KbDigestStore(getSqlite()).complete(
            tokenOf(run.prompt),
            "no_change",
            "nothing new",
            "opencode",
          );
          return { trace: "done", runtimeId: null, error: null, warning };
        },
      });
      // The run is not refused: it completes and keeps the warning with its output.
      expect(note).toBe("no_change: nothing new");
      expect(digest()?.last_status).toBe("completed");
      expect(runSession(runId)?.summary).toContain("warning:");
      const live = getSqlite()
        .query<{ status: string; summary: string }, [string]>(
          "SELECT status, summary FROM gateway_sessions WHERE id = ?",
        )
        .get(prompts[0]?.sessionId ?? "");
      expect(live?.summary).toContain("WARNING:");
      expect(live?.summary).toContain("runs without it");
    } finally {
      getSqlite().query("UPDATE kb_digests SET backend = 'codex' WHERE kb_id = ?").run(kbId);
    }
  });

  // "claude" can resolve to acpx when its preflight fails, and an unregistered name reaches acpx
  // the same way. The warning names the backend the run actually got.
  test("the warning names the backend the run resolves to", () => {
    const resolved = digestWhitelistWarning("gemini", "acpx");
    expect(resolved).toContain('Digest backend "gemini", which runs on "acpx"');
    expect(resolved).toContain("runs without it");
    expect(digestWhitelistWarning("opencode", "opencode")).not.toContain("which runs on");
  });

  test("runKbDigestAgent runs end-to-end on a backend without tool-allowlist support and warns", async () => {
    const backendName = `stub-no-allowlist-${process.pid}`;
    let seenOpts: SessionOpts | undefined;
    registerBackend(backendName, () => ({
      name: backendName,
      profileCapabilities: { model: true, toolAllowlist: false },
      preflight: async () => ({ ok: true }),
      stop: async () => {},
      startSession: async (opts) => {
        seenOpts = opts;
        let finish: (() => void) | undefined;
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        return {
          id: "stub-session",
          send: async (prompt) => {
            new KbDigestStore(getSqlite()).complete(
              tokenOf(prompt),
              "applied",
              "updated without whitelist",
              backendName,
            );
            finish?.();
          },
          respondPermission: () => {},
          events: async function* (): AsyncIterable<AgentEvent> {
            await done;
            yield { type: "text", data: "digested" };
            yield {
              type: "result",
              data: { outcome: "completed", runtimeSessionId: "rt-stub" },
            };
          },
          alive: () => true,
          close: async () => {},
        };
      },
      resumeSession: async () => {
        throw new Error("not resumed");
      },
    }));
    getSqlite().query("UPDATE kb_digests SET backend = ? WHERE kb_id = ?").run(backendName, kbId);
    try {
      const runId = newRun();
      const note = await runKbDigest(kbId, {
        runId,
        triggerBy: "manual",
        timeoutMs: 60_000,
      });
      expect(note).toBe("applied: updated without whitelist");
      expect(seenOpts?.toolAllowlist).toBeUndefined();
      expect(digest()?.last_status).toBe("completed");
      expect(runSession(runId)?.summary).toContain(`warning: Digest backend "${backendName}"`);
    } finally {
      getSqlite().query("UPDATE kb_digests SET backend = 'codex' WHERE kb_id = ?").run(kbId);
    }
  });

  test("the executor runs a digest job as a digest, not a shell command", async () => {
    // Make the cron run deterministically skip, so this test covers the executor routing
    // without starting an agent, regardless of what earlier tests recorded.
    getSqlite().query("UPDATE kb_comments SET status = 'resolved'").run();
    getSqlite()
      .query("UPDATE kb_digests SET last_success_at = ? WHERE kb_id = ?")
      .run(Date.now() + 1000, kbId);
    const runId = await executeJob({ jobId, triggerBy: "cron" });
    const run = getDb().select().from(job_runs).where(eq(job_runs.id, runId)).get();
    expect(run).toMatchObject({
      status: "success",
      stdout: "Skipped: no new input since the last run",
    });
  });
  test("a scheduled digest whose input was consumed while it waited for a slot is skipped", async () => {
    const sqlite = getSqlite();
    sqlite
      .query(
        "INSERT INTO kb_comments(id, kb_id, body, author, source, created_at, updated_at) VALUES ('c-wait', ?, 'Fresh input', 'nir', 'ui', ?, ?)",
      )
      .run(kbId, Date.now(), Date.now());
    sqlite
      .query(
        "INSERT INTO gateway_sessions(id,backend,mode,cwd,title,chat_id,status,role) VALUES('holder-2','claude','agent:claude','/tmp','verified-change/build: Ship it','__task-loop__','running','worker')",
      )
      .run();
    const run = runKbDigest(kbId, {
      runId: newRun(),
      triggerBy: "cron",
      timeoutMs: 10_000,
      runAgent: async (agentRun) => {
        prompts.push(agentRun);
        return { trace: "", runtimeId: null, error: null };
      },
    });
    await Bun.sleep(50);
    sqlite.query("UPDATE kb_comments SET status = 'resolved'").run();
    sqlite.query("DELETE FROM gateway_sessions WHERE id='holder-2'").run();
    expect(await run).toBe("Skipped: no new input since the last run");
    expect(prompts).toEqual([]);
  });

  test("should defer a small scheduled batch before starting an agent", async () => {
    const sqlite = getSqlite();
    sqlite.run("UPDATE kb_digests SET min_items=3 WHERE kb_id=?", [kbId]);
    sqlite.run(
      "INSERT INTO sessions(id,agent,summary,created_at) VALUES ('fresh-batch','codex','new item',unixepoch())",
    );
    const before = sqlite.query("SELECT count(*) AS n FROM gateway_sessions").get();
    const result = await runKbDigest(kbId, {
      runId: newRun(),
      triggerBy: "cron",
      timeoutMs: 10000,
      runAgent: async () => {
        throw new Error("unexpected agent start");
      },
    });
    expect(result).toBe("Skipped: waiting for more input or the maximum age");
    expect(sqlite.query("SELECT count(*) AS n FROM gateway_sessions").get()).toEqual(before);
    expect(digest()).toMatchObject({ last_status: "skipped", token: null });
  });

  test("a digest on an SSH host runs in the host home when its project scope is container-local", async () => {
    const sqlite = getSqlite();
    const projectId = "digest-host-project";
    const projectKbId = "kb-host";
    const hostJobId = "job-digest-host";
    const now = Date.now();
    sqlite
      .query("INSERT INTO projects(id,name,scope) VALUES (?,?,'/data/assistant')")
      .run(projectId, "Digest host");
    getDb()
      .insert(jobs)
      .values({
        id: hostJobId,
        name: `kb-digest:${projectKbId}`,
        command: kbDigestCommand(projectKbId),
        trigger_type: "manual",
        created_at: new Date(now),
        updated_at: new Date(now),
      })
      .run();
    sqlite
      .query(
        "INSERT INTO knowledge_bases(id,name,description,project_id,created_at,updated_at) VALUES (?, 'Host KB', '', ?, ?, ?)",
      )
      .run(projectKbId, projectId, now, now);
    sqlite
      .query(
        "INSERT INTO kb_digests(kb_id,instructions,backend,job_id,created_at,updated_at) VALUES (?, 'Keep it current.', 'codex', ?, ?, ?)",
      )
      .run(projectKbId, hostJobId, now, now);
    const prevHome = process.env.ORC_HOME;
    const prevSsh = process.env.ORC_SSH_HOST;
    process.env.ORC_HOME = "/data";
    process.env.ORC_SSH_HOST = "lab";
    resetConfig();
    const homeSpy = spyOn(execHost, "hostHome").mockResolvedValue("/home/nir");
    try {
      let seenCwd: string | undefined;
      await runKbDigest(projectKbId, {
        runId: newRun(),
        triggerBy: "manual",
        timeoutMs: 60_000,
        runAgent: async (run) => {
          seenCwd = run.cwd;
          new KbDigestStore(getSqlite()).complete(
            tokenOf(run.prompt),
            "no_change",
            "nothing new",
            "codex",
          );
          return { trace: "done", runtimeId: null, error: null };
        },
      });
      expect(seenCwd).toBe("/home/nir");
      const recorded = sqlite
        .query<{ cwd: string }, [string]>("SELECT cwd FROM gateway_sessions WHERE title = ?")
        .get(`Digest: Host KB`);
      expect(recorded?.cwd).toBe("/home/nir");
    } finally {
      homeSpy.mockRestore();
      if (prevHome === undefined) delete process.env.ORC_HOME;
      else process.env.ORC_HOME = prevHome;
      if (prevSsh === undefined) delete process.env.ORC_SSH_HOST;
      else process.env.ORC_SSH_HOST = prevSsh;
      resetConfig();
      sqlite.query("DELETE FROM gateway_sessions WHERE project_id=?").run(projectId);
      sqlite.query("DELETE FROM sessions WHERE project_id=?").run(projectId);
      sqlite.query("DELETE FROM kb_digests WHERE kb_id=?").run(projectKbId);
      sqlite.query("DELETE FROM knowledge_bases WHERE id=?").run(projectKbId);
      sqlite.query("DELETE FROM jobs WHERE id=?").run(hostJobId);
      sqlite.query("DELETE FROM projects WHERE id=?").run(projectId);
    }
  });
});
