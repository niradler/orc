import { configuredApiSecret, loadConfig } from "@orcai/core/config";
import { ValidationError } from "@orcai/core/errors";
import { type JobAction, LearningChangeSchema } from "@orcai/core/job-actions";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { projectLearnings } from "@orcai/db/kb";
import { MemoryStore } from "@orcai/db/memories";
import { currentLesson, reviewedTask, sourceFingerprint } from "@orcai/db/task-audit";
import { startFactoryRun } from "./factory.js";
import { getFactoryFlow } from "./factory-catalog.js";

type Action = Extract<JobAction, { type: "flow" }>;
type Policy = NonNullable<Action["learning"]>;
type Source = { source: string; version: string; passage: string; at: number; task: string | null };
type Proposal = {
  title: string;
  lesson: string;
  target: NonNullable<Policy["target"]>;
  name: string;
  source: string;
  hash: string;
  evidence: string;
  passage?: string;
  reason?: string;
  before?: string;
  revision?: string | undefined;
};
const hash = (value: unknown) => Bun.SHA256.hash(JSON.stringify(value), "hex");

function sensitive(value: string) {
  const config = loadConfig();
  const secrets = [
    configuredApiSecret(config.api.secret),
    config.knowledge.embedding.api_key,
  ].filter((s): s is string => !!s);
  return (
    redactRegisteredSecrets(value, secrets) !== value ||
    /-----BEGIN (?:\w+ )?PRIVATE KEY-----|\b(?:Bearer\s+\S+|(?:(?:[\w-]*[_-])?(?:password|api[_-]?key|(?:access[_-]?)?token|secret))\s*[:=]\s*\S+|https?:\/\/[^\s/:]+:[^\s@]+@|github_pat_\w{20,}|gh[pousr]_\w{20,}|sk-[\w-]{20,})/i.test(
      value,
    )
  );
}

function shared(project: string) {
  return (
    project !== loadConfig().assistant_state?.project_id &&
    !getSqlite().query("SELECT 1 FROM assistant_bindings WHERE project_id=?").get(project)
  );
}

export function checkLearning(action: Action, project: string, trigger: string) {
  const policy = action.learning;
  if (!policy) return;
  if (trigger !== "cron" || action.event || action.correlation || !shared(project))
    throw new ValidationError("Choose a scheduled flow in a shared project");
  const flow = getFactoryFlow(action.flow_id, project);
  if (policy.mode !== "suggest" && flow.definition.nodes.compare && !flow.definition.nodes.reflect)
    throw new ValidationError("Skill recommendations cannot be applied");
  const nodes = flow.definition.nodes;
  if (
    flow.revision !== policy.revision ||
    Object.values(nodes).some(
      (n) =>
        !(
          ["gate", "terminal", "human"].includes(n.kind) ||
          (n.kind === "agent" && n.agent === "$assistant" && n.max_visits === 1)
        ),
    )
  )
    throw new ValidationError(
      "Pin the current flow revision and use single-visit Assistant classification steps only",
    );
  if (
    policy.mode !== "suggest" &&
    (nodes.apply?.kind !== "gate" ||
      nodes.check?.kind !== "agent" ||
      (policy.mode === "approve" && nodes.approval?.kind !== "human"))
  )
    throw new ValidationError("Use check, apply and the configured approval step");
  if (
    policy.target?.kind === "kb" &&
    !getSqlite()
      .query(
        "SELECT 1 FROM knowledge_bases k,json_each(k.editable_by) e WHERE k.id=? AND k.project_id=? AND e.value='api'",
      )
      .get(policy.target.kb_id, project)
  )
    throw new ValidationError("Choose a writable project KB");
}

