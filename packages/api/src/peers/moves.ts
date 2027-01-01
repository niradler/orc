import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { skillVisibility, updateGlobalConfig } from "@orcai/core/config";
import {
  ConflictError,
  NotFoundError,
  TooManyRequestsError,
  ValidationError,
} from "@orcai/core/errors";
import { ulid } from "@orcai/core/ids";
import { createLogger } from "@orcai/core/logger";
import {
  MAX_PARCEL_CHARS,
  type Move,
  type MoveAcceptSchema,
  MoveSchema,
  type OfferSchema,
  OfferStateSchema,
  type Peer,
  type SendItemSchema,
} from "@orcai/core/peers";
import { type ProjectBundle, ProjectBundleSchema } from "@orcai/core/project-bundle";
import { EventRuleSchema, type RulePolicy } from "@orcai/core/rule-types";
import { encodeSkillFile, prepareSkillFiles } from "@orcai/core/skill-files";
import { readOrcSkillBundle } from "@orcai/core/skill-local-import";
import {
  createSkill,
  deleteSkill,
  isRetiredSkillName,
  listSkills,
  validateSkillName,
} from "@orcai/core/skill-service";
import { getDb, getSqlite } from "@orcai/db/client";
import { GLOBAL_MEMORY, MemoryStore } from "@orcai/db/memories";
import { exportProject, exportTask, importBundle } from "@orcai/db/project-transfer";
import { RuleStore } from "@orcai/db/rules";
import { jobs } from "@orcai/db/schema";
import { getKnowledgeService, type KnowledgeService } from "@orcai/knowledge";
import { syncJob } from "@orcai/runner/scheduler";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { withKbJobHooks } from "../kb-jobs.js";
import { findPeer, isPrivateProject, record, refusePassOn } from "./access.js";
import { PeerRefused, peerJson } from "./links.js";

const logger = createLogger("api:moves");
const DRIVE_MS = 30_000;
const KEEP_SECONDS = 90 * 24 * 3600;
const MAX_WAITING = 50;
const MAX_WAITING_CHARS = 64_000_000;
const KB = { source: "ui" as const, actor: { name: "Connect" } };

const SkillParcel = z
  .object({
    name: z.string().max(64),
    files: z
      .array(
        z
          .object({ path: z.string(), content: z.string(), encoding: z.enum(["utf8", "base64"]) })
          .strict(),
      )
      .max(513),
  })
  .strict();
const MemoryParcel = z
  .object({
    name: z.string(),
    description: z.string(),
    content: z.string(),
    priority: z.number().int().nullable(),
  })
  .strict();
const DocumentParcel = z
  .object({
    title: z.string(),
    path: z.string().nullable(),
    description: z.string(),
    labels: z.array(z.string()),
    content: z.string(),
  })
  .strict();

type Kind = Move["kind"];
type Mode = Move["mode"];
type Ref = { id: string; scope: string | null };
type Row = {
  dir: "in" | "out";
  id: string;
  peer: string;
  peer_name: string;
  kind: Kind;
  ref: string | null;
  title: string;
  mode: Mode;
  digest: string;
  body: string | null;
  state: Move["state"];
  receipt: string | null;
  note: string | null;
  created: number;
  updated: number;
};

const now = () => Math.floor(Date.now() / 1000);
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500);
const knowledge = async () => withKbJobHooks(await getKnowledgeService());

function readRow(dir: Row["dir"], id: string): Row {
  const row = getSqlite()
    .query<Row, [string, string]>("SELECT * FROM orc_moves WHERE dir=? AND id=?")
    .get(dir, id);
  if (!row) throw new NotFoundError("Sent item", id);
  return row;
}
function insert(row: Omit<Row, "receipt" | "note" | "created" | "updated">) {
  getSqlite().run(
    "INSERT INTO orc_moves(dir,id,peer,peer_name,kind,ref,title,mode,digest,body,state,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    [
      row.dir,
      row.id,
      row.peer,
      row.peer_name,
      row.kind,
      row.ref,
      row.title,
      row.mode,
      row.digest,
      row.body,
      row.state,
      now(),
      now(),
    ],
  );
}
/** Changes a row only from the state it was read in, so two writers cannot both win. */
function advance(
  row: Row,
  state: Move["state"],
  note: string | null = null,
  receipt = row.receipt,
): boolean {
  const body = state === "queued" ? row.body : null;
  return (
    getSqlite().run(
      "UPDATE orc_moves SET state=?,note=?,receipt=?,body=?,updated=? WHERE dir=? AND id=? AND state=?",
      [state, note, receipt, body, now(), row.dir, row.id, row.state],
    ).changes === 1
  );
}
const waitingInside = (row: Row) => row.dir === "in" && row.state === "waiting";
const toMove = (row: Row): Move =>
  MoveSchema.parse({
    id: row.id,
    direction: row.dir,
    peer: { id: row.peer, name: row.peer_name },
    kind: row.kind,
    title: row.title,
    mode: row.mode,
    state: row.state,
    note: row.note,
    created_at: row.created,
    updated_at: row.updated,
  });

