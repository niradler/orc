import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetConfig } from "@orcai/core/config";
import { closeDb, createTestDb, getSqlite } from "@orcai/db/client";
import { RuleStore } from "@orcai/db/rules";
import { drainRuleActions, reconcileRuleActions } from "../rule-actions.js";

const root = mkdtempSync(join(tmpdir(), "orc-rules-runner-"));
const originalEnabled = process.env.ORC_RULES_ENABLED;
const originalDb = process.env.ORC_DB_PATH;
beforeAll(() => {
  process.env.ORC_RULES_ENABLED = "true";
  process.env.ORC_DB_PATH = ":memory:";
  resetConfig();
  createTestDb();
});
afterAll(() => {
  closeDb();
  if (originalEnabled === undefined) delete process.env.ORC_RULES_ENABLED;
  else process.env.ORC_RULES_ENABLED = originalEnabled;
  if (originalDb === undefined) delete process.env.ORC_DB_PATH;
  else process.env.ORC_DB_PATH = originalDb;
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

test("actual job dispatch runs once, cancelled policies do not run, crashes retain uncertainty", async () => {
  const db = getSqlite();
  const store = new RuleStore(db);
  db.query(
    "INSERT INTO jobs(id,name,command,trigger_type,working_dir,enabled,created_at,updated_at) VALUES ('job','guard-job',?,'manual',?,1,unixepoch(),unixepoch())",
  ).run("printf x >> marker.txt", root);
  const policy = {
    workspace: root,
    project_id: null,
    rules: [
      {
        id: "job",
        kind: "event",
        enabled: true,
        reason: "Validate",
        scope: { agents: "all", events: ["post_tool"] },
        filter: {
          match: "all",
          conditions: [
            { predicate: { field: "tool", operator: "in", value: ["Write"] } },
            { predicate: { field: "failed", operator: "equals", value: false } },
          ],
        },
        target: { type: "job", job_id: "job" },
      },
    ],
  };
  const first = store.activate(policy, null, "Start");
  const event = {
    id: "one",
    session_id: "s",
    backend: "claude",
    cwd: root,
    phase: "post_tool",
    tool: "Write",
    input: {},
  };
  const addWaitingRetry = db.query(
    "INSERT INTO job_runs(id,job_id,status,retry_num,retry_of,retry_at) VALUES(?,'job','pending',1,'earlier',unixepoch()+3600)",
  );
  for (let retry = 0; retry < 8; retry++) addWaitingRetry.run(`waiting-${retry}`);
  store.evaluate(event);
  store.evaluate(event);
  await Promise.all([drainRuleActions(), drainRuleActions()]);
  await drainRuleActions();
  expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("x");
  expect(store.actions()[0]?.status).toBe("done");
  store.evaluate({ ...event, id: "cancelled" });
  const disabled = store.revert(first.id, "Disable before dispatch");
  await drainRuleActions();
  expect(store.actions()[0]?.status).toBe("cancelled");
  expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("x");
  store.activate(policy, disabled.id, "Restore");
  store.evaluate({ ...event, id: "restart" });
  db.query("UPDATE rule_actions SET status='running' WHERE status='pending'").run();
  reconcileRuleActions();
  expect(store.actions().find((a) => a.error?.includes("external effects unknown"))?.status).toBe(
    "failed",
  );
  await drainRuleActions();
  expect(readFileSync(join(root, "marker.txt"), "utf8")).toBe("x");
});

test("mutated job ownership and disabled jobs are rejected at dispatch; recursive events cannot enqueue", async () => {
  const db = getSqlite();
  const store = new RuleStore(db);
  const event = {
    id: "ownership",
    session_id: "s",
    backend: "claude",
    cwd: root,
    phase: "post_tool",
    tool: "Write",
    input: {},
  };
  const previousActionIds = new Set(store.actions().map((action) => action.id));
  store.evaluate(event);
  const ownershipAction = store.actions().find((action) => !previousActionIds.has(action.id));
  expect(ownershipAction).toBeDefined();
  db.query(
    "INSERT INTO projects(id,name,created_at,updated_at) VALUES('other','other',unixepoch(),unixepoch())",
  ).run();
  db.query("UPDATE jobs SET project_id='other' WHERE id='job'").run();
  await drainRuleActions();
  expect(store.actions().find((action) => action.id === ownershipAction?.id)?.status).toBe(
    "cancelled",
  );
  db.query("UPDATE jobs SET project_id=NULL WHERE id='job'").run();
  store.evaluate({ ...event, id: "disabled" });
  db.query("UPDATE jobs SET enabled=0 WHERE id='job'").run();
  await drainRuleActions();
  expect(store.actions().find((a) => a.error === "Job disabled or unavailable")?.status).toBe(
    "failed",
  );
  const count = db.query<{ n: number }, []>("SELECT count(*) n FROM rule_actions").get()?.n;
  const original = process.env.ORC_RULE_ACTION;
  try {
    process.env.ORC_RULE_ACTION = "1";
    store.evaluate({ ...event, id: "recursive" });
  } finally {
    if (original === undefined) delete process.env.ORC_RULE_ACTION;
    else process.env.ORC_RULE_ACTION = original;
  }
  expect(db.query<{ n: number }, []>("SELECT count(*) n FROM rule_actions").get()?.n).toBe(count);
});

test("should dispatch background scripts once through the runner using event cwd/stdin and erase queued payloads", async () => {
  const db = getSqlite();
  const store = new RuleStore(db);
  const directory = join(root, "background");
  mkdirSync(directory);
  const nested = join(directory, "nested");
  mkdirSync(nested);
  const code =
    "const e=JSON.parse(await Bun.stdin.text());const p='script-marker.txt';const before=await Bun.file(p).exists()?await Bun.file(p).text():'';await Bun.write(p,before+e.input.command);process.stdout.write('x'.repeat(100000));";
  const policy = {
    workspace: directory,
    project_id: null,
    rules: [
      {
        id: "background-check",
        kind: "event",
        enabled: true,
        reason: "Background validation",
        scope: { agents: "all", events: ["post_tool"] },
        filter: {
          match: "all",
          conditions: [
            {
              predicate: {
                field: "input.command",
                operator: "contains",
                value: "allowed",
              },
            },
          ],
        },
        target: {
          type: "script",
          mode: "background",
          argv: [process.execPath, "-e", code],
          timeout_ms: 1000,
        },
      },
    ],
  };
  const first = store.activate(policy, null, "Enable background script");
  const event = {
    id: "background-1",
    session_id: "s",
    backend: "claude",
    cwd: directory,
    phase: "post_tool",
    input: { command: "allowed", private: "queued-secret" },
  };
  store.evaluate({ ...event, id: "ignored", input: { command: "ordinary" } });
  expect(store.actions(directory)).toHaveLength(0);
  store.evaluate(event);
  store.evaluate(event);
  expect(store.actions(directory)).toHaveLength(1);
  await drainRuleActions();
  expect(readFileSync(join(directory, "script-marker.txt"), "utf8")).toBe("allowed");
  expect(store.actions(directory)[0]?.status).toBe("done");
  const output = db
    .query<{ stdout: string }, [string]>("SELECT stdout FROM job_runs WHERE id=?")
    .get(store.actions(directory)[0]?.run_id ?? "");
  expect(output?.stdout).toHaveLength(65536);
  expect(
    db
      .query<{ event_json: string | null }, [string]>(
        "SELECT event_json FROM rule_actions WHERE id=?",
      )
      .get(store.actions(directory)[0]?.id ?? "")?.event_json,
  ).toBeNull();
  store.evaluate({ ...event, id: "background-nested", cwd: nested });
  await drainRuleActions();
  expect(readFileSync(join(nested, "script-marker.txt"), "utf8")).toBe("allowed");
  store.evaluate({ ...event, id: "cancel-before-dispatch", cwd: nested });
  store.revert(first.id, "Disable before dispatch");
  await drainRuleActions();
  expect(readFileSync(join(nested, "script-marker.txt"), "utf8")).toBe("allowed");
  expect(store.actions(directory).some((action) => action.status === "cancelled")).toBe(true);
  expect(JSON.stringify(store.decisions(directory))).not.toContain("queued-secret");
  expect(existsSync(join(directory, "script-marker.txt"))).toBe(true);
});