// Materialize only the bounded passages passed to a classifier. Never import private home files.
function pending(project: string, flow: string, run: string | null = null, allowRevision = false) {
  return getSqlite()
    .query<
      Source,
      { $p: string; $flow: string; $run: string | null; $revise: number }
    >(`WITH sources(source,version,passage,at,task) AS (
 SELECT 'task:'||t.id,a.review_id,substr(t.title||char(10)||coalesce(t.body,''),1,1400),a.completed_at,t.id
 FROM learning_reviews a JOIN tasks t ON t.id=a.task_id
 WHERE t.project_id=$p AND t.status='done' AND a.completed_at IS NOT NULL
 UNION ALL SELECT 'feedback:'||c.id,c.id,substr('Task '||t.id||': '||c.content,1,900),c.created_at,NULL
 FROM comments c JOIN tasks t ON c.resource_type='task' AND t.id=c.resource_id WHERE t.project_id=$p AND t.status='done'
 UNION ALL SELECT 'comment:'||c.id,cast(c.updated_at AS TEXT),substr(coalesce(c.document_id,c.kb_id)||': '||c.body,1,900),c.created_at/1000,NULL
 FROM kb_comments c JOIN knowledge_bases k ON c.kb_id=k.id WHERE k.project_id=$p AND c.status='open'
 AND (c.document_id IS NULL OR EXISTS (SELECT 1 FROM kb_documents d WHERE d.id=c.document_id AND d.kb_id=c.kb_id AND d.deleted_at IS NULL AND d.stale=0))
 UNION ALL SELECT 'session:'||id,id,substr(summary,1,900),created_at,NULL FROM sessions WHERE project_id=$p AND job_run_id IS NULL AND agent NOT IN ('runner','kb-digest') AND trim(summary)!=''
 UNION ALL SELECT 'memory:'||m.name,c.id,substr(m.content,1,800),c.created_at,NULL FROM memories m JOIN memory_changes c ON c.rowid=(SELECT max(rowid) FROM memory_changes WHERE project_id=m.project_id AND memory_name=m.name) WHERE m.project_id=$p AND m.name NOT IN ('user-profile','agent-notes') AND m.author!='Reviewed lesson'
 UNION ALL SELECT 'skill:'||skill_name,id,substr(reason,1,600),created_at,NULL FROM skill_changes WHERE project_id=$p
 )
 SELECT * FROM sources s WHERE CASE WHEN $run IS NULL THEN
 NOT EXISTS(SELECT 1 FROM learning_inputs i LEFT JOIN factory_runs r ON r.id=i.run_id
 LEFT JOIN learning_runs l ON l.run_id=i.run_id
 WHERE i.project_id=$p AND i.flow_id=$flow AND i.source=s.source AND i.version=s.version
 AND (i.attempts>=3 OR r.status IS NULL OR r.status!='halted' OR l.decision IS NOT NULL)
 AND NOT ($revise=1 AND i.attempts<3 AND l.decision IS 'revise' AND json_extract(l.policy,'$.learning.mode')='approve')
 -- A single proposal settles its citation and associated task discussion, not unrelated evidence.
 AND NOT (l.decision IS NOT NULL AND l.proposal IS NOT NULL
   AND (s.source LIKE 'comment:%' OR s.source LIKE 'task:%' OR s.source LIKE 'feedback:%')
   AND json_extract(l.proposal,'$.source') != s.source||'@'||s.version
   AND NOT EXISTS(SELECT 1 FROM comments c WHERE c.resource_type='task'
     AND s.source LIKE 'feedback:%' AND c.id=substr(s.source,10) AND 'task:'||c.resource_id||'@'||l.review_id=json_extract(l.proposal,'$.source'))))
 ELSE EXISTS(SELECT 1 FROM learning_inputs i WHERE i.project_id=$p AND i.source=s.source AND i.version=s.version AND i.run_id=$run) END
 ORDER BY at,source LIMIT 8`)
    .all({ $p: project, $flow: flow, $run: run, $revise: Number(allowRevision) });
}

function inputDigest(sources: Source[]) {
  return hash(
    sources
      .map((s) => [s.source, s.version, s.passage])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  );
}

