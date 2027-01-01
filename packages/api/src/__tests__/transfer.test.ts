import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reloadFlows } from "@orcai/core/flow-service";
import { decryptSecret, encryptSecret } from "@orcai/core/secrets";
import { ChannelStore } from "@orcai/db/channels";
import { getSqlite } from "@orcai/db/client";
import { RuleStore } from "@orcai/db/rules";
import type { createApp } from "../server.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

const scope = join(tmpdir(), `orc-transfer-${process.pid}`);
const flowName = "zz-transfer-179";
const bot = "bot-token-value";
const envSecret = "env-token-value";
const buildSecret = "build-token-value";
const projectSecret = "project-secret-value";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  rmSync(scope, { recursive: true, force: true });
  mkdirSync(join(scope, ".orc", "flows", flowName), { recursive: true });
  writeFileSync(
    join(scope, ".orc", "flows", flowName, "flow.json"),
    JSON.stringify({
      name: flowName,
      description: "Moved with the project",
      entry: "work",
      nodes: {
        work: { kind: "agent", skill: "orc-coder", outcomes: ["ok"] },
        done: { kind: "terminal" },
      },
      edges: [{ from: "work", to: "done", when: { outcome: "ok" } }],
    }),
  );
  app = setupTestApp();
  reloadFlows();
});

afterAll(() => {
  teardownTestApp();

  rmSync(scope, { recursive: true, force: true });
  reloadFlows();
});

function wipe() {
  const db = getSqlite();
  db.exec(`
    DELETE FROM webhook_subscriptions;
    DELETE FROM webhook_delivery_runs;
    DELETE FROM webhook_deliveries;
    DELETE FROM webhooks;
    DELETE FROM task_links;
    DELETE FROM comments;
    DELETE FROM tasks;
    DELETE FROM memories;
    DELETE FROM memory_changes;
    DELETE FROM memory_usage;
    DELETE FROM jobs;
    DELETE FROM channel_targets;
    DELETE FROM channel_routes;
    DELETE FROM channels;
    DELETE FROM rule_heads;
    DELETE FROM rule_revisions;
    DELETE FROM project_secrets;
    DELETE FROM projects;
  `);
}

