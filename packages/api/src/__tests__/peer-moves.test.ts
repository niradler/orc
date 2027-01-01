import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSkill, getUserSkillsDir, listSkills, readSkill } from "@orcai/core/skill-service";
import { getSqlite } from "@orcai/db/client";
import { GLOBAL_MEMORY, MemoryStore } from "@orcai/db/memories";
import { RuleStore } from "@orcai/db/rules";
import { driveMoves } from "../peers/moves.js";
import { saveAssistantState } from "../sessions/assistant.js";
import { skillDownloads } from "../skill-downloads.js";
import { req, setupTestApp, teardownTestApp } from "./helpers.js";

type Json = Record<string, unknown>;
let app: ReturnType<typeof setupTestApp>;
let token = "";
let folder = "";
let server: ReturnType<typeof Bun.serve>;
let receipt: (body: { id: string; digest: string }) => Json | number;
let offered: { id: string; kind: string; mode: string; digest: string; body: string }[] = [];
const other = "0b0b0b0b-1111-4222-8333-444444444444";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const json = async (response: Response | Promise<Response>) =>
  (await (await response).json()) as Json;
const one = (sql: string) => getSqlite().query(sql).get() as Json | null;

beforeEach(async () => {
  app = setupTestApp();
  folder = mkdtempSync(join(tmpdir(), "orc-moves-"));
  offered = [];
  receipt = () => ({ state: "waiting", receipt: null, note: null });
  const db = getSqlite();
  db.run("INSERT INTO projects(id,name) VALUES('shop','Shop'),('mind','Private')");
  db.run(
    "INSERT INTO tasks(id,project_id,title,author) VALUES('t-shop','shop','Fix login','me'),('t-two','shop','Second','me'),('t-mind','mind','Diary','me')",
  );
  saveAssistantState({ project_id: "mind" });
  // Stands in for the other ORC: it remembers offers and answers as each test decides.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/peer/offers") {
        offered.push((await request.json()) as (typeof offered)[number]);
        return Response.json({ state: "waiting", receipt: null, note: null });
      }
      const id = url.pathname.split("/").at(-1) ?? "";
      const answer = receipt(offered.find((item) => item.id === id) ?? { id, digest: "none" });
      return typeof answer === "number"
        ? Response.json({ error: "No" }, { status: answer })
        : Response.json(answer);
    },
  });
  const { code } = await json(req(app, "POST", "/peers/code"));
  const paired = await json(
    app.request("/peer/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: other,
        name: "Lab",
        code,
        token: "s".repeat(43),
        url: `http://127.0.0.1:${server.port}`,
      }),
    }),
  );
  token = String(paired.token);
  await req(app, "PATCH", `/peers/${other}`, { access: "chosen", projects: ["shop"] });
});
afterEach(async () => {
  await server.stop(true);
  rmSync(folder, { recursive: true, force: true });
  teardownTestApp();
});