type Baseline = { title: string; content: string; revision: string };
function baseline(project: string, target: Policy["target"]): Baseline | null {
  const db = getSqlite();
  if (target?.kind === "kb" && target.document_id) {
    const doc = db
      .query<
        Baseline,
        [string, string, string]
      >(`SELECT d.title,d.content,cast(d.revision as text) as revision FROM kb_documents d JOIN knowledge_bases k ON k.id=d.kb_id
  WHERE d.id=? AND d.kb_id=? AND k.project_id=? AND d.deleted_at IS NULL AND d.origin='authored' AND d.stale=0 AND length(d.content) BETWEEN 1 AND 3000`)
      .get(target.document_id, target.kb_id, project);
    if (
      !doc ||
      !currentLesson(db, {
        document: target.document_id,
        revision: Number(doc.revision),
        project,
        agent: true,
      }) ||
      sensitive(doc.content + doc.title)
    )
      throw new ValidationError("Choose a current short authored project document");
    return doc;
  }
  if (target?.kind === "memory" && target.name) {
    if (["user-profile", "agent-notes"].includes(target.name))
      throw new ValidationError("Private memory");
    const store = new MemoryStore(db);
    const memory = store.get(project, target.name);
    const revision = store.history(project, target.name)[0]?.id;
    if (!revision || sensitive(memory.description + memory.content))
      throw new ValidationError("Choose a versioned project fact");
    return { title: memory.description, content: memory.content, revision };
  }
  return null;
}

function prepareChange(row: Entry) {
  const db = getSqlite();
  const action: Action = JSON.parse(row.policy);
  const policy = action.learning;
  if (policy?.mode !== "approve" || !policy.target || row.proposal || row.decision) return;
  const report = db
    .query<{ summary: string }, [string]>(
      "SELECT summary FROM factory_steps WHERE run_id=? AND node_id='check' AND kind='agent' AND status='succeeded' AND outcome='proposed'",
    )
    .get(row.run_id);
  if (!report) return;
  let raw: unknown;
  try {
    raw = JSON.parse(report.summary);
  } catch {
    return;
  }
  const change = LearningChangeSchema.safeParse(raw);
  if (!change.success) return;
  const { source, passage, replacement, reason, before, title } = change.data;
  const sources = pending(row.project_id, action.flow_id, row.run_id);
  const citation = sources.find((s) => `${s.source}@${s.version}` === source);
  if (
    !citation?.passage.includes(passage) ||
    !/^(comment|feedback|task):/.test(source) ||
    sensitive(report.summary) ||
    inputDigest(sources) !== row.evidence_hash
  )
    return;
  const original: Baseline | null = row.baseline ? JSON.parse(row.baseline) : null;
  const target = policy.target;
  if (
    original &&
    (!before || original.content.split(before).length !== 2 || before === replacement)
  )
    return;
  if (!original && before) return;
  if (target.kind === "memory" && original && before !== original.content) return;
  const lesson = original ? original.content.replace(before, () => replacement) : replacement;
  if (target.kind === "memory" && new MemoryStore(db).problem(original?.title ?? title, lesson))
    return;
  const proof = sourceFingerprint(db, row.project_id, source);
  if (!proof) return;
  const proposal: Proposal = {
    title: original?.title ?? title,
    lesson: target.kind === "kb" ? `${lesson}\n\nSource: ${source}` : lesson,
    target,
    name:
      target.kind === "memory" && target.name
        ? target.name
        : `lesson-${hash(title.toLowerCase()).slice(0, 16)}`,
    source,
    hash: proof,
    evidence: row.evidence_hash,
    passage,
    reason,
    before,
    revision: original?.revision,
  };
  db.query(
    "UPDATE learning_runs SET proposal=?,digest=?,source_hash=? WHERE run_id=? AND proposal IS NULL",
  ).run(JSON.stringify(proposal), hash(proposal), proof, row.run_id);
  row.proposal = JSON.stringify(proposal);
  row.digest = hash(proposal);
}

function permission(project: string, job: string, action: Action) {
  if (action.learning?.mode !== "automatic") return true;
  const request = new HumanRequestStore(getSqlite()).create({
    kind: "question",
    project_id: project,
    origin: { backend: "learning", session_id: job, request_id: hash([project, action]) },
    prompt:
      "Authorize this job to create new project records from exact reviewed Lesson lines after verification? Existing records will not be overwritten. " +
      JSON.stringify(action),
    choices: ["authorize", "deny"],
  });
  if (request.status === "answered")
    new HumanRequestStore(getSqlite()).acknowledge(request.id, request.version);
  return (
    request.response?.kind === "question" &&
    request.response.answer === "authorize" &&
    ["answered", "delivered"].includes(request.status)
  );
}