export function listMoves(): Move[] {
  return getSqlite()
    .query<Row, []>(
      "SELECT dir,id,peer,peer_name,kind,NULL AS ref,title,mode,digest,NULL AS body,state,receipt,note,created,updated FROM orc_moves ORDER BY (state IN ('waiting','queued')) DESC, updated DESC LIMIT 200",
    )
    .all()
    .map(toMove);
}

type Parcel = { kind: Kind; title: string; facts: string[]; text: string; project: string | null };

/** Everything a person should read before accepting, in full. */
const details = (value: unknown) =>
  JSON.stringify(value, (_key, part) => (part === null ? undefined : part), 2);
const bundleText = ({ project, tasks, comments, memories, ...rest }: ProjectBundle) => {
  const more = {
    jobs: rest.jobs,
    webhooks: rest.webhooks,
    flows: rest.flows,
    rules: rest.rules,
    "task details": tasks.map(({ title: _title, body: _body, ...task }) => task),
  };
  return [
    ...tasks.map((task) => `${task.title}\n${task.body ?? ""}`.trim()),
    ...comments.map((comment) => `Comment by ${comment.author}\n${comment.content}`),
    ...memories.map((one) => `${one.name}\n${one.description}\n${one.content}`),
    ...Object.entries(more)
      .filter(([, list]) => list.length)
      .map(([name, list]) => `${name}\n${details(list)}`),
    `project\n${details(project)}`,
  ].join("\n\n");
};
/** Channels are this ORC's own, and notes on memories are not tied to one project. */
const withoutShared = (bundle: ProjectBundle): ProjectBundle => ({
  ...bundle,
  channels: [],
  comments: bundle.comments.filter((comment) => comment.resource_type !== "memory"),
  needs_reentry: bundle.needs_reentry.filter((need) => need.kind !== "channel"),
});

