import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveExecHost } from "@orcai/core/exec-host";
import { AuditLog } from "@orcai/db/audit";
import { getSqlite, projectFolder } from "@orcai/db/client";
import { MemoryStore } from "@orcai/db/memories";
import type { Job } from "@orcai/db/schema";
import { z } from "zod";
import { type Fact, verifyClaims } from "./native-facts.js";
import { collectSources, revision, type Source, safeFile } from "./native-sources.js";

type Mode = "learn" | "maintain";
const invoke = z.strictObject({
  name: z.enum(["skill_read", "memory_list", "memory_read"]),
  arguments: z.record(z.string(), z.unknown()),
});

export function allowDigestRead(
  request: { tool: string; input?: Record<string, unknown> },
  project: string,
) {
  if (!/^mcp__orc_[a-z0-9]+__tool_invoke$/.test(request.tool)) return false;
  const parsed = invoke.safeParse(request.input);
  if (!parsed.success) return false;
  const { name, arguments: args } = parsed.data;
  if (args.project !== project || args.global || args.scope || args.session_id) return false;
  if (name === "skill_read") return args.name === "memory-digest" && args.ref === undefined;
  return name === "memory_list" || (args.name !== "agent-notes" && args.name !== "user-profile");
}
const changed =
  "Native memory review cancelled because the job, project, evidence or source changed. Run again.";

function checkJob(job: Job, project: string, mode: Mode, scope: string) {
  const current = getSqlite()
    .query(
      `SELECT 1 FROM jobs j JOIN projects p ON p.id=j.project_id
       WHERE j.id=? AND p.id=? AND p.scope=? AND (p.host IS NULL OR p.host='local')
       AND j.enabled=? AND json_extract(j.action,'$.memory_digest.native_mode')=?
       AND json_extract(j.action,'$.permissions')='read_only'
       AND json_extract(j.settings,'$.host') IS NULL`,
    )
    .get(job.id, project, scope, Number(job.enabled), mode);
  if (!current) throw new Error(changed);
}

function snapshot(scope: string, mode: Mode) {
  try {
    const input = collectSources(scope);
    const result = verifyClaims(input);
    return {
      ...result,
      head: input.head,
      fingerprint: revision(mode + result.fingerprint()),
      appliedFingerprint: () => revision(mode + result.fingerprint()),
      skipped: input.skipped,
      count: input.sources.length,
    };
  } catch {
    throw new Error(
      "Cannot safely read native project evidence. Check local Git scope, permissions and file limits.",
    );
  }
}

function patchPort(source: Source, edits: NonNullable<Fact["edit"]>[]) {
  // An open descriptor pins the checked inode. Same-width digits let us preserve
  // every other byte, including a BOM, CRLF, non-ASCII text and file permissions.
  const text = safeFile(source.path, 65536);
  if (!text || revision(text) !== source.revision) throw new Error(changed);
  const fd = openSync(source.path, "r+");
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 65536 ||
      revision(readFileSync(fd, "utf8")) !== source.revision
    )
      throw new Error(changed);
    const expected = Buffer.from(text);
    for (const edit of edits) {
      if (
        text.slice(edit.offset, edit.offset + edit.before.length) !== edit.before ||
        edit.before.length !== edit.after.length
      )
        throw new Error(changed);
      const position = Buffer.byteLength(text.slice(0, edit.offset));
      expected.write(edit.after, position, "ascii");
      if (
        writeSync(fd, Buffer.from(edit.after), 0, edit.after.length, position) !== edit.after.length
      )
        throw new Error(changed);
    }
    fsyncSync(fd);
    const after = safeFile(source.path, 65536);
    if (after !== expected.toString("utf8")) throw new Error(changed);
    source.revision = revision(after);
  } finally {
    closeSync(fd);
  }
}

function evidence(fact: Fact, head: string) {
  return `${fact.source.id}@${fact.source.revision.slice(0, 16)} verified against ${head}:${fact.evidence}`;
}