export function reconcileLessonReviews() {
  const db = getSqlite();
  const requests = db
    .query<
      { id: string; version: number; run_id: string },
      []
    >(`SELECT h.id,h.version,l.run_id FROM learning_runs l JOIN human_requests h ON h.id=l.review_request
 WHERE l.decision='review' AND h.status='answered' LIMIT 10`)
    .all();
  for (const req of requests)
    db.transaction(() => {
      const store = new HumanRequestStore(db);
      const answer = store.get(req.id).response;
      if (answer?.kind !== "question" || !["revise", "reject", "one_off"].includes(answer.answer))
        return;
      store.acknowledge(req.id, req.version);
      db.query(
        "UPDATE learning_runs SET decision=?,reason=reason||? WHERE run_id=? AND decision='review'",
      ).run(answer.answer, ` · Human decision: ${answer.answer}`, req.run_id);
    }).immediate();
}

export function startLearning(project: string, job: string, action: Action, jobRun: string) {
  const db = getSqlite();
  const policy = action.learning;
  if (!policy) throw new ValidationError("Missing intake policy");
  checkLearning(action, project, "cron");
  const skip = (reason: string) => JSON.stringify({ skipped: reason });
  if (projectLearnings(db, project)?.enabled)
    return skip("Pause the existing Learnings digest before scheduling learning");
  if (
    policy.target?.kind === "kb" &&
    db
      .query(
        "SELECT 1 FROM kb_digests d JOIN jobs j ON j.id=d.job_id WHERE d.kb_id=? AND j.enabled=1",
      )
      .get(policy.target.kb_id)
  )
    return skip("Destination digest already scheduled");
  if (
    db
      .query(
        "SELECT 1 FROM learning_runs l JOIN factory_runs r ON r.id=l.run_id WHERE l.project_id=? AND r.status='running'",
      )
      .get(project)
  )
    return skip("busy");
  const thorough = policy.effort === "thorough";
  const available = pending(project, action.flow_id, null, policy.mode === "approve").filter(
    (s) => {
      if (!sensitive(s.passage)) return true;
      db.query(`INSERT INTO learning_inputs(project_id,flow_id,source,version,run_id,attempts) VALUES(?,?,?,?,'withheld',3)
      ON CONFLICT(project_id,flow_id,source,version) DO UPDATE SET attempts=3,run_id='withheld'`).run(
        project,
        action.flow_id,
        s.source,
        s.version,
      );
      return false;
    },
  );
  const first = available[0];
  if (!first) return skip("empty");
  const last =
    db
      .query<{ at: number | null }, [string, string]>(
        "SELECT max(created_at) AS at FROM learning_runs WHERE project_id=? AND job_id=?",
      )
      .get(project, job)?.at ?? 0;
  const now = Math.floor(Date.now() / 1000);
  if (
    now - last < policy.interval_minutes * 60 ||
    (available.length < policy.min_items &&
      now - first.at < policy.max_age_minutes * 60 &&
      !(policy.on_completion && available.some((s) => s.task)))
  )
    return skip("deferred");
  if (!permission(project, job, action)) return skip("awaiting authorization");
  const source = available.find((s) => s.task);
  const batch = [
    ...(source ? [source] : []),
    ...available.filter((s) => (policy.mode === "suggest" ? s !== source : !s.task)),
  ].slice(0, thorough ? 8 : 4);
  const reviewed = source?.task ? reviewedTask(db, project, source.task, source.version) : null;
  const lines = reviewed?.body?.split(/\r?\n/).filter((l) => /^Lesson:/i.test(l)) ?? [];
  const lesson = lines[0]?.slice(7).trim();
  const proposal: Proposal | null =
    policy.mode === "automatic" &&
    policy.target &&
    source &&
    reviewed &&
    lesson &&
    lines.length === 1 &&
    lesson.length <= 600 &&
    reviewed.title.length <= 200 &&
    !sensitive(lesson + reviewed.title) &&
    !sensitive(source.passage) &&
    source.passage.includes(lesson)
      ? {
          title: reviewed.title,
          lesson,
          target: policy.target,
          name: `lesson-${hash(reviewed.title.toLowerCase()).slice(0, 16)}`,
          source: `${source.source}@${source.version}`,
          hash: reviewed.hash,
          evidence: inputDigest(batch),
        }
      : null;
  const evidence = batch.map((s) => `${s.source}@${s.version}: ${s.passage}`);
  if (!evidence.length) return skip("withheld");
  const original = baseline(project, policy.target);
  const contract =
    policy.mode === "approve"
      ? "For verification outcome proposed, summary must be a JSON-encoded object with exactly source (one task, feedback or comment label including @version), passage (exact quote), title, before (unique exact old passage, entire fact for memory, empty for new), replacement (exact new text only), reason. Ground every change in the cited passage." +
        (policy.target?.kind === "memory"
          ? " Keep a single fact. Preserve its title and scope. Exclude procedures and unrelated details."
          : original
            ? " Change only the supported passage. ORC appends the citation."
            : " You may propose creation of a new KB page pending human approval. ORC appends the citation.")
      : policy.mode === "automatic"
        ? proposal
          ? `Creation of one new project record is permitted for this candidate only. Verify the reviewed Lesson against the evidence. Choose review for conflicts, missing support or consequential changes. Only if supported, return proposed with summary encoded as JSON containing a reason and these exact fields: ${JSON.stringify({ source: proposal.source, title: proposal.title, passage: proposal.lesson, replacement: proposal.lesson, before: "" })}`
          : "No eligible reviewed Lesson. At verification choose review for a possible change or unchanged if none."
        : undefined;
  const limits = getFactoryFlow(action.flow_id, project).definition.limits;
  const run = startFactoryRun(
    {
      project_id: project,
      flow_id: action.flow_id,
      key: `learning:${jobRun}`,
      revision: policy.revision,
      input: {
        evidence,
        original,
        verification_contract: contract,
        job_id: job,
        job_run_id: jobRun,
      },
      budget: {
        seconds: Math.min(limits.execution_timeout_secs ?? 900, thorough ? 900 : 600),
        tokens: Math.min(limits.max_tokens ?? 80000, thorough ? 80000 : 60000),
      },
    },
    !thorough && policy.reuse_session ? "intake" : undefined,
  );
  for (const s of batch)
    db.query(`INSERT INTO learning_inputs(project_id,flow_id,source,version,run_id) VALUES(?,?,?,?,?)
      ON CONFLICT(project_id,flow_id,source,version) DO UPDATE SET attempts=attempts+1,run_id=excluded.run_id`).run(
      project,
      action.flow_id,
      s.source,
      s.version,
      run.id,
    );
  db.query(
    "INSERT INTO learning_runs(run_id,project_id,job_id,policy,task_id,review_id,source_hash,baseline,evidence_hash,proposal,digest,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    run.id,
    project,
    job,
    JSON.stringify(action),
    source?.task ?? null,
    source?.version ?? null,
    reviewed?.hash ?? null,
    original ? JSON.stringify(original) : null,
    inputDigest(batch),
    proposal ? JSON.stringify(proposal) : null,
    proposal ? hash(proposal) : null,
    now,
  );
  return JSON.stringify({ flow_id: action.flow_id, flow_run_id: run.id, status: run.status });
}
type Entry = {
  run_id: string;
  project_id: string;
  job_id: string;
  task_id: string;
  review_id: string;
  source_hash: string;
  baseline: string | null;
  evidence_hash: string;
  proposal: string | null;
  digest: string;
  policy: string;
  decision: string | null;
  reason: string | null;
  document_id: string | null;
  memory_name: string | null;
  target_revision: string | null;
};
export function lessonReceipt(run: string) {
  return getSqlite().query<Entry, [string]>("SELECT * FROM learning_runs WHERE run_id=?").get(run);
}
export function reviewPrompt(run: string, node: string) {
  if (node !== "approval") return;
  const row = lessonReceipt(run);
  if (!row) return;
  prepareChange(row);
  return row.proposal
    ? `Approve only this exact reviewed project change? ${row.proposal} Digest ${row.digest}`
    : "No supported amendment with an exact citation. Reject or classify as one-off. Nothing will be written.";
}