/** Checks a body against its kind and describes it for a person. */
function inspect(kind: Kind, body: string): Parcel {
  try {
    return describe(kind, body);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    throw new ValidationError("This item has a shape this ORC does not know. Update both ORCs.");
  }
}
function describe(kind: Kind, body: string): Parcel {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new ValidationError("This item cannot be read.");
  }
  const clean = (title: string) =>
    title
      .replace(/\p{C}+/gu, " ")
      .trim()
      .slice(0, 200) || "Untitled";
  const plain = { project: null, kind };
  if (kind === "task" || kind === "project" || kind === "memories") {
    const bundle = withoutShared(ProjectBundleSchema.parse(raw));
    if (!bundle.project || (bundle.kind === "task") !== (kind === "task"))
      throw new ValidationError("This item is not what it says it is.");
    const count = (n: number, one: string, many = `${one}s`) =>
      n ? [`${n} ${n === 1 ? one : many}`] : [];
    return {
      kind,
      project: bundle.project.name,
      title: clean(kind === "task" ? (bundle.tasks[0]?.title ?? "") : bundle.project.name),
      facts: [
        ...(kind === "project" ? count(bundle.tasks.length, "task") : []),
        ...count(
          bundle.tasks.filter((task) => task.status === "review").length,
          "task in review, paused",
          "tasks in review, paused",
        ),
        ...count(bundle.comments.length, "comment"),
        ...count(bundle.jobs.length, "job, switched off", "jobs, switched off"),
        ...count(bundle.rules.length, "rule set, switched off", "rule sets, switched off"),
        ...count(bundle.flows.length, "workflow"),
        ...count(
          bundle.tasks.filter((task) => task.flow_override != null).length,
          "task with its own workflow",
          "tasks with their own workflow",
        ),
        ...count(bundle.memories.length, "memory, to review", "memories, to review"),
        ...count(bundle.needs_reentry.length, "secret to enter again", "secrets to enter again"),
        ...(kind !== "memories" && bundle.project.settings.scope
          ? [`Folder: ${bundle.project.settings.scope}`]
          : []),
      ],
      text: bundleText(bundle),
    };
  }
  if (kind === "skill") {
    const skill = SkillParcel.parse(raw);
    validateSkillName(skill.name);
    if (isRetiredSkillName(skill.name))
      throw new ValidationError("ORC keeps this skill name for itself.");
    const entry = skill.files.find((file) => file.path === "SKILL.md");
    if (entry?.encoding !== "utf8") throw new ValidationError("The skill has no SKILL.md.");
    const rest = skill.files.filter((file) => file !== entry);
    prepareSkillFiles(rest, entry.content);
    return {
      ...plain,
      title: skill.name,
      facts: ["Arrives switched off", ...rest.map((file) => file.path)],
      text: [
        entry.content,
        ...rest.map((file) => {
          const real = encodeSkillFile(Buffer.from(file.content, file.encoding));
          return `${file.path}\n${real.encoding === "utf8" ? real.content : "(not text, cannot be shown)"}`;
        }),
      ].join("\n\n"),
    };
  }
  if (kind === "rule") {
    const rule = EventRuleSchema.parse(raw);
    return {
      ...plain,
      title: clean(rule.reason),
      facts: ["Arrives switched off"],
      text: JSON.stringify(rule, null, 2),
    };
  }
  if (kind === "memory") {
    const memory = MemoryParcel.parse(raw);
    return {
      ...plain,
      title: clean(memory.name),
      facts: [memory.description, `Priority: ${memory.priority}`],
      text: memory.content,
    };
  }
  const doc = DocumentParcel.parse(raw);
  return {
    ...plain,
    title: clean(doc.title),
    facts: [
      ...(doc.description ? [doc.description] : []),
      ...(doc.path ? [`File: ${doc.path}`] : []),
      ...doc.labels,
    ],
    text: doc.content,
  };
}

const privateError = () => new ValidationError("Your private assistant's project is never shared.");
const findRule = (ref: Ref) =>
  new RuleStore(getSqlite()).active().find((revision) => revision.workspace === ref.scope);

const REMOTE_REPO = /^(?:(?:https?|ssh|git):\/\/|[\w.-]+@[\w.-]+:|[\w-][\w.-]*\/[\w.-]+$)/i;

/** One task names its project, but not the folders and settings of this machine. */
function keepPlacePrivate(bundle: ProjectBundle): void {
  if (bundle.project)
    bundle.project = {
      ...bundle.project,
      description: null,
      status: "active",
      settings: {
        scope: null,
        git_remote_url: null,
        tags: null,
        obsidian_path: null,
        max_workers: null,
        upload_directory: null,
      },
    };
  for (const task of bundle.tasks) {
    task.git_worktree = null;
    if (!REMOTE_REPO.test(task.git_repo ?? "")) task.git_repo = null;
  }
}