describe("project export and import", () => {
  test("should round-trip tasks, comments, memories and jobs with secrets removed", async () => {
    const project = await (
      await req(app, "POST", "/projects", {
        name: "transfer-proj",
        description: "Laptop project",
        scope,
        git_remote_url: "https://github.com/acme/app.git",
        tags: ["move"],
        max_workers: 2,
      })
    ).json();
    const open = await (
      await req(app, "POST", "/tasks", {
        project_id: project.id,
        title: "Keep me open",
        body: "The body comes along",
        status: "doing",
      })
    ).json();
    getSqlite().query("UPDATE tasks SET flow_name=? WHERE id=?").run(flowName, open.id);
    const other = await (
      await req(app, "POST", "/tasks", {
        project_id: project.id,
        title: "Already done",
        status: "todo",
      })
    ).json();
    await req(app, "PATCH", `/tasks/${other.id}`, { status: "done" });
    expect(
      (
        await req(app, "POST", `/tasks/${open.id}/comments`, {
          content: "still open",
          author: "ada",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await req(app, "POST", `/tasks/${open.id}/links`, {
          to_task_id: other.id,
          link_type: "blocks",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await req(app, "POST", "/memories", {
          project_id: project.id,
          name: "build-notes",
          description: "How to build",
          content: "Run bun test",
          priority: 40,
        })
      ).status,
    ).toBe(201);
    const job = await (
      await req(app, "POST", "/jobs", {
        name: "nightly-transfer",
        command: "echo keep",
        trigger_type: "manual",
        enabled: true,
        project_id: project.id,
        settings: { timezone: "Europe/Berlin" },
        environment: [
          { name: "REGION", value: "eu-west-1", secret: false },
          { name: "BUILD_TOKEN", value: buildSecret, secret: true },
        ],
      })
    ).json();
    expect(
      (
        await req(app, "POST", "/jobs", {
          name: "deploy-transfer",
          command: "echo deploy",
          trigger_type: "webhook",
          enabled: false,
          project_id: project.id,
          env_vars: {
            LOG_LEVEL: "debug",
            API_TOKEN: envSecret,
            DEPLOY_TOKEN: "project/deploy-token",
          },
        })
      ).status,
    ).toBe(201);
    // An agent routine and the factory's task pickup job belong to the installation, not the project.
    const routine = await (
      await req(app, "POST", "/jobs", {
        name: "heartbeat-transfer",
        command: "echo routine",
        trigger_type: "manual",
        enabled: false,
        project_id: project.id,
      })
    ).json();
    const pickup = await (
      await req(app, "POST", "/jobs", {
        name: "pickup-transfer",
        command: "echo pickup",
        trigger_type: "manual",
        enabled: false,
        project_id: project.id,
      })
    ).json();
    getSqlite().query("UPDATE jobs SET system_routine='heartbeat' WHERE id=?").run(routine.id);
    getSqlite().query("UPDATE jobs SET trigger_type='task' WHERE id=?").run(pickup.id);
    expect(
      (
        await req(app, "POST", `/projects/${project.id}/secrets`, {
          name: "deploy-token",
          value: projectSecret,
        })
      ).status,
    ).toBe(201);
    const hookRes = await req(app, "POST", "/webhooks", {
      name: "Build hook",
      provider: "generic",
      project_id: project.id,
      job_id: job.id,
      events: ["build"],
    });
    expect(hookRes.status).toBe(201);
    const createdHook = await hookRes.json();
    new ChannelStore(getSqlite()).saveConnection({
      id: "lab-chat",
      name: "Lab chat",
      provider: "telegram",
      enabled: true,
      revision: 0,
      config: {},
      credentials: { bot_token: bot },
      targets: [
        {
          id: "main",
          name: "Main",
          chat_id: "42",
          user_ids: [],
          project_ids: [project.id],
          inbound: true,
          outbound: true,
          attention: false,
        },
      ],
      routes: [],
    });
    new RuleStore(getSqlite()).activate(
      {
        workspace: scope,
        project_id: project.id,
        rules: [
          {
            id: "deny-delete",
            kind: "event",
            enabled: true,
            reason: "No delete",
            scope: { agents: "all", events: ["pre_tool"] },
            filter: {
              match: "all",
              conditions: [{ predicate: { field: "tool", operator: "in", value: ["Bash"] } }],
            },
            target: { type: "block" },
          },
        ],
      },
      null,
      "Initial policy",
    );

    getSqlite()
      .query("UPDATE projects SET git_remote_url=? WHERE id=?")
      .run("https://user:private@github.com/acme/app.git?token=private", project.id);
    const exported = await req(app, "POST", "/export", { project: "transfer-proj" });
    expect(exported.status).toBe(200);
    const bundle = await exported.json();
    const text = JSON.stringify(bundle);
    for (const secret of [createdHook.secret, createdHook.token, bot, envSecret, buildSecret])
      expect(text).not.toContain(secret);
    expect(bundle.needs_reentry.map((item: { field: string }) => item.field)).toEqual(
      expect.arrayContaining([
        "secret",
        "token",
        "bot_token",
        "API_TOKEN",
        "BUILD_TOKEN",
        "deploy-token",
      ]),
    );
    expect(bundle.needs_reentry).toContainEqual(
      expect.objectContaining({
        kind: "project_secret",
        name: "deploy-token",
        field: "deploy-token",
      }),
    );
    // The reference itself is not a secret and does not need re-entry.
    expect(bundle.needs_reentry.map((item: { field: string }) => item.field)).not.toContain(
      "DEPLOY_TOKEN",
    );
    const statuses: Array<[string, string]> = bundle.tasks.map(
      (task: { title: string; status: string }): [string, string] => [task.title, task.status],
    );
    statuses.sort((a, b) => a[0].localeCompare(b[0]));
    expect(statuses).toEqual([
      ["Already done", "done"],
      ["Keep me open", "doing"],
    ]);
    expect(bundle.jobs.map((job: { name: string }) => job.name).sort()).toEqual([
      "deploy-transfer",
      "nightly-transfer",
    ]);
    const byName = (name: string) => bundle.jobs.find((job: { name: string }) => job.name === name);
    const nightly = byName("nightly-transfer");
    expect(nightly.env_vars).toBeNull();
    expect(nightly.environment).toEqual([
      { name: "REGION", value: "eu-west-1", secret: false },
      { name: "BUILD_TOKEN", value: null, secret: true },
    ]);
    expect(nightly.settings).toEqual({ timezone: "Europe/Berlin" });
    const deploy = byName("deploy-transfer");
    // A project secret reference is a name, not a value, and keeps the job wired on the destination.
    expect(deploy.env_vars).toEqual({ LOG_LEVEL: "debug", DEPLOY_TOKEN: "project/deploy-token" });
    expect(deploy.environment).toBeNull();
    expect(bundle.flows.map((flow: { name: string }) => flow.name)).toContain(flowName);
    expect(bundle.channels[0].credential_fields).toEqual(["bot_token"]);
    expect(bundle.rules).toHaveLength(1);

    wipe();
    const invalid = structuredClone(bundle);
    invalid.memories[0].name = "invalid/name";
    expect((await req(app, "POST", "/import", invalid)).status).toBe(400);
    expect(getSqlite().query("SELECT id FROM projects").get()).toBeNull();
    const imported = await req(app, "POST", "/import", bundle);
    expect(imported.status).toBe(200);
    const result = await imported.json();
    expect(result.created_project).toBe(true);
    expect(result.counts).toMatchObject({
      tasks: 2,
      comments: 1,
      memories: 0,
      jobs: 2,
      webhooks: 1,
      flows: 1,
      channels: 1,
      rules: 1,
      links: 1,
    });
    expect(result.issued[0].secret).not.toBe(createdHook.secret);
    expect(result.issued[0].token).not.toBe(createdHook.token);

    const db = getSqlite();
    const memory = () =>
      db
        .query<{ content: string }, []>("SELECT content FROM memories WHERE name='build-notes'")
        .get()?.content;
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ kind: "memory", name: "build-notes" }),
    );
    expect(memory()).toBeUndefined();
    bundle.comments.push({
      resource_type: "memory",
      resource_id: "build-notes",
      content: "Still true",
      author: "user",
      created_at: 1,
    });
    const reviewed = await req(app, "POST", "/import/memories", bundle);
    expect(reviewed.status).toBe(200);
    expect((await reviewed.json()).counts).toMatchObject({
      tasks: 0,
      jobs: 0,
      comments: 1,
      memories: 1,
    });
    const roundTrip = await (
      await req(app, "POST", "/export", { project: "transfer-proj" })
    ).json();
    expect(
      roundTrip.comments.map((c: { resource_type: string }) => c.resource_type).sort(),
    ).toEqual(["memory", "task"]);
    expect(memory()).toBe("Run bun test");
    const edited = structuredClone(bundle);
    edited.memories[0].content = "Run something else";
    const clash = await req(app, "POST", "/import/memories", edited);
    expect(clash.status).toBe(409);
    expect((await clash.json()).error).toContain("build-notes");
    expect(memory()).toBe("Run bun test");
    expect((await req(app, "POST", "/import/memories?overwrite=true", edited)).status).toBe(200);
    expect(memory()).toBe("Run something else");
    const restored = db
      .query<{ id: string; scope: string; max_workers: number }, [string]>(
        "SELECT id, scope, max_workers FROM projects WHERE name=?",
      )
      .get("transfer-proj");
    expect(restored).toMatchObject({ scope, max_workers: 2 });
    const tasks = db
      .query<{ title: string; status: string; body: string | null; flow_name: string | null }, []>(
        "SELECT title, status, body, flow_name FROM tasks ORDER BY title",
      )
      .all();
    expect(tasks).toEqual([
      { title: "Already done", status: "done", body: null, flow_name: null },
      { title: "Keep me open", status: "doing", body: "The body comes along", flow_name: flowName },
    ]);
    expect(
      db
        .query<{ content: string }, []>("SELECT content FROM comments ORDER BY rowid")
        .all()
        .map((row) => row.content),
    ).toEqual(["still open", "Still true"]);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM task_links").get()?.n).toBe(1);
    expect(
      db
        .query<{ n: number }, [string, string]>(
          "SELECT COUNT(*) AS n FROM jobs WHERE name IN (?,?)",
        )
        .get("heartbeat-transfer", "pickup-transfer")?.n,
    ).toBe(0);
    const jobRow = (name: string) =>
      db
        .query<
          {
            command: string;
            env_vars: string | null;
            environment: string | null;
            settings: string | null;
            enabled: number;
          },
          [string]
        >("SELECT command, env_vars, environment, settings, enabled FROM jobs WHERE name=?")
        .get(name);
    expect(jobRow("nightly-transfer")).toEqual({
      command: "echo keep",
      env_vars: null,
      environment: JSON.stringify([{ name: "REGION", value: "eu-west-1", secret: false }]),
      settings: JSON.stringify({ timezone: "Europe/Berlin" }),
      enabled: 0,
    });
    expect(jobRow("deploy-transfer")).toEqual({
      command: "echo deploy",
      env_vars: JSON.stringify({ LOG_LEVEL: "debug", DEPLOY_TOKEN: "project/deploy-token" }),
      environment: null,
      settings: null,
      enabled: 0,
    });
    const stored = db
      .query<{ secret: string; token: string }, []>("SELECT secret, token FROM webhooks")
      .get();
    expect(stored?.token).toBe(result.issued[0].token);
    expect(decryptSecret(stored?.secret ?? "")).toBe(result.issued[0].secret);
    expect(JSON.stringify(db.query("SELECT credentials FROM channels").get())).not.toContain(bot);
    expect(
      db.query<{ enabled: number }, []>("SELECT enabled FROM channels WHERE id='lab-chat'").get()
        ?.enabled,
    ).toBe(0);
    expect(new RuleStore(db).active(scope)[0]?.policy?.rules[0]?.id).toBe("deny-delete");
    expect(new RuleStore(db).active(scope)[0]?.policy?.rules[0]?.enabled).toBe(false);
    expect(db.query("SELECT enabled FROM webhooks").get()).toEqual({ enabled: 0 });
    expect(bundle.project.settings.git_remote_url).toBe("https://github.com/acme/app.git");

    // Secrets entered on this installation after the first import survive a re-import of the
    // same bundle, which must only refresh what the bundle carries.
    db.query("UPDATE jobs SET environment=? WHERE name=?").run(
      JSON.stringify([
        { name: "REGION", value: "eu-west-1", secret: false },
        { name: "BUILD_TOKEN", value: encryptSecret("typed-build"), secret: true },
      ]),
      "nightly-transfer",
    );
    db.query("UPDATE jobs SET env_vars=? WHERE name=?").run(
      JSON.stringify({
        LOG_LEVEL: "debug",
        DEPLOY_TOKEN: "project/deploy-token",
        API_TOKEN: "typed",
      }),
      "deploy-transfer",
    );
    db.query("UPDATE tasks SET title='Newer here', updated_at=updated_at+100 WHERE id=?").run(
      open.id,
    );
    const refused = await req(app, "POST", "/import", bundle);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toContain("2 task(s) (1 changed here more recently)");
    expect(
      db.query<{ title: string }, [string]>("SELECT title FROM tasks WHERE id=?").get(open.id),
    ).toEqual({ title: "Newer here" });
    const again = await req(app, "POST", "/import?overwrite=true", bundle);
    expect(again.status).toBe(200);
    expect((await again.json()).counts.tasks).toBe(0);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tasks").get()?.n).toBe(2);
    expect(jobRow("deploy-transfer")?.env_vars).toBe(
      JSON.stringify({
        LOG_LEVEL: "debug",
        DEPLOY_TOKEN: "project/deploy-token",
        API_TOKEN: "typed",
      }),
    );
    const environment = JSON.parse(jobRow("nightly-transfer")?.environment ?? "[]") as Array<{
      name: string;
      secret: boolean;
      value: string | null;
    }>;
    expect(environment.map((entry) => entry.name).sort()).toEqual(["BUILD_TOKEN", "REGION"]);
    const typed = environment.find((entry) => entry.name === "BUILD_TOKEN");
    expect(typed?.secret).toBe(true);
    expect(decryptSecret(typed?.value ?? "")).toBe("typed-build");
  });
});