function disposition(row: Entry, decision: string, reason: string) {
  getSqlite()
    .query("UPDATE learning_runs SET decision=?,reason=? WHERE run_id=? AND decision IS NULL")
    .run(decision, reason, row.run_id);
}
export function recordDecision(run: string, outcome: string, reason?: string) {
  const row = lessonReceipt(run);
  if (row && outcome !== "approve")
    disposition(row, outcome, reason || `Human decision: ${outcome}`);
}

type Writer = (
  project: string,
  kb: string,
  title: string,
  content: string,
  reason: string,
  edit?: { id: string; revision: number },
) => { id: string; revision: number };
let writeDocument: Writer | undefined;
export function setLessonWriter(writer: Writer) {
  writeDocument = writer;
}

function escalate(row: Entry, reason: string) {
  disposition(row, "review", reason);
  if (!shared(row.project_id)) return;
  const canRevise =
    JSON.parse(row.policy).learning.mode === "approve" &&
    !!getSqlite()
      .query("SELECT 1 FROM learning_inputs WHERE run_id=? AND attempts<3")
      .get(row.run_id);
  const next = canRevise
    ? "Choose revise to reconsider current evidence on a later scheduled check with fresh approval."
    : "For another proposal, provide updated evidence to an approval flow.";
  const request = new HumanRequestStore(getSqlite()).create({
    kind: "question",
    project_id: row.project_id,
    origin: {
      backend: "learning-review",
      session_id: row.run_id,
      request_id: row.digest || row.evidence_hash,
    },
    prompt: `Publication blocked. ${reason}. Inspect run ${row.run_id} before responding. ${next} No choice here publishes.`,
    choices: canRevise ? ["revise", "reject", "one_off"] : ["reject", "one_off"],
  });
  getSqlite()
    .query("UPDATE learning_runs SET review_request=? WHERE run_id=?")
    .run(request.id, row.run_id);
}
export function requestLessonReview(run: string) {
  const row = lessonReceipt(run);
  if (row && !row.decision && JSON.parse(row.policy).learning.mode !== "suggest")
    escalate(row, "Verifier requested human review");
}
export function applyLearning(run: string) {
  const db = getSqlite();
  const row = lessonReceipt(run);
  if (!row || row.decision) return;
  const project = row.project_id;
  const action: Action = JSON.parse(row.policy);
  const policy = action.learning;
  const stop = (reason: string) => escalate(row, reason);
  if (!policy || policy.mode === "suggest" || !row.proposal)
    return stop("No eligible reviewed proposal");
  const proposal: Proposal = JSON.parse(row.proposal);
  const { title, lesson, target, name } = proposal;
  const proof =
    policy.mode === "approve"
      ? sourceFingerprint(db, project, proposal.source)
      : reviewedTask(db, project, row.task_id, row.review_id)?.hash;
  let original: Baseline | null;
  try {
    original = baseline(project, target);
  } catch {
    return stop("Target unavailable");
  }
  if ((original ? JSON.stringify(original) : null) !== row.baseline) return stop("Target changed");
  if (
    !proof ||
    proof !== proposal.hash ||
    inputDigest(pending(project, action.flow_id, run)) !== proposal.evidence ||
    hash(proposal) !== row.digest ||
    sensitive(title + lesson)
  )
    return stop("Source changed or unavailable");
  if (
    !db
      .query(
        "SELECT 1 FROM jobs j JOIN factory_flows f ON f.project_id=j.project_id WHERE j.id=? AND j.project_id=? AND j.enabled=1 AND j.action=? AND f.id=? AND f.revision=?",
      )
      .get(row.job_id, project, row.policy, action.flow_id, policy.revision) ||
    !shared(project) ||
    projectLearnings(db, project)?.enabled
  )
    return stop("Policy or flow changed");
  const verified = db
    .query<{ summary: string }, [string]>(
      "SELECT summary FROM factory_steps WHERE run_id=? AND node_id='check' AND kind='agent' AND status='succeeded' AND outcome='proposed'",
    )
    .get(run);
  if (!verified) return stop("Verification missing");
  if (policy.mode === "automatic") {
    let verifiedChange: unknown;
    try {
      verifiedChange = JSON.parse(verified.summary);
    } catch {
      return stop("Missing exact source verification");
    }
    const checked = LearningChangeSchema.safeParse(verifiedChange);
    if (
      !checked.success ||
      checked.data.source !== proposal.source ||
      checked.data.passage !== lesson ||
      checked.data.before ||
      checked.data.replacement !== lesson ||
      checked.data.title !== title
    )
      return stop("Verifier did not confirm the exact reviewed lesson");
  }
  if (policy.mode === "approve") {
    const approval = db
      .query<{ child_id: string }, [string]>(
        "SELECT child_id FROM factory_steps WHERE run_id=? AND kind='human' AND node_id='approval' AND outcome='approve' AND status='succeeded'",
      )
      .get(run);
    if (!approval) return stop("Missing approval");
    const req = new HumanRequestStore(db).get(approval.child_id);
    if (
      req.response?.kind !== "question" ||
      req.response.answer !== "approve" ||
      !req.input.prompt.includes(row.digest)
    )
      return stop("Approval mismatch");
  } else if (
    !permission(project, row.job_id, action) ||
    /\b(?:security|financial|payment|permission|privilege|access|production|deploy|delete|credential|medical|legal|password|secret)\b/i.test(
      `${title} ${lesson}`,
    )
  )
    return stop("Requires human review");
  const duplicate = db
    .query(
      "SELECT 1 FROM learning_runs WHERE project_id=? AND decision='published' AND lower(json_extract(proposal,'$.lesson'))=lower(?)",
    )
    .get(project, lesson);
  if (duplicate) return disposition(row, "duplicate", "Already published");
  if (policy.mode === "automatic") {
    // A different title is not evidence of a different subject. Be conservative
    // about shared terms, and fail closed if the comparison set exceeds the budget.
    const records = db
      .query<
        { text: string },
        [string, string]
      >(`SELECT substr(description||' '||content,1,4000) AS text FROM memories WHERE project_id=?
    UNION ALL SELECT substr(d.title||' '||coalesce(d.content,''),1,4000) FROM kb_documents d JOIN knowledge_bases k ON k.id=d.kb_id WHERE k.project_id=? AND d.deleted_at IS NULL LIMIT 201`)
      .all(project, project);
    const words = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
    const terms = words(`${title} ${lesson}`);
    if (
      !terms.size ||
      records.length > 200 ||
      records.some((r) => [...words(r.text)].some((w) => terms.has(w)))
    )
      return stop("Possible overlap with existing project guidance");
  }
  if (
    !original &&
    (db
      .query(
        "SELECT 1 FROM kb_documents d JOIN knowledge_bases k ON k.id=d.kb_id WHERE k.project_id=? AND d.title=? COLLATE NOCASE",
      )
      .get(project, title) ||
      db
        .query(
          "SELECT 1 FROM memories WHERE project_id=? AND (name=? OR description=? COLLATE NOCASE OR content=? COLLATE NOCASE)",
        )
        .get(project, name, title, lesson))
  )
    return stop("Existing target or conflicting topic");
  const reason = [proposal.reason, `Reviewed ${proposal.source}`, row.digest]
    .filter(Boolean)
    .join(" · ");
  let document: string | null = null,
    memory: string | null = null,
    revision: string;
  if (target.kind === "kb") {
    if (
      !writeDocument ||
      !db
        .query(
          "SELECT 1 FROM knowledge_bases k,json_each(k.editable_by) e WHERE k.id=? AND k.project_id=? AND e.value='api'",
        )
        .get(target.kb_id, project)
    )
      return stop("Destination unavailable");
    const content = policy.mode === "approve" ? lesson : `${lesson}\n\nSource: ${proposal.source}`;
    const doc = writeDocument(
      project,
      target.kb_id,
      title,
      content,
      reason,
      original && target.document_id
        ? { id: target.document_id, revision: Number(original.revision) }
        : undefined,
    );
    if (
      !db
        .query(
          "SELECT 1 FROM kb_documents WHERE id=? AND kb_id=? AND revision=? AND content=? AND deleted_at IS NULL",
        )
        .get(doc.id, target.kb_id, doc.revision, content)
    )
      throw new ValidationError("Publication verification failed");
    document = doc.id;
    revision = String(doc.revision);
  } else {
    const store = new MemoryStore(db);
    if (original)
      store.update(project, name, { content: lesson }, { author: "Reviewed lesson", reason });
    else
      store.create({
        project_id: project,
        name,
        description: title,
        content: lesson,
        author: "Reviewed lesson",
        reason,
      });
    const change = store.history(project, name)[0];
    if (!change || store.get(project, name).content !== lesson)
      throw new ValidationError("Memory verification failed");
    memory = name;
    revision = change.id;
  }
  db.query(
    "UPDATE learning_runs SET decision='published',reason=?,document_id=?,memory_name=?,target_revision=? WHERE run_id=?",
  ).run(reason, document, memory, revision, run);
}