/** The item as it is right now. The same content always gives the same text. */
function pack(kind: Kind, ref: Ref, mode: Mode, kb: KnowledgeService | null): string {
  const db = getSqlite();
  if (kind === "task" || kind === "project") {
    const bundle = kind === "task" ? exportTask(db, ref.id) : exportProject(db, ref.id);
    const owner = db
      .query<{ id: string }, [string]>("SELECT id FROM projects WHERE name=?")
      .get(bundle.project?.name ?? "");
    if (!owner || isPrivateProject(owner.id)) throw privateError();
    if (mode === "move" && kind === "task" && bundle.links.length)
      throw new ValidationError(
        "This task is linked to other tasks. Send a copy, or move the whole project.",
      );
    if (mode === "move") requireMovable(kind, ref.id);
    if (kind === "task") keepPlacePrivate(bundle);
    return JSON.stringify({ ...withoutShared(bundle), exported_at: "" });
  }
  if (kind === "skill") {
    const skill = listSkills({ reload: true, include_hidden: true }).find(
      (one) => one.name === ref.id,
    );
    if (!skill) throw new NotFoundError("Skill", ref.id);
    if (skill.source !== "user") throw new ValidationError("Only your own skills can be sent.");
    const files = [...readOrcSkillBundle(skill)]
      .map(([path, bytes]) => ({ path, ...encodeSkillFile(bytes) }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    return JSON.stringify({ name: skill.name, files });
  }
  if (kind === "rule") {
    const revision = findRule(ref);
    if (revision?.project_id && isPrivateProject(revision.project_id)) throw privateError();
    const rule = revision?.policy?.rules.find((one) => one.id === ref.id);
    if (!rule) throw new NotFoundError("Rule", ref.id);
    if (rule.target.type === "job")
      throw new ValidationError("This rule starts a job here. Send the project instead.");
    return JSON.stringify(rule);
  }
  if (kind === "memory") {
    const scope = ref.scope ?? GLOBAL_MEMORY;
    if (isPrivateProject(scope)) throw privateError();
    if (mode === "move" && scope === GLOBAL_MEMORY)
      throw new ValidationError("A global memory can only be copied.");
    const memory = new MemoryStore(db).get(scope, ref.id);
    const { name, description, content, priority } = memory;
    return JSON.stringify({ name, description, content, priority });
  }
  if (kind !== "document" || !kb) throw new ValidationError("This cannot be sent.");
  const doc = kb.getDocument(KB, ref.id, { record: false });
  const owner = kb.listKbs(KB, "all").find((one) => one.id === doc.kb_id);
  if (!owner || (owner.project_id && isPrivateProject(owner.project_id))) throw privateError();
  if (mode === "move" && doc.origin !== "authored")
    throw new ValidationError("Only its text is sent, so send a copy of an uploaded document.");
  return JSON.stringify({
    title: doc.title,
    path: doc.origin === "authored" ? doc.path : null,
    description: doc.description,
    labels: doc.labels,
    content: doc.content,
  });
}

function requireMovable(kind: Kind, id: string) {
  const db = getSqlite();
  const busy = db
    .query(
      `SELECT 1 FROM tasks t WHERE ${kind === "task" ? "t.id" : "t.project_id"}=? AND (t.claimed_by IS NOT NULL
        OR EXISTS (SELECT 1 FROM flow_runs f WHERE f.task_id=t.id AND f.status='running')
        OR EXISTS (SELECT 1 FROM factory_runs r LEFT JOIN factory_links l ON l.run_id=r.id
          WHERE r.status='running' AND (l.task_id=t.id OR r.task_id=t.id)))`,
    )
    .get(id);
  const running =
    kind === "project" &&
    db.query("SELECT 1 FROM factory_runs WHERE project_id=? AND status='running'").get(id);
  if (busy || running)
    throw new ConflictError("An agent is working on it. Wait for it to finish, or send a copy.");
  if (kind !== "task") return;
  const tied = db
    .query(
      `SELECT 1 FROM standing_goals WHERE task_id=?1 UNION ALL SELECT 1 FROM goals WHERE task_id=?1
       UNION ALL SELECT 1 FROM task_attachments WHERE task_id=?1`,
    )
    .get(id);
  if (tied)
    throw new ValidationError("It has a goal or notes that would stay behind. Send a copy.");
  const synced = db
    .query(
      `SELECT 1 FROM tasks t JOIN projects p ON p.id=t.project_id
       WHERE t.id=? AND t.github_issue_id IS NOT NULL AND json_extract(p.github_sync,'$.enabled')=1`,
    )
    .get(id);
  if (synced) throw new ValidationError("GitHub sync would bring this task back. Send a copy.");
}

/** A project can be named by its name; removing the original later needs its id. */
function projectId(ref: string): string {
  const found = getSqlite()
    .query<{ id: string }, [string]>(
      "SELECT id FROM projects WHERE id=?1 OR name=?1 ORDER BY id=?1 DESC LIMIT 1",
    )
    .get(ref);
  if (!found) throw new NotFoundError("Project", ref);
  return found.id;
}

function takeAway(kind: Kind, ref: Ref, kb: KnowledgeService | null, peer: string): string[] {
  const db = getSqlite();
  const reason = `Moved to ${peer}`;
  if (kind === "task") {
    db.run("DELETE FROM comments WHERE resource_type='task' AND resource_id=?", [ref.id]);
    db.run("DELETE FROM tasks WHERE id=?", [ref.id]);
  } else if (kind === "project") {
    db.run(
      "UPDATE projects SET status='archived',archived_at=unixepoch(),delete_after=NULL,updated_at=unixepoch() WHERE id=?",
      [ref.id],
    );
    return db
      .query<{ id: string }, [string]>(
        "UPDATE jobs SET enabled=0 WHERE project_id=? AND enabled=1 RETURNING id",
      )
      .all(ref.id)
      .map((job) => job.id);
  } else if (kind === "skill") deleteSkill(ref.id);
  else if (kind === "rule") new RuleStore(db).removeRule(ref.scope ?? "", ref.id, reason);
  else if (kind === "memory")
    new MemoryStore(db).remove(ref.scope ?? GLOBAL_MEMORY, ref.id, { author: "connect", reason });
  else if (kind === "document" && kb) kb.deleteDocument(KB, ref.id);
  return [];
}

function resyncJobs(ids: string[]) {
  for (const id of ids) {
    const job = getDb().select().from(jobs).where(eq(jobs.id, id)).get();
    if (job) syncJob(job);
  }
}

export async function sendItem(peerId: string, item: z.infer<typeof SendItemSchema>) {
  refusePassOn();
  const peer = findPeer(peerId);
  const kb = item.kind === "document" ? await knowledge() : null;
  const ref: Ref = {
    id: item.kind === "project" ? projectId(item.ref) : item.ref,
    scope: item.scope ?? null,
  };
  const body = pack(item.kind, ref, item.mode, kb);
  if (body.length > MAX_PARCEL_CHARS) throw new ValidationError("This is too big to send.");
  const { title } = inspect(item.kind, body);
  const db = getSqlite();
  const same = db
    .query(
      "SELECT 1 FROM orc_moves WHERE dir='out' AND peer=? AND kind=? AND ref=? AND state IN ('queued','waiting','saved')",
    )
    .get(peer.id, item.kind, JSON.stringify(ref));
  if (same) throw new ConflictError(`Already on its way to ${peer.name}.`);
  const moving = db
    .query(
      "SELECT 1 FROM orc_moves WHERE dir='out' AND mode='move' AND kind=? AND ref=? AND state IN ('queued','waiting','saved')",
    )
    .get(item.kind, JSON.stringify(ref));
  if (moving && item.mode === "move") throw new ConflictError("Already moving to another ORC.");
  const id = randomUUID();
  db.transaction(() => {
    insert({
      dir: "out",
      id,
      peer: peer.id,
      peer_name: peer.name,
      kind: item.kind,
      ref: JSON.stringify(ref),
      title,
      mode: item.mode,
      digest: sha(body),
      body,
      state: "queued",
    });
    record(peer.id, "sent", `${item.mode} ${item.kind}: ${title}`);
  }).immediate();
  await driveMoves();
  return toMove(readRow("out", id));
}

const canRetry = (error: unknown) =>
  !(error instanceof PeerRefused) ||
  error.status === 403 ||
  error.status === 429 ||
  error.status >= 500;

async function offer(row: Row, peer: Peer) {
  try {
    await peerJson(peer, "/peer/offers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: row.id,
        kind: row.kind,
        mode: row.mode,
        digest: row.digest,
        body: row.body,
      }),
    });
    advance(row, "waiting");
  } catch (error) {
    advance(row, canRetry(error) ? "queued" : "failed", message(error));
  }
}

