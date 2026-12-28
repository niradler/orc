import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { loadConfig } from "@orcai/core/config";
import {
  KB_CALL_SOURCES,
  KB_COMMENT_STATUSES,
  KB_SCOPES,
  KB_SEARCH_MODES,
  type KbCallSource,
  type KbCommentStatus,
  type KbDigest,
  type KbScope,
  type KbSearchMode,
} from "@orcai/core/kb";
import { PARSER_WORKER_COMMAND, runParserWorker } from "@orcai/knowledge";
import { createOrcClient, type OrcClient } from "@orcai/sdk/client";
import { Command, Option } from "commander";
import { isJson, jsonOut } from "../output.js";

type ProjectOpts = { project?: string | false };

async function guardFolder(client: OrcClient, active: string) {
  let offset = 0;
  for (;;) {
    const page = unwrap(await client.projects.list({ status: "active", limit: 100, offset }));
    for (const p of page.projects) {
      if (!p.scope || !isAbsolute(p.scope) || (p.host && p.host !== "local") || p.id === active)
        continue;
      const path = relative(p.scope, process.cwd());
      if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
        fail(
          `Current directory belongs to ${p.name}. Select the intended project explicitly with -p <name>.`,
        );
    }
    if (page.next_offset == null) break;
    offset = page.next_offset;
  }
}

async function kbClient(opts: ProjectOpts = {}, write = false): Promise<OrcClient> {
  const base = createOrcClient({ source: "cli" });
  if (opts.project === false) return createOrcClient({ source: "cli", kbOwner: null });
  const name = opts.project ?? loadConfig().activeProject;
  if (!name) fail("No project set. Use -p <name>, 'orc project use <name>' or --no-project");
  const { data, error } = await base.projects.getByName(name);
  if (error || !data) fail(`Project not found: ${name}`);
  if (write && !opts.project) await guardFolder(base, data.id);
  return createOrcClient({
    source: "cli",
    project_id: data.id,
    ...(opts.project ? { kbOwner: data.id } : {}),
  });
}

function fail(message: string): never {
  console.error(isJson() ? JSON.stringify({ error: message }) : `Error: ${message}`);
  process.exit(1);
}

function unwrap<T>(r: { data: T | null; error: { error: string } | null }): T {
  if (r.error) fail(r.error.error);
  return r.data as T;
}

/** Accepts a KB ID or its exact name (case-insensitive) among the visible KBs. */
async function findKb(client: OrcClient, ref: string, opts: ProjectOpts) {
  const { knowledge_bases } = unwrap(
    await client.kb.list({ scope: opts.project ? "project" : "default" }),
  );
  const hit =
    knowledge_bases.find((k) => k.id === ref) ??
    knowledge_bases.filter((k) => k.name.toLowerCase() === ref.toLowerCase());
  if (!Array.isArray(hit)) return hit;
  if (hit.length === 1 && hit[0]) return hit[0];
  if (hit.length > 1) fail(`Several knowledge bases are named "${ref}"; use its ID`);
  return fail(`Knowledge base not found in selected project: ${ref}`);
}

async function resolveKb(client: OrcClient, ref: string, opts: ProjectOpts) {
  return (await findKb(client, ref, opts)).id;
}

async function owner(client: OrcClient, id: string | null) {
  return id ? unwrap(await client.projects.get(id)).name : null;
}

const projectOption = () =>
  new Option("-p, --project <name>", "Project (default: active project)").argParser(
    (name: string) => name.trim() || fail("Project name required"),
  );
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const date = (ms: number | null | undefined) =>
  ms ? new Date(ms).toISOString().slice(0, 16) : "-";
const list = (v: string) =>
  v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
function editableBy(v: string): KbCallSource[] {
  if (v.trim() === "none") return [];
  const sources = list(v);
  const bad = sources.filter((s) => !(KB_CALL_SOURCES as readonly string[]).includes(s));
  if (bad.length) fail(`Unknown source ${bad.join(", ")}; use ${KB_CALL_SOURCES.join(",")}`);
  return [...new Set(sources)] as KbCallSource[];
}