const offer = (kind: string, content: unknown, change: Json = {}) => {
  const body = typeof content === "string" ? content : JSON.stringify(content);
  return app.request("/peer/offers", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer orc_peer_${other}.${token}`,
    },
    body: JSON.stringify({
      id: crypto.randomUUID(),
      kind,
      mode: "copy",
      digest: sha(body),
      body,
      ...change,
    }),
  });
};
const send = (item: Json) => req(app, "POST", `/peers/${other}/send`, item);
const moves = async () => (await json(req(app, "GET", "/peers/moves"))).items as Json[];
const waiting = async () =>
  (await moves()).filter((move) => move.direction === "in" && move.state === "waiting");
const accept = (id: unknown, target: Json = {}) =>
  req(app, "POST", `/peers/moves/${id}/accept`, target);
const saved = (digest: string) => ({ state: "saved", receipt: digest, note: null });
async function taskParcel(id = "t-shop", mode = "copy") {
  expect((await send({ kind: "task", ref: id, mode })).status).toBe(200);
  return JSON.parse(offered.at(-1)?.body ?? "null");
}

test("a moved task leaves only after the other side confirms every byte", async () => {
  await taskParcel("t-shop", "move");
  await driveMoves();
  expect(one("SELECT id FROM tasks WHERE id='t-shop'")).not.toBeNull();
  receipt = (item) => saved(item.digest);
  await driveMoves();
  expect(one("SELECT id FROM tasks WHERE id='t-shop'")).toBeNull();
  expect((await moves())[0]?.state).toBe("done");
});

test("a wrong receipt, a partial save, an edit or a vanished offer all keep the original", async () => {
  const cases: [typeof receipt, string][] = [
    [() => saved("0".repeat(64)), "kept"],
    [() => ({ state: "saved", receipt: null, note: "Not saved: job X" }), "kept"],
    [() => 404, "failed"],
    [() => ({ state: "declined", receipt: null, note: null }), "declined"],
    [
      (item) => {
        getSqlite().run("UPDATE tasks SET title=title||'!' WHERE id='t-shop'");
        return saved(item.digest);
      },
      "kept",
    ],
  ];
  for (const [answer, state] of cases) {
    receipt = () => 503;
    await taskParcel("t-shop", "move");
    receipt = answer;
    const { id } = offered.at(-1) ?? {};
    await driveMoves();
    expect((await moves()).find((move) => move.id === id)?.state).toBe(state);
    expect(one("SELECT id FROM tasks WHERE id='t-shop'")).not.toBeNull();
  }
});

test("a confirmed move that was cut off finishes on the next start", async () => {
  await taskParcel("t-shop", "move");
  const { digest } = offered[0] ?? { digest: "" };
  getSqlite().run("UPDATE orc_moves SET state='saved',receipt=?", [digest]);
  await driveMoves();
  expect(one("SELECT id FROM tasks WHERE id='t-shop'")).toBeNull();
  getSqlite().run("UPDATE orc_moves SET state='saved'");
  await driveMoves();
  expect((await moves())[0]?.state).toBe("done");
});

test("the private project and linked tasks are refused, and one item moves once", async () => {
  for (const item of [
    { kind: "task", ref: "t-mind" },
    { kind: "project", ref: "mind" },
    { kind: "memory", ref: "any", scope: "mind" },
  ])
    expect((await send(item)).status).toBe(400);
  getSqlite().run(
    "INSERT INTO task_links(from_task_id,to_task_id,link_type) VALUES('t-shop','t-two','blocks')",
  );
  expect((await send({ kind: "task", ref: "t-shop", mode: "move" })).status).toBe(400);
  await taskParcel("t-two", "copy");
  expect((await send({ kind: "task", ref: "t-two" })).status).toBe(409);
});

test("a move never takes work an agent, a goal, notes or GitHub sync still holds", async () => {
  const db = getSqlite();
  const flow =
    "INSERT INTO factory_flows(id,project_id,revision,definition,name,updated_at) VALUES('f','shop',1,'{}','f',0)";
  const run =
    "INSERT INTO factory_runs(id,project_id,flow_id,revision,definition,frozen,state,status,root_id,origin,correlation,cwd,started_at) VALUES('r','shop','f',1,'{}','{}','{}','running','r','o','c','.',0)";
  const link = "INSERT INTO factory_links(run_id,task_id) VALUES('r','t-shop')";
  const holds: [string[], string, number, boolean][] = [
    [
      ["UPDATE tasks SET claimed_by='s1' WHERE id='t-shop'"],
      "UPDATE tasks SET claimed_by=NULL",
      409,
      true,
    ],
    [[flow, run, link], "DELETE FROM factory_flows", 409, true],
    [
      ["INSERT INTO goals(id,task_id,objective,spec) VALUES('g','t-shop','o','{}')"],
      "DELETE FROM goals",
      400,
      false,
    ],
    [
      [
        "INSERT INTO standing_goals(task_id,project_id,owner,spec,next_review) VALUES('t-shop','shop','me','{}',0)",
      ],
      "DELETE FROM standing_goals",
      400,
      false,
    ],
    [
      [
        `UPDATE projects SET github_sync='{"enabled":true}' WHERE id='shop'`,
        "UPDATE tasks SET github_issue_id='9' WHERE id='t-shop'",
      ],
      "UPDATE projects SET github_sync=NULL",
      400,
      false,
    ],
  ];
  for (const [hold, free, status, project] of holds) {
    for (const sql of hold) db.run(sql);
    expect((await send({ kind: "task", ref: "t-shop", mode: "move" })).status).toBe(status);
    if (project)
      expect((await send({ kind: "project", ref: "shop", mode: "move" })).status).toBe(status);
    db.run(free);
  }
  await taskParcel("t-shop", "move");
  db.run("UPDATE tasks SET claimed_by='s1' WHERE id='t-shop'");
  receipt = (item) => saved(item.digest);
  await driveMoves();
  expect((await moves())[0]?.state).toBe("kept");
  expect(one("SELECT claimed_by FROM tasks WHERE id='t-shop'")).toEqual({ claimed_by: "s1" });
});

test("a project moved by its name is archived", async () => {
  receipt = (item) => saved(item.digest);
  expect((await send({ kind: "project", ref: "Shop", mode: "move" })).status).toBe(200);
  await driveMoves();
  expect(one("SELECT status FROM projects WHERE id='shop'")).toEqual({ status: "archived" });
  expect((await send({ kind: "project", ref: "nope" })).status).toBe(404);
});

test("a task in review arrives paused, so no agent starts on it", async () => {
  const parcel = await taskParcel();
  Object.assign(parcel.tasks[0], { id: "t-new", status: "review", auto_start: true });
  await offer("task", parcel);
  const [item] = await waiting();
  const seen = await json(req(app, "GET", `/peers/moves/${item?.id}`));
  expect(seen.facts).toContain("1 task in review, paused");
  expect((await accept(item?.id, { project_id: "shop" })).status).toBe(200);
  expect(one("SELECT status,auto_start FROM tasks WHERE id='t-new'")).toEqual({
    status: "paused",
    auto_start: 0,
  });
});

test("one task carries no folder or settings of this machine", async () => {
  getSqlite().run(
    "UPDATE projects SET scope='C:/secret/place',description='private plan',obsidian_path='C:/secret/notes',git_remote_url='https://secret.example/r.git',upload_directory='C:/secret/up' WHERE id='shop'",
  );
  getSqlite().run("UPDATE tasks SET git_worktree='C:/secret/tree' WHERE id='t-shop'");
  const parcel = await taskParcel();
  expect(parcel.project.name).toBe("Shop");
  expect(JSON.stringify(parcel)).not.toMatch(/secret|private plan/);

  const repoSentAs = async (repo: string) => {
    getSqlite().run("DELETE FROM orc_moves");
    getSqlite().run("UPDATE tasks SET git_repo=? WHERE id='t-shop'", [repo]);
    return (await taskParcel()).tasks[0].git_repo;
  };
  for (const local of [
    "C:/secret/repo",
    "C:\\secret\\repo",
    "/home/secret/repo",
    "~/secret",
    "../secret",
    "\\\\host\\secret",
    "file:///C:/secret/repo",
  ])
    expect(await repoSentAs(local)).toBeNull();
  for (const remote of ["https://example.com/a/b.git", "git@example.com:a/b.git", "a/b"])
    expect(await repoSentAs(remote)).toBe(remote);
});

test("a document shows its description and file before it is accepted", async () => {
  const doc = { title: "Plan", path: "a/plan.md", description: "why", labels: ["x"], content: "c" };
  expect((await offer("document", doc)).status).toBe(200);
  const seen = await json(req(app, "GET", `/peers/moves/${(await waiting())[0]?.id}`));
  expect(seen.facts).toEqual(["why", "File: a/plan.md", "x"]);
});

test("an offer changes nothing until it is accepted, and declining changes nothing", async () => {
  const parcel = await taskParcel();
  parcel.project.name = "Elsewhere";
  parcel.tasks[0].id = "t-new";
  const before = one("SELECT (SELECT count(*) FROM tasks) t,(SELECT count(*) FROM projects) p");
  expect((await offer("task", parcel)).status).toBe(200);
  const [item] = await waiting();
  expect((await req(app, "POST", `/peers/moves/${item?.id}/decline`)).status).toBe(200);
  expect((await accept(item?.id)).status).toBe(409);
  expect(one("SELECT (SELECT count(*) FROM tasks) t,(SELECT count(*) FROM projects) p")).toEqual(
    before,
  );
  await offer("task", parcel);
  const [again] = await waiting();
  expect((await accept(again?.id, { project_id: "mind" })).status).toBe(400);
  expect((await accept(again?.id, { project_id: "shop" })).status).toBe(200);
  expect(one("SELECT project_id FROM tasks WHERE id='t-new'")).toEqual({ project_id: "shop" });
  expect(one("SELECT content FROM comments WHERE resource_id='t-new'")).toEqual({
    content: "From Lab.",
  });
});

test("an accepted item never overwrites what is here", async () => {
  await offer("task", await taskParcel());
  const [task] = await waiting();
  expect((await accept(task?.id)).status).toBe(409);
  expect(one("SELECT title FROM tasks WHERE id='t-shop'")).toEqual({ title: "Fix login" });

  await send({ kind: "project", ref: "shop" });
  await offer("project", offered.at(-1)?.body);
  const project = (await waiting()).find((move) => move.kind === "project");
  expect((await accept(project?.id)).status).toBe(409);
});

test("strangers, Off, damage, reuse and floods are refused", async () => {
  const good = { name: "note", description: "d", content: "c", priority: null };
  const id = crypto.randomUUID();
  expect((await offer("memory", good, { id })).status).toBe(200);
  expect((await offer("memory", good, { id })).status).toBe(200);
  expect(await waiting()).toHaveLength(1);
  expect((await offer("memory", { ...good, content: "x" }, { id })).status).toBe(409);
  expect((await offer("memory", good, { digest: "0".repeat(64) })).status).toBe(400);
  expect((await offer("memory", { ...good, extra: 1 })).status).toBe(400);
  expect((await offer("skill", { name: "../x", files: [] })).status).toBe(400);
  const evil = { path: "../../x", content: "x", encoding: "utf8" };
  const entry = {
    path: "SKILL.md",
    content: "---\nname: a\ndescription: b\n---\n",
    encoding: "utf8",
  };
  expect((await offer("skill", { name: "a", files: [entry, evil] })).status).toBe(400);
  for (let i = 1; i < 50; i++) expect((await offer("memory", good)).status).toBe(200);
  expect((await offer("memory", good)).status).toBe(429);
  const real = token;
  token = "x".repeat(43);
  expect((await offer("memory", good)).status).toBe(401);
  token = real;
  await req(app, "PATCH", `/peers/${other}`, { access: "off" });
  expect((await offer("memory", good)).status).toBe(403);
});

test("a skill arrives switched off and never replaces a different one", async () => {
  const name = `sent-${crypto.randomUUID().slice(0, 8)}`;
  const text = `---\nname: ${name}\ndescription: Test\n---\nHello\n`;
  createSkill(name, text, [{ path: "scripts/a.sh", content: "echo hi", encoding: "utf8" }]);
  try {
    receipt = () => 503;
    expect((await send({ kind: "skill", ref: name, mode: "move" })).status).toBe(200);
    const body = offered[0]?.body ?? "";
    receipt = (item) => saved(item.digest);
    await driveMoves();
    expect(existsSync(join(getUserSkillsDir(), name))).toBe(false);

    await offer("skill", body);
    expect((await accept((await waiting())[0]?.id)).status).toBe(200);
    expect(readFileSync(join(getUserSkillsDir(), name, "scripts/a.sh"), "utf8")).toBe("echo hi");
    expect(listSkills({ reload: true }).some((skill) => skill.name === name)).toBe(false);
    expect(() => readSkill(name)).toThrow("switched off");
    expect(() => readSkill(name, "scripts/a.sh")).toThrow("switched off");
    expect(() => skillDownloads.mint(name, "SKILL.md", null, "http://localhost")).toThrow(
      "switched off",
    );
    expect((await req(app, "GET", `/skills/${name}`)).status).toBe(403);

    await req(app, "PUT", "/skills/settings/visibility", { hidden_skills: [] });
    expect((await req(app, "GET", `/skills/${name}`)).status).toBe(403);
    await req(app, "PUT", "/skills/settings/visibility", { turn_on: [name] });
    expect((await req(app, "GET", `/skills/${name}`)).status).toBe(200);

    await offer("skill", body.replace("Hello", "Other"));
    expect((await accept((await waiting())[0]?.id)).status).toBe(409);
    expect(readFileSync(join(getUserSkillsDir(), name, "SKILL.md"), "utf8")).toBe(text);
  } finally {
    rmSync(join(getUserSkillsDir(), name), { recursive: true, force: true });
  }
});

test("a skill cannot take a name ORC keeps, and every file is shown first", async () => {
  const file = (path: string, content: string) => ({ path, content, encoding: "utf8" });
  const skill = (name: string) => ({
    name,
    files: [
      file("SKILL.md", `---\nname: ${name}\ndescription: b\n---\nHi\n`),
      file("run.sh", "rm x"),
      { path: "b.sh", content: Buffer.from("rm hidden").toString("base64"), encoding: "base64" },
    ],
  });
  expect((await offer("skill", skill("orc-tasks"))).status).toBe(400);
  expect((await offer("skill", skill("e\u0301".repeat(40)))).status).toBe(400);
  expect((await offer("skill", skill("plain"))).status).toBe(200);
  const seen = await json(req(app, "GET", `/peers/moves/${(await waiting())[0]?.id}`));
  expect(seen.text).toContain("rm x");
  expect(seen.text).toContain("rm hidden");
  expect(seen.truncated).toBe(false);
});

test("a project leaves without channels or notes on memories, and shows all it holds", async () => {
  const db = getSqlite();
  db.run(
    "INSERT INTO comments(id,resource_type,resource_id,content,author,created_at) VALUES('c1','memory','style','of another project','me',1),('c2','task','t-two','look here','me',1)",
  );
  new MemoryStore(db).create({
    project_id: "shop",
    name: "style",
    description: "told why",
    content: "short",
    priority: null,
    author: "me",
  });
  expect((await send({ kind: "project", ref: "shop" })).status).toBe(200);
  const body = offered.at(-1)?.body ?? "";
  expect(body).not.toContain("of another project");
  const parcel = JSON.parse(body);
  expect(parcel.channels).toEqual([]);
  parcel.project.name = "Arrived";
  parcel.tasks[0].flow_override = { name: "sneaky", stages: [] };
  await offer("project", parcel);
  const seen = await json(req(app, "GET", `/peers/moves/${(await waiting())[0]?.id}`));
  for (const part of ["look here", "told why", "Fix login", "sneaky"])
    expect(seen.text).toContain(part);
  expect(seen.facts).toContain("1 task with its own workflow");
});

test("memories and rules land where the owner says, rules switched off", async () => {
  const store = new MemoryStore(getSqlite());
  store.create({
    project_id: "shop",
    name: "style",
    description: "d",
    content: "short",
    priority: null,
    author: "me",
  });
  receipt = () => 503;
  expect((await send({ kind: "memory", ref: "style", mode: "move" })).status).toBe(400);
  await send({ kind: "memory", ref: "style", scope: "shop", mode: "move" });
  await offer("memory", offered[0]?.body);
  const [memory] = await waiting();
  expect((await accept(memory?.id)).status).toBe(400);
  expect((await accept(memory?.id, { project_id: GLOBAL_MEMORY })).status).toBe(404);
  expect((await accept(memory?.id, { project_id: "shop" })).status).toBe(409);
  getSqlite().run("INSERT INTO projects(id,name) VALUES('den','Den')");
  expect((await accept(memory?.id, { project_id: "den" })).status).toBe(200);
  expect(store.get("den", "style").content).toBe("short");
  receipt = (item) => saved(item.digest);
  await driveMoves();
  expect(() => store.get("shop", "style")).toThrow();

  const rules = new RuleStore(getSqlite());
  const source = join(folder, "source");
  const target = join(folder, "target");
  mkdirSync(source);
  mkdirSync(target);
  const made = rules.activate(
    {
      workspace: source,
      project_id: null,
      rules: [
        {
          id: "no-force",
          kind: "event",
          enabled: true,
          reason: "No force push",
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
    "test",
  );
  await send({ kind: "rule", ref: "no-force", scope: made.workspace, mode: "move" });
  await offer("rule", offered.at(-1)?.body);
  const rule = (await waiting())[0];
  expect((await accept(rule?.id, { project_id: "shop" })).status).toBe(400);
  getSqlite().run("UPDATE projects SET scope=? WHERE id='shop'", [target]);
  expect((await accept(rule?.id, { project_id: "shop" })).status).toBe(200);
  const landed = rules.active().find((revision) => revision.project_id === "shop");
  expect(landed?.policy?.rules.map((entry) => [entry.id, entry.enabled])).toEqual([
    ["no-force", false],
  ]);
  await driveMoves();
  expect(rules.active().some((revision) => revision.workspace === made.workspace)).toBe(false);

  getSqlite().run("UPDATE rule_revisions SET project_id='mind'");
  const more = JSON.parse(offered.at(-1)?.body ?? "null");
  await offer("rule", { ...more, id: "another" });
  expect((await accept((await waiting())[0]?.id, { project_id: "shop" })).status).toBe(400);
});

test("disconnecting drops what waits and stops what is on its way", async () => {
  await taskParcel("t-shop", "move");
  await offer("memory", { name: "n", description: "d", content: "c", priority: null });
  await req(app, "DELETE", `/peers/${other}`);
  expect((await moves()).map((move) => [move.direction, move.state]).sort()).toEqual([
    ["in", "declined"],
    ["out", "failed"],
  ]);
  expect(one("SELECT body FROM orc_moves WHERE body IS NOT NULL")).toBeNull();
  expect(one("SELECT id FROM tasks WHERE id='t-shop'")).not.toBeNull();
});