async function ask(row: Row, peer: Peer) {
  let answer: z.infer<typeof OfferStateSchema>;
  try {
    answer = OfferStateSchema.parse(await peerJson(peer, `/peer/offers/${row.id}`));
  } catch (error) {
    if (!canRetry(error)) advance(row, "failed", message(error));
    return;
  }
  if (answer.state === "declined") advance(row, "declined", answer.note);
  else if (answer.state === "saved" && answer.receipt === row.digest)
    advance(row, row.mode === "copy" ? "done" : "saved", answer.note, answer.receipt);
  else if (answer.state === "saved")
    advance(row, row.mode === "copy" ? "done" : "kept", answer.note ?? "Not all of it was saved.");
}

/** The other side confirmed it has everything. Only an unchanged original is taken away. */
function finish(row: Row, kb: KnowledgeService | null) {
  const ref = JSON.parse(row.ref ?? "null") as Ref;
  let stopped: string[] = [];
  try {
    getSqlite()
      .transaction(() => {
        let body: string | null;
        try {
          body = pack(row.kind, ref, "move", kb);
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
          body = null;
        }
        if (body !== null && sha(body) !== row.digest) {
          advance(row, "kept", "It changed here while it was moving, so both were kept.");
          return;
        }
        if (!advance(row, "done", row.note)) return;
        if (body !== null) stopped = takeAway(row.kind, ref, kb, row.peer_name);
      })
      .immediate();
  } catch (error) {
    advance(row, "kept", `Kept here too: ${message(error)}`);
  }
  resyncJobs(stopped);
}