export function prepareNativeReview(job: Job, project: string, mode: Mode) {
  const db = getSqlite();
  const scope = projectFolder(project);
  if (
    job.action?.type !== "agent" ||
    job.action.permissions !== "read_only" ||
    job.action.mcp !== "meta" ||
    !scope ||
    !isAbsolute(scope) ||
    (job.settings?.host === undefined ? resolveExecHost().kind === "ssh" : !!job.settings.host)
  ) {
    throw new Error("Native review requires a local Git project and a read-only worker");
  }
  checkJob(job, project, mode, scope);
  const initial = snapshot(scope, mode);
  const previous = db
    .query<{ fingerprint: string }, [string]>(
      "SELECT d.fingerprint FROM native_digest_reviews d JOIN job_runs r ON r.id=d.run_id WHERE r.job_id=? AND r.status='success' ORDER BY r.rowid DESC LIMIT 1",
    )
    .get(job.id);
  const due = previous ? previous.fingerprint !== initial.fingerprint : initial.count > 0;
  const author = `native-digest:${job.id}`;
  const actor = { actor: author, project_id: project };
  const audit = new AuditLog(db);
  const store = new MemoryStore(db);
  const names = new Set(initial.facts.map((f) => f.name));
  const lookup = (name: string) =>
    db
      .query<{ content: string; author: string }, [string, string]>(
        "SELECT content,author FROM memories WHERE project_id=? AND name=?",
      )
      .get(project, name);
  const originals = new Map([...names].map((name) => [name, lookup(name)]));
  return {
    due,
    instructions: [
      "ORC verifies native evidence separately. Do not read or edit native files. Preserve conflicts for review. Leave these project facts to ORC: " +
        ([...names].join(", ") || "none") +
        ".",
      "Use tool_invoke directly for skill_read (name memory-digest), memory_list and memory_read. Include the exact project name in arguments on every call. Do not use tool_execute or external tools. This is read-only. Report any other proposed work for human review.",
      "Only after successfully reviewing project memory, use this exact standalone final line (replace N with digits, no Markdown):\nmemory-digest: merged N, corrected N, promoted N to KB, N skill proposals\nIf blocked report the error without that line.",
    ].join("\n"),
    finish(runId: string) {
      checkJob(job, project, mode, scope);
      const current = snapshot(scope, mode);
      if (current.fingerprint !== initial.fingerprint) throw new Error(changed);
      const patches = new Map<Source, NonNullable<Fact["edit"]>[]>();
      for (const fact of current.facts) {
        const saved = originals.get(fact.name);
        if (saved && saved.author !== author && saved.content !== fact.content) {
          current.review.add(`${fact.name} (existing ORC fact)`);
          continue;
        }
        if (mode === "maintain" && fact.edit) {
          const edits = patches.get(fact.source) ?? [];
          edits.push(fact.edit);
          patches.set(fact.source, edits);
        }
      }
      // Commit a minimal recovery record before touching the filesystem. Never
      // store paths or whole notes in the audit log, even for failed writes.
      for (const [source, edits] of patches) {
        audit.record({
          ...actor,
          action: "memory.correction_planned",
          subject_ids: [runId, source.id],
          snapshot: { revision: source.revision, head: current.head, edits },
          note: "Verified native port correction",
        });
      }
      let learned = 0;
      db.transaction(() => {
        checkJob(job, project, mode, scope);
        for (const name of names) {
          const fact = current.facts.find((item) => item.name === name);
          if (!fact) continue;
          const existing = lookup(name);
          if (JSON.stringify(existing) !== JSON.stringify(originals.get(name)))
            throw new Error(changed);
          if (existing?.content === fact.content) continue;
          if (existing && existing.author !== author) {
            current.review.add(`${name} (existing ORC fact)`);
            continue;
          }
          if (
            !existing &&
            db
              .query("SELECT 1 FROM memories WHERE project_id=? AND content=?")
              .get(project, fact.content)
          )
            continue;
          const writer = { author, reason: evidence(fact, current.head) };
          if (existing) store.update(project, name, { content: fact.content }, writer);
          else
            store.create({
              ...writer,
              project_id: project,
              name,
              description: `Verified project ${name.replaceAll("-", " ")}`,
              content: fact.content,
            });
          learned++;
        }
        for (const [source, edits] of patches) {
          try {
            patchPort(source, edits);
          } catch {
            throw new Error(changed);
          }
          audit.record({
            ...actor,
            action: "memory.corrected",
            subject_ids: [runId, source.id],
            note: `Updated ${edits.length} verified port value(s)`,
          });
        }
        // Advance only revisions we verified. A concurrent change to any other
        // source must remain visible to the next scheduled check.
        const fingerprint = current.appliedFingerprint();
        db.query("INSERT INTO native_digest_reviews(run_id,fingerprint) VALUES (?,?)").run(
          runId,
          fingerprint,
        );
      }).immediate();
      const review = [...current.review];
      return [
        `Native review (${mode}) · ${current.count} scoped sources, ${current.skipped} excluded, ${learned} ORC changes, ${patches.size} corrected ${patches.size === 1 ? "note" : "notes"}.`,
        review.length ? `Review required (${review.length}): ${review.slice(0, 8).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    },
  };
}