export function kbCommand() {
  const cmd = new Command("kb").description(
    "Knowledge bases: documents, uploads, search with citations, comments and digests",
  );

  cmd
    .command("list")
    .description("List knowledge bases (active project's and global)")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .addOption(new Option("-s, --scope <scope>", "default|project|global|all").choices(KB_SCOPES))
    .action(async (opts: ProjectOpts & { scope?: KbScope }) => {
      const client = await kbClient(opts);
      const { knowledge_bases } = unwrap(await client.kb.list({ scope: opts.scope ?? "default" }));
      const names = new Map<string | null, string | null>();
      for (const kb of knowledge_bases)
        if (!names.has(kb.project_id)) names.set(kb.project_id, await owner(client, kb.project_id));
      if (isJson())
        return jsonOut({
          knowledge_bases: knowledge_bases.map((k) => ({ ...k, project: names.get(k.project_id) })),
        });
      if (!knowledge_bases.length) return console.log("No knowledge bases.");
      for (const kb of knowledge_bases) {
        const scope = kb.project_id ? `project: ${names.get(kb.project_id)}` : "global";
        const editable = kb.editable_by.length ? kb.editable_by.join(",") : "none";
        console.log(
          `${kb.id}  ${kb.name} [${scope}] ${kb.document_count} docs  editable by ${editable}`,
        );
      }
    });

  cmd
    .command("create <name>")
    .description("Create a knowledge base in the active project (or --global)")
    .addOption(projectOption())
    .option("-g, --global", "Global knowledge base, visible from every project")
    .option("-d, --description <text>", "Description", "")
    .option(
      "--editable-by <sources>",
      `Call sources that may change documents: comma list of ${KB_CALL_SOURCES.join(",")} or 'none' (default: all)`,
      editableBy,
    )
    .action(
      async (
        name: string,
        opts: ProjectOpts & {
          global?: boolean;
          description: string;
          editableBy?: KbCallSource[];
        },
      ) => {
        const client = createOrcClient({ source: "cli" });
        let projectId: string | null = null;
        if (opts.global && opts.project) fail("Choose --global or --project");
        if (!opts.global) {
          const project = opts.project ?? loadConfig().activeProject;
          if (!project) fail("No project set. Use -p <name>, 'orc project use <name>' or --global");
          projectId = unwrap(await client.projects.getByName(project)).id;
          if (!opts.project) await guardFolder(client, projectId);
        }
        const kb = unwrap(
          await client.kb.create({
            name,
            description: opts.description,
            project_id: projectId,
            ...(opts.editableBy ? { editable_by: opts.editableBy } : {}),
          }),
        );
        if (isJson()) return jsonOut(kb);
        console.log(`Created ${kb.id} ${kb.name} [${projectId ? "project" : "global"}]`);
      },
    );

  cmd
    .command("editable-by <kb> <sources>")
    .description(
      `Set which call sources may change documents: comma list of ${KB_CALL_SOURCES.join(",")} or 'none'`,
    )
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, raw: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      const kb = unwrap(
        await client.kb.update(await resolveKb(client, ref, opts), {
          editable_by: editableBy(raw),
        }),
      );
      if (isJson()) return jsonOut(kb);
      console.log(`${kb.id} ${kb.name} editable by ${kb.editable_by.join(",") || "none"}`);
    });

  cmd
    .command("docs <kb>")
    .description("List documents in a knowledge base (ID or name)")
    .option("-f, --folder <path>", "Only this folder")
    .option("-l, --label <label>", "Only this label")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts & { folder?: string; label?: string }) => {
      const client = await kbClient(opts);
      const kb = await findKb(client, ref, opts);
      const project = await owner(client, kb.project_id);
      if (!isJson()) console.log(`${kb.name} [${project ? `project: ${project}` : "global"}]`);
      const listing = unwrap(
        await client.kb.documents(kb.id, {
          ...(opts.folder ? { folder: opts.folder } : {}),
          ...(opts.label ? { label: opts.label } : {}),
        }),
      );
      if (isJson()) return jsonOut({ ...listing, project });
      if (!listing.documents.length) return console.log("No documents.");
      for (const d of listing.documents) {
        const state = d.index_state.endsWith("ready") ? "" : ` ${d.index_state}`;
        const labels = d.labels.length ? ` [${d.labels.join(", ")}]` : "";
        console.log(
          `${d.id}  ${d.path}  "${d.title}" r${d.revision}${state}${d.stale ? " STALE" : ""}${labels}  reads:${d.reads}`,
        );
      }
    });

  cmd
    .command("get <ref>")
    .description("Read a document by ID, or one passage by citation handle kb:<doc>@<rev>#<n>")
    .option("-H, --heading <text>", "Only this heading's section")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts & { heading?: string }) => {
      const client = await kbClient(opts);
      const doc = unwrap(
        ref.startsWith("kb:")
          ? await client.kb.citation(ref)
          : await client.kb.document(ref, opts.heading ? { heading: opts.heading } : {}),
      );
      if (isJson()) return jsonOut(doc);
      console.log(`${doc.title}  (${doc.path})  ${doc.id} r${doc.revision}`);
      if (doc.labels.length) console.log(`labels: ${doc.labels.join(", ")}`);
      if (doc.source_url) console.log(`source: ${doc.source_url}  fetched ${date(doc.fetched_at)}`);
      if (doc.stale) console.log("STALE: a source this was derived from has changed");
      for (const w of doc.warnings) console.log(`warning: ${w}`);
      console.log();
      console.log(doc.content);
    });

  const searchOptions = (c: Command) =>
    c
      .addOption(projectOption())
      .option("--no-project", "Global knowledge bases only")
      .addOption(new Option("-s, --scope <scope>", "default|project|global|all").choices(KB_SCOPES))
      .option("-k, --kb <ids>", "Comma-separated knowledge base IDs", list)
      .option("--labels <labels>", "Comma-separated labels", list)
      .addOption(new Option("-m, --mode <mode>", "Retrieval mode").choices(KB_SEARCH_MODES));
  type SearchOpts = ProjectOpts & {
    scope?: KbScope;
    kb?: string[];
    labels?: string[];
    mode?: KbSearchMode;
  };
  const filters = (o: SearchOpts) => ({
    ...(o.scope ? { scope: o.scope } : {}),
    ...(o.kb ? { kb_ids: o.kb } : {}),
    ...(o.labels ? { labels: o.labels } : {}),
    ...(o.mode ? { mode: o.mode } : {}),
  });

  searchOptions(cmd.command("search <query>").description("Search documents (cited passages)"))
    .option("-l, --limit <n>", "Max documents", "10")
    .action(async (query: string, opts: SearchOpts & { limit: string }) => {
      const client = await kbClient(opts);
      const r = unwrap(
        await client.kb.search({ query, limit: Number(opts.limit), ...filters(opts) }),
      );
      if (isJson()) return jsonOut(r);
      if (r.degraded) console.log(`(${r.degraded})`);
      if (!r.hits.length) return console.log("No documents found.");
      for (const h of r.hits) {
        console.log(`• ${h.title}  [${h.kb_name}]  ${h.path}  ${h.document_id}`);
        for (const p of h.passages.slice(0, 2)) {
          const where = p.heading_path.length ? ` (${p.heading_path.join(" > ")})` : "";
          console.log(`  ${p.citation}${where}: ${flat(p.snippet).slice(0, 160)}`);
        }
      }
    });

  searchOptions(
    cmd.command("evidence <query>").description("Budgeted, cited evidence pack for a question"),
  )
    .option("-b, --budget <tokens>", "Approximate token budget", "6000")
    .action(async (query: string, opts: SearchOpts & { budget: string }) => {
      const client = await kbClient(opts);
      const pack = unwrap(
        await client.kb.evidence({ query, token_budget: Number(opts.budget), ...filters(opts) }),
      );
      if (isJson()) return jsonOut(pack);
      if (!pack.items.length) return console.log(pack.note ?? "No evidence found.");
      for (const i of pack.items) {
        const derived = i.derived ? " (agent-derived)" : "";
        console.log(`\n[${i.citation}] ${i.title} r${i.revision}${derived}`);
        console.log(i.text);
      }
      if (pack.note) console.log(`\n${pack.note}`);
    });

  cmd
    .command("add <kb> [files...]")
    .description(
      "Upload files (Markdown/text uploads are editable) or fetch an immutable cited source with --url",
    )
    .option("--url <url>", "Fetch this web page into the knowledge base")
    .option("-t, --title <title>", "Title (single file only)")
    .option("--path <path>", "Path in the knowledge base, e.g. runbooks/deploy.md (single file)")
    .option("--labels <labels>", "Comma-separated labels", list)
    .option("-d, --description <text>", "Description")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(
      async (
        ref: string,
        files: string[],
        opts: ProjectOpts & {
          url?: string;
          title?: string;
          path?: string;
          labels?: string[];
          description?: string;
        },
      ) => {
        if (opts.url && files.length) fail("Use --url or files, not both");
        if (!opts.url && !files.length) fail("Give files to upload or --url <url>");
        if (files.length > 1 && (opts.title || opts.path))
          fail("--title and --path apply to a single file");
        const client = await kbClient(opts, true);
        const kbId = await resolveKb(client, ref, opts);
        if (opts.url) {
          const doc = unwrap(
            await client.kb.addUrl(kbId, {
              url: opts.url,
              ...(opts.title ? { title: opts.title } : {}),
              ...(opts.path ? { path: opts.path } : {}),
              ...(opts.labels ? { labels: opts.labels } : {}),
              ...(opts.description ? { description: opts.description } : {}),
            }),
          );
          if (isJson()) return jsonOut({ documents: [doc], failed: 0 });
          return console.log(`${doc.id}  ${doc.path}  ${doc.parse_state}/${doc.index_state}`);
        }
        const results = [];
        let failed = 0;
        for (const file of files) {
          const full = resolve(file);
          if (!statSync(full, { throwIfNoEntry: false })?.isFile()) {
            console.error(`Skipped ${file}: not a file`);
            failed++;
            continue;
          }
          const r = await client.kb.upload(kbId, {
            file: new Blob([readFileSync(full)]),
            name: basename(full),
            ...(opts.title ? { title: opts.title } : {}),
            ...(opts.path ? { path: opts.path } : {}),
            ...(opts.labels ? { labels: opts.labels } : {}),
            ...(opts.description ? { description: opts.description } : {}),
          });
          if (r.error || !r.data) {
            console.error(`Failed ${file}: ${r.error?.error ?? "no response"}`);
            failed++;
            continue;
          }
          results.push(r.data);
          if (!isJson())
            console.log(
              `${r.data.id}  ${r.data.path}  ${r.data.parse_state}/${r.data.index_state}`,
            );
        }
        if (isJson()) jsonOut({ documents: results, failed });
        if (failed) process.exit(1);
      },
    );

  cmd
    .command("rm <document>")
    .description("Delete a document (its revisions and stored originals)")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      unwrap(await client.kb.removeDocument(id));
      console.log(`Deleted ${id}`);
    });

  cmd
    .command("reparse <document>")
    .description("Parse an uploaded file again (after enabling Docling or a failure)")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      const doc = unwrap(await client.kb.reparse(id));
      if (isJson()) return jsonOut(doc);
      console.log(`${doc.id} queued (${doc.parse_state})`);
    });

  cmd
    .command("refetch <document>")
    .description(
      "Fetch a URL source again to pick up changes (a changed page becomes a new revision)",
    )
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      const doc = unwrap(await client.kb.refetch(id));
      if (isJson()) return jsonOut(doc);
      console.log(
        `${doc.id}  ${doc.path}  r${doc.revision}  ${doc.parse_state}/${doc.index_state}`,
      );
    });

  cmd
    .command("history <document>")
    .description("Revision history of a document")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts);
      const { revisions } = unwrap(await client.kb.revisions(id));
      if (isJson()) return jsonOut({ revisions });
      for (const r of revisions)
        console.log(
          `r${r.revision}  ${date(r.created_at)}  ${r.actor} (${r.source})  ${r.note || ""}`,
        );
    });

  cmd
    .command("usage <id>")
    .description("Reads by source (mcp/api/cli/ui) for a knowledge base, or a document with --doc")
    .option("--doc", "The ID is a document")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts & { doc?: boolean }) => {
      const client = await kbClient(opts);
      const u = unwrap(
        opts.doc
          ? await client.kb.documentUsage(id)
          : await client.kb.usage(await resolveKb(client, id, opts)),
      );
      if (isJson()) return jsonOut(u);
      console.log(
        `reads ${u.reads}  exposures ${u.exposures}  sessions ${u.distinct_sessions}  7d ${u.window.days_7}  30d ${u.window.days_30}`,
      );
      for (const [source, kinds] of Object.entries(u.totals)) {
        const reads = kinds.fetch + kinds.cited;
        if (!reads && !kinds.search_hit) continue;
        const last = u.last_read_at[source as keyof typeof u.last_read_at];
        console.log(
          `  ${source.padEnd(4)} reads ${reads} (fetch ${kinds.fetch}, cited ${kinds.cited})  search hits ${kinds.search_hit}  last ${date(last)}`,
        );
      }
    });

  cmd
    .command("lines <document> [start] [end]")
    .description("Numbered lines of a document, for reading before a partial edit")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(
      async (id: string, start: string | undefined, end: string | undefined, opts: ProjectOpts) => {
        const client = await kbClient(opts);
        const r = unwrap(
          await client.kb.lines(
            id,
            start ? Number(start) : undefined,
            end ? Number(end) : undefined,
          ),
        );
        if (isJson()) return jsonOut(r);
        console.log(
          `${r.title}  (${r.path})  r${r.revision}  lines ${r.start_line}-${r.end_line} of ${r.total_lines}`,
        );
        if (r.text) console.log(r.text);
      },
    );

  const comment = cmd
    .command("comment")
    .description("Comments on a knowledge base or document; its digest handles open ones first");
  comment
    .command("list <kb>")
    .description("Comments, open first")
    .option("--doc <document>", "Only this document's comments")
    .addOption(new Option("-s, --status <status>", "Only this status").choices(KB_COMMENT_STATUSES))
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts & { doc?: string; status?: KbCommentStatus }) => {
      const client = await kbClient(opts);
      const { comments } = unwrap(
        await client.kb.comments(await resolveKb(client, ref, opts), {
          ...(opts.doc ? { document_id: opts.doc } : {}),
          ...(opts.status ? { status: opts.status } : {}),
        }),
      );
      if (isJson()) return jsonOut({ comments });
      if (!comments.length) return console.log("No comments.");
      for (const c of comments) {
        const on = c.document_title ? ` on "${c.document_title}"` : "";
        console.log(`${c.id} [${c.status}] ${c.author} (${c.source})${on}  ${date(c.created_at)}`);
        console.log(`  ${flat(c.body)}`);
        if (c.reply) console.log(`  -> ${c.resolved_by ?? "?"}: ${flat(c.reply)}`);
      }
    });
  comment
    .command("add <kb> <body>")
    .description("Comment on a knowledge base, or one document with --doc")
    .option("--doc <document>", "Comment on this document")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, body: string, opts: ProjectOpts & { doc?: string }) => {
      const client = await kbClient(opts, true);
      const c = unwrap(
        await client.kb.addComment(await resolveKb(client, ref, opts), {
          body,
          ...(opts.doc ? { document_id: opts.doc } : {}),
        }),
      );
      if (isJson()) return jsonOut(c);
      console.log(`Added comment ${c.id}`);
    });
  for (const status of ["resolved", "dismissed"] as const)
    comment
      .command(`${status === "resolved" ? "resolve" : "dismiss"} <comment> <reply>`)
      .description(`Mark a comment ${status}, with one reply`)
      .addOption(projectOption())
      .option("--no-project", "Global knowledge bases only")
      .action(async (id: string, reply: string, opts: ProjectOpts) => {
        const client = await kbClient(opts, true);
        const c = unwrap(await client.kb.closeComment(id, { status, reply }));
        if (isJson()) return jsonOut(c);
        console.log(`Comment ${c.id} is ${c.status}`);
      });
  comment
    .command("reopen <comment>")
    .description("Reopen a closed comment")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      const c = unwrap(await client.kb.reopenComment(id));
      if (isJson()) return jsonOut(c);
      console.log(`Comment ${c.id} is ${c.status}`);
    });

  const digest = cmd
    .command("digest")
    .description("An agent that keeps a knowledge base current, run as a cron or manual job");
  digest
    .command("show <kb>")
    .description("The knowledge base's digest")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts) => {
      const client = await kbClient(opts);
      const kb = await findKb(client, ref, opts);
      const project = await owner(client, kb.project_id);
      if (!isJson()) console.log(`${kb.name} [${project ? `project: ${project}` : "global"}]`);
      const { digest: d } = unwrap(await client.kb.digest(kb.id));
      if (isJson()) return jsonOut({ digest: d, project });
      if (!d) return console.log("No digest. Add one with 'orc kb digest set <kb>'.");
      printDigest(d);
    });
  digest
    .command("template")
    .description("Print the starter digest instructions")
    .action(async () => {
      const client = await kbClient({ project: false });
      const t = unwrap(await client.kb.digestTemplate());
      if (isJson()) return jsonOut(t);
      console.log(t.instructions);
    });
  digest
    .command("set <kb>")
    .description(
      "Add or change a digest; a new one starts from the template, daily at 03:00, on the default backend",
    )
    .option(
      "-b, --backend <name>",
      "Digest backend (one that cannot enforce a tool whitelist runs the digest without it)",
    )
    .option("--cron <expr>", "Run on this cron schedule")
    .option("--manual", "Run only when started")
    .option("--min-items <count>", "Minimum pending items for a scheduled run (1–30, default 1)")
    .option(
      "--max-age-minutes <minutes>",
      "Run at the next check once the oldest item reaches this age (1–10080, default 1440)",
    )
    .option("-i, --instructions <file>", "Read the instructions from a file")
    .option("--enable", "Let the schedule run")
    .option("--disable", "Pause the schedule")
    .option("--timeout <secs>", "Run timeout in seconds")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(
      async (
        ref: string,
        opts: ProjectOpts & {
          backend?: string;
          cron?: string;
          manual?: boolean;
          minItems?: string;
          maxAgeMinutes?: string;
          instructions?: string;
          enable?: boolean;
          disable?: boolean;
          timeout?: string;
        },
      ) => {
        if (opts.cron && opts.manual) fail("Use --cron or --manual, not both");
        if (opts.enable && opts.disable) fail("Use --enable or --disable, not both");
        const client = await kbClient(opts, true);
        const d = unwrap(
          await client.kb.setDigest(await resolveKb(client, ref, opts), {
            ...(opts.backend ? { backend: opts.backend } : {}),
            ...(opts.cron ? { schedule: { type: "cron" as const, cron: opts.cron } } : {}),
            ...(opts.manual ? { schedule: { type: "manual" as const } } : {}),
            ...(opts.minItems !== undefined ? { min_items: Number(opts.minItems) } : {}),
            ...(opts.maxAgeMinutes !== undefined
              ? { max_age_minutes: Number(opts.maxAgeMinutes) }
              : {}),
            ...(opts.instructions
              ? { instructions: readFileSync(resolve(opts.instructions), "utf8") }
              : {}),
            ...(opts.enable ? { enabled: true } : opts.disable ? { enabled: false } : {}),
            ...(opts.timeout ? { timeout_secs: Number(opts.timeout) } : {}),
          }),
        );
        if (isJson()) return jsonOut(d);
        printDigest(d);
      },
    );
  digest
    .command("run <kb>")
    .description("Start a digest run now")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      const r = unwrap(await client.kb.runDigest(await resolveKb(client, ref, opts)));
      if (isJson()) return jsonOut(r);
      console.log(`Started run ${r.run_id}`);
    });
  digest
    .command("runs <kb>")
    .description("Digest run history, newest first")
    .option("-l, --limit <n>", "How many", "20")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts & { limit: string }) => {
      const client = await kbClient(opts);
      const { runs } = unwrap(
        await client.kb.digestRuns(await resolveKb(client, ref, opts), Number(opts.limit)),
      );
      if (isJson()) return jsonOut({ runs });
      if (!runs.length) return console.log("No runs yet.");
      for (const r of runs) {
        const what = r.error ?? r.summary;
        console.log(
          `${r.run_id}  ${r.status}  ${date(r.started_at)}  ${r.trigger_by ?? ""}${r.session_id ? `  session ${r.session_id}` : ""}${what ? `  ${flat(what).slice(0, 120)}` : ""}`,
        );
      }
    });
  digest
    .command("rm <kb>")
    .description("Remove the digest and its job (documents are kept)")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      unwrap(await client.kb.removeDigest(await resolveKb(client, ref, opts)));
      console.log("Digest removed");
    });

  const sources = cmd
    .command("sources")
    .description("Local folders copied in and kept in sync until edited in ORC");
  sources
    .command("list <kb>")
    .description("List registered folders")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, opts: ProjectOpts) => {
      const client = await kbClient(opts);
      const r = unwrap(await client.kb.sources(await resolveKb(client, ref, opts)));
      if (isJson()) return jsonOut(r);
      if (!r.sources.length) return console.log("No folders registered.");
      for (const s of r.sources)
        console.log(
          `${s.id}  ${s.root_path}  ${s.pattern}  ${s.document_count} docs  scanned ${date(s.last_scan_at)}${s.last_error ? `  error: ${s.last_error}` : ""}`,
        );
    });
  sources
    .command("add <kb> <dir>")
    .description(
      "Register a folder; files are copied in and rescanned periodically (the folder is never written)",
    )
    .option("--pattern <glob>", "Files to include, relative glob")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (ref: string, dir: string, opts: ProjectOpts & { pattern?: string }) => {
      const client = await kbClient(opts, true);
      const r = unwrap(
        await client.kb.addSource(await resolveKb(client, ref, opts), {
          root_path: resolve(dir),
          ...(opts.pattern ? { pattern: opts.pattern } : {}),
        }),
      );
      if (isJson()) return jsonOut(r);
      console.log(`${r.source.id}  ${r.source.root_path}`);
      printScan(r.scan);
    });
  sources
    .command("scan <source>")
    .description("Rescan a registered folder now")
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      const scan = unwrap(await client.kb.scanSource(id));
      if (isJson()) return jsonOut(scan);
      printScan(scan);
    });
  sources
    .command("rm <source>")
    .description(
      "Stop syncing a folder: unedited copies are removed, edited copies stay as documents (the folder itself is untouched)",
    )
    .addOption(projectOption())
    .option("--no-project", "Global knowledge bases only")
    .action(async (id: string, opts: ProjectOpts) => {
      const client = await kbClient(opts, true);
      unwrap(await client.kb.removeSource(id));
      console.log(`Stopped syncing ${id}`);
    });

  cmd
    .command("status")
    .description("Counts, background jobs, embeddings and parsers")
    .action(async () => {
      const client = await kbClient({ project: false });
      const s = unwrap(await client.kb.status());
      if (isJson()) return jsonOut(s);
      console.log(`root        ${s.root}`);
      console.log(
        `content     ${s.knowledge_bases} knowledge bases, ${s.documents} documents, ${s.chunks} passages`,
      );
      console.log(
        `jobs        ${s.jobs.queued} queued, ${s.jobs.running} running, ${s.jobs.failed} failed`,
      );
      const e = s.embedding;
      console.log(
        `embeddings  ${e.provider === "none" ? "off (full-text search only)" : `${e.provider} ${e.model ?? ""} ${e.ready ? "ready" : `pending ${e.pending_chunks}`} ${e.vector_backend ?? ""}`}${e.detail ? ` - ${e.detail}` : ""}`,
      );
      for (const p of s.parsers)
        console.log(
          `parser      ${p.id}@${p.version} ${p.installed ? (p.enabled ? "enabled" : "installed, disabled") : "not installed"}`,
        );
    });

  cmd
    .command("settings")
    .description("Show or change parser and embedding settings")
    .option("--parser <id>", "Default parser: auto|basic|docling")
    .addOption(
      new Option("--embedding-provider <p>", "Embeddings provider").choices([
        "none",
        "ollama",
        "openai",
      ]),
    )
    .option("--embedding-model <model>", "Embedding model")
    .option("--embedding-url <url>", "Embedding API base URL")
    .option("--embedding-key <key>", "Embedding API key ('' clears)")
    .action(
      async (opts: {
        parser?: string;
        embeddingProvider?: "none" | "ollama" | "openai";
        embeddingModel?: string;
        embeddingUrl?: string;
        embeddingKey?: string;
      }) => {
        const client = await kbClient({ project: false });
        const embedding = {
          ...(opts.embeddingProvider ? { provider: opts.embeddingProvider } : {}),
          ...(opts.embeddingModel ? { model: opts.embeddingModel } : {}),
          ...(opts.embeddingUrl ? { base_url: opts.embeddingUrl } : {}),
          ...(opts.embeddingKey !== undefined ? { api_key: opts.embeddingKey || null } : {}),
        };
        const changed = opts.parser || Object.keys(embedding).length;
        const s = unwrap(
          changed
            ? await client.kb.updateSettings({
                ...(opts.parser ? { parser: opts.parser } : {}),
                ...(Object.keys(embedding).length ? { embedding } : {}),
              })
            : await client.kb.settings(),
        );
        if (isJson()) return jsonOut(s);
        console.log(`root         ${s.root}`);
        console.log(`parser       ${s.parser}${s.docling_enabled ? " (docling enabled)" : ""}`);
        const e = s.embedding;
        console.log(
          `embedding    ${e.provider}${e.model ? ` ${e.model}` : ""}${e.base_url ? ` @ ${e.base_url}` : ""}${e.api_key_set ? " (key set)" : ""}`,
        );
        console.log(`max upload   ${Math.round(s.max_upload_bytes / 1024 / 1024)} MB`);
        if (s.env_overrides.length) console.log(`env override ${s.env_overrides.join(", ")}`);
      },
    );

  const docling = cmd.command("docling").description("Optional Docling parser (PDF layout, OCR)");
  docling
    .command("status")
    .description("Install state")
    .action(async () => {
      const client = await kbClient({ project: false });
      const r = unwrap(await client.kb.parsers());
      if (isJson()) return jsonOut(r);
      const d = r.parsers.find((p) => p.id === "docling");
      console.log(
        `docling  ${d?.installed ? `installed ${d.version}` : "not installed"}  ${r.docling.state}${r.docling.step ? ` - ${r.docling.step}` : ""}`,
      );
      if (r.docling.error) console.log(`error: ${r.docling.error}`);
    });
  docling
    .command("install")
    .description("Download and install Docling into the knowledge root (runs in the daemon)")
    .action(async () => {
      const client = await kbClient({ project: false });
      const r = unwrap(await client.kb.installDocling());
      if (isJson()) return jsonOut(r);
      console.log(`Install ${r.state}. Follow with: orc kb docling status`);
    });
  docling
    .command("remove")
    .description("Uninstall Docling; documents keep their parsed text")
    .action(async () => {
      const client = await kbClient({ project: false });
      unwrap(await client.kb.uninstallDocling());
      console.log("Docling removed.");
    });

  return cmd;
}