let driving: Promise<void> | null = null;
let again = false;
/** Takes every sent item one step further. Only the sender drives, so a lost answer is asked again. */
export function driveMoves(): Promise<void> {
  again = true;
  driving ??= (async () => {
    while (again) {
      again = false;
      await driveOnce();
    }
  })().finally(() => {
    driving = null;
  });
  return driving;
}

async function driveOnce() {
  const open = getSqlite()
    .query<{ id: string; peer: string }, []>(
      "SELECT id,peer FROM orc_moves WHERE dir='out' AND state IN ('queued','waiting','saved') ORDER BY created",
    )
    .all();
  const byPeer = Map.groupBy(open, (row) => row.peer);
  await Promise.all(
    [...byPeer.values()].map(async (rows) => {
      for (const { id, peer } of rows)
        await step(id, peer).catch((error) => logger.warn(`Sending ${id}: ${message(error)}`));
    }),
  );
}

async function step(id: string, peerId: string) {
  let row = readRow("out", id);
  if (row.state === "queued") await offer(row, findPeer(peerId));
  row = readRow("out", id);
  if (row.state === "waiting") await ask(row, findPeer(peerId));
  row = readRow("out", id);
  if (row.state === "saved") finish(row, row.kind === "document" ? await knowledge() : null);
}

export function startMoves() {
  const db = getSqlite();
  const tidy = () =>
    db.run(
      "DELETE FROM orc_moves WHERE updated<? AND state NOT IN ('queued','waiting') AND NOT (dir='out' AND state='saved')",
      [now() - KEEP_SECONDS],
    );
  tidy();
  void driveMoves();
  const timer = setInterval(() => void driveMoves(), DRIVE_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function receiveOffer(peer: Peer, input: z.infer<typeof OfferSchema>) {
  const db = getSqlite();
  if (sha(input.body) !== input.digest) throw new ValidationError("This item arrived damaged.");
  const { title } = inspect(input.kind, input.body);
  db.transaction(() => {
    const known = db
      .query<Row, [string]>("SELECT * FROM orc_moves WHERE dir='in' AND id=?")
      .get(input.id);
    if (known) {
      if (known.peer === peer.id && known.digest === input.digest && known.mode === input.mode)
        return;
      throw new ConflictError("This item was already used for something else.");
    }
    const held = db
      .query<{ n: number; size: number }, [string]>(
        "SELECT count(*) AS n, coalesce(sum(length(body)),0) AS size FROM orc_moves WHERE dir='in' AND peer=? AND state='waiting'",
      )
      .get(peer.id);
    if (
      held &&
      (held.n >= MAX_WAITING || held.size + input.body.length > MAX_WAITING_CHARS) &&
      held.n > 0
    )
      throw new TooManyRequestsError("Too much is already waiting there. Try again later.");
    insert({
      ...input,
      dir: "in",
      peer: peer.id,
      peer_name: peer.name,
      ref: null,
      title,
      state: "waiting",
    });
    record(peer.id, "offered", `${input.mode} ${input.kind}: ${title}`);
  }).immediate();
  return offerState(peer, input.id);
}
export function offerState(peer: Peer, id: string): z.infer<typeof OfferStateSchema> {
  const row = readRow("in", id);
  if (row.peer !== peer.id) throw new NotFoundError("Sent item", id);
  return OfferStateSchema.parse(row);
}

const PREVIEW_CHARS = 2_000_000;
export function previewMove(id: string) {
  const row = readRow("in", id);
  if (!waitingInside(row) || !row.body) throw new ConflictError("This was already answered.");
  const { facts, text, project } = inspect(row.kind, row.body);
  return {
    facts,
    text: text.slice(0, PREVIEW_CHARS),
    truncated: text.length > PREVIEW_CHARS,
    project,
  };
}

export function declineMove(id: string): Move {
  const row = readRow("in", id);
  if (!waitingInside(row) || !advance(row, "declined"))
    throw new ConflictError("This was already answered.");
  record(row.peer, "declined", `${row.kind}: ${row.title}`);
  return toMove(readRow("in", id));
}

type Target = z.infer<typeof MoveAcceptSchema>;
type Saved = { lost: string[]; jobs: string[]; note?: string };

export async function acceptMove(id: string, target: Target): Promise<Move> {
  const first = readRow("in", id);
  const kb = first.kind === "document" ? await knowledge() : null;
  const db = getSqlite();
  const jobsTouched = db
    .transaction(() => {
      const row = readRow("in", id);
      if (!waitingInside(row) || !row.body) throw new ConflictError("This was already answered.");
      inspect(row.kind, row.body);
      const saved = save(db, row, row.body, target, kb);
      const whole = saved.lost.length === 0;
      const note = whole
        ? (saved.note ?? null)
        : `Not saved: ${saved.lost.join("; ")}`.slice(0, 900);
      advance(row, "saved", note, whole ? row.digest : null);
      record(row.peer, "accepted", `${row.kind}: ${row.title}`);
      return saved.jobs;
    })
    .immediate();
  resyncJobs(jobsTouched);
  return toMove(readRow("in", id));
}

function targetProject(db: Database, target: Target, name: string | null) {
  const found = target.project_id
    ? db
        .query<{ id: string; name: string; scope: string | null; status: string }, [string]>(
          "SELECT id,name,scope,status FROM projects WHERE id=?",
        )
        .get(target.project_id)
    : db
        .query<{ id: string; name: string; scope: string | null; status: string }, [string]>(
          "SELECT id,name,scope,status FROM projects WHERE name=?",
        )
        .get(name ?? "");
  if (target.project_id && !found) throw new NotFoundError("Project", target.project_id);
  if (found && (isPrivateProject(found.id) || found.status === "archived"))
    throw new ValidationError("Choose a project for this.");
  return found;
}

function save(
  db: Database,
  row: Row,
  body: string,
  target: Target,
  kb: KnowledgeService | null,
): Saved {
  const from = `From ${row.peer_name}`;
  const raw: unknown = JSON.parse(body);
  if (row.kind === "task" || row.kind === "project" || row.kind === "memories")
    return saveBundle(db, row, withoutShared(ProjectBundleSchema.parse(raw)), target, from);
  if (row.kind === "skill") return saveSkill(SkillParcel.parse(raw));
  if (row.kind === "memory") {
    const memory = MemoryParcel.parse(raw);
    const project = targetProject(db, target, null);
    if (!project) throw new ValidationError("Choose a project for this memory.");
    new MemoryStore(db).create({ ...memory, project_id: project.id, author: from.slice(0, 80) });
    return { lost: [], jobs: [] };
  }
  if (row.kind === "rule") {
    const rule = { ...EventRuleSchema.parse(raw), enabled: false };
    const project = targetProject(db, target, null);
    if (!project) throw new ValidationError("Choose a project for this rule.");
    if (!project.scope) throw new ValidationError(`Set a folder for ${project.name} first.`);
    let folder: string;
    try {
      folder = realpathSync(project.scope);
    } catch {
      throw new ValidationError(`The folder of ${project.name} is not on this computer.`);
    }
    const store = new RuleStore(db);
    const current = store.active().find((revision) => revision.workspace === folder);
    if (current?.project_id && isPrivateProject(current.project_id)) throw privateError();
    if (current?.policy?.rules.some((one) => one.id === rule.id))
      throw new ConflictError("A rule with this name is already there.");
    const policy: RulePolicy = {
      workspace: folder,
      project_id: current?.policy ? current.policy.project_id : project.id,
      rules: [...(current?.policy?.rules ?? []), rule],
    };
    const head = store.history(folder).find((revision) => revision.current);
    store.activate(policy, head?.id ?? null, from);
    return { lost: [], jobs: [] };
  }
  if (!kb || !target.kb_id) throw new ValidationError("Choose a knowledge base for this document.");
  const doc = DocumentParcel.parse(raw);
  const base = kb.listKbs(KB, "all").find((one) => one.id === target.kb_id);
  if (!base || (base.project_id && isPrivateProject(base.project_id)))
    throw new NotFoundError("Knowledge base", target.kb_id);
  const taken = db
    .query("SELECT 1 FROM kb_documents WHERE kb_id=? AND path=? AND deleted_at IS NULL")
    .get(base.id, doc.path ?? "");
  kb.createDocument(KB, base.id, {
    title: doc.title,
    description: doc.description,
    labels: doc.labels,
    content: doc.content,
    note: from,
    ...(doc.path && !taken ? { path: doc.path } : {}),
  });
  return { lost: [], jobs: [] };
}

function saveBundle(
  db: Database,
  row: Row,
  bundle: ProjectBundle,
  target: Target,
  from: string,
): Saved {
  const source = bundle.project;
  if (!source) throw new ValidationError("This item has no project.");
  const held = row.kind === "memories";
  if (row.kind === "project") {
    if (db.query("SELECT 1 FROM projects WHERE name=?").get(source.name))
      throw new ConflictError(
        `You already have a project called ${source.name}. Rename yours first, then accept.`,
      );
  } else {
    const project = targetProject(db, target, source.name);
    if (project) source.name = project.name;
    else if (held) throw new ValidationError("Choose a project for these memories.");
  }
  const taskId = bundle.tasks[0]?.id;
  if (row.kind === "task" && db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId ?? ""))
    throw new ConflictError("You already have this task.");
  // The agent loop starts reviews by itself, so a received task must not arrive in review.
  for (const task of bundle.tasks) if (task.status === "review") task.status = "paused";
  const touched: string[] = [];
  const result = importBundle(db, bundle, {
    memoriesOnly: held,
    onJob: (job) => touched.push(String(job.id)),
  });
  const about =
    row.kind === "task"
      ? (["task", bundle.tasks[0]?.id] as const)
      : (["project", result.project_id] as const);
  if (!held && about[1])
    db.run(
      "INSERT INTO comments(id,resource_type,resource_id,content,author,created_at) VALUES(?,?,?,?,?,unixepoch())",
      [ulid(), about[0], about[1], `${from}.`, "connect"],
    );
  if (row.kind === "project" && bundle.memories.length) {
    const body = JSON.stringify({
      ...bundle,
      ...{ tasks: [], comments: [], links: [], jobs: [], webhooks: [] },
      ...{ flows: [], channels: [], rules: [], needs_reentry: [] },
    });
    insert({
      dir: "in",
      id: randomUUID(),
      peer: row.peer,
      peer_name: row.peer_name,
      kind: "memories",
      ref: null,
      title: row.title,
      mode: "copy",
      digest: sha(body),
      body,
      state: "waiting",
    });
  }
  const secrets = result.needs_reentry.length;
  return {
    jobs: touched,
    lost: result.skipped
      .filter((one) => held || one.kind !== "memory")
      .map((one) => `${one.kind} ${one.name} (${one.reason})`),
    ...(secrets ? { note: `${secrets} secrets to enter again there.` } : {}),
  };
}

function setOff(name: string, off: boolean) {
  updateGlobalConfig((raw) => {
    const skills = skillVisibility();
    const others = skills.off_skills.filter((one) => one !== name);
    raw.skills = { ...skills, off_skills: off ? [...others, name] : others };
  });
}

function saveSkill(skill: z.infer<typeof SkillParcel>): Saved {
  const entry = skill.files.find((file) => file.path === "SKILL.md");
  const here = listSkills({ reload: true, include_hidden: true }).find(
    (one) => one.name === skill.name,
  );
  if (here) {
    const bytes = readOrcSkillBundle(here);
    const identical =
      bytes.size === skill.files.length &&
      skill.files.every((file) =>
        bytes.get(file.path)?.equals(Buffer.from(file.content, file.encoding)),
      );
    if (!identical)
      throw new ConflictError(`You already have a different skill called ${skill.name}.`);
    return { lost: [], jobs: [] };
  }
  setOff(skill.name, true);
  try {
    createSkill(
      skill.name,
      entry?.content ?? "",
      skill.files.filter((file) => file !== entry),
    );
  } catch (error) {
    setOff(skill.name, false);
    throw error;
  }
  return { lost: [], jobs: [] };
}