function printScan(s: {
  added: number;
  updated: number;
  missing: number;
  unchanged: number;
  errors: string[];
}) {
  console.log(
    `scan: ${s.added} added, ${s.updated} updated, ${s.missing} missing, ${s.unchanged} unchanged`,
  );
  for (const e of s.errors) console.log(`  ${e}`);
}

/** Hidden: parser subprocess entry for bundled and compiled builds. */
export function kbParserWorkerCommand() {
  return new Command(PARSER_WORKER_COMMAND)
    .argument("<request>")
    .action(async (request: string) => process.exit(await runParserWorker(request)));
}

function printDigest(d: KbDigest) {
  const when = d.schedule.type === "cron" ? `cron "${d.schedule.cron}"` : "manual";
  console.log(
    `backend ${d.backend}  ${when}  ${d.enabled ? "enabled" : "paused"}  timeout ${d.timeout_secs}s  job ${d.job_id}`,
  );
  console.log(`scheduled batch  minimum ${d.min_items}  maximum age ${d.max_age_minutes} min`);
  if (d.last_run)
    console.log(
      `last run    ${d.last_run.status} ${date(d.last_run.at)}${d.last_run.note ? `  ${flat(d.last_run.note)}` : ""}`,
    );
  console.log(`last success ${date(d.last_success_at)}  open comments ${d.open_comments}`);
  console.log();
  console.log(d.instructions);
}
