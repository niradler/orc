/**
 * Document-ranking eval for knowledge search (niradler/orc#805).
 *
 * Indexes ORC's own docs/docs pages (short focused pages next to four very long reference pages)
 * with a real embedding provider, runs paraphrase queries with known target pages, and reports
 * hit@1, hit@5 and MRR for each mode and each document-scoring candidate.
 *
 *   bun packages/knowledge/scripts/ranking-eval.ts                     # Ollama qwen3-embedding:0.6b
 *   ORC_EVAL_MODEL=nomic-embed-text bun packages/knowledge/scripts/ranking-eval.ts
 *
 * Not part of CI: it needs a running embedding provider.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrcConfigSchema } from "@orcai/core/config";
import type { KbCallContext } from "@orcai/core/kb";
import { createTestDb, getSqlite } from "@orcai/db";
import { createEmbeddingProvider } from "../src/embeddings.js";
import { documentScore } from "../src/search.js";
import { KnowledgeService } from "../src/service.js";

const QUERIES: [string, string[]][] = [
  ["move my running agent conversation to a different machine", ["session-handoff"]],
  ["a shell command is asking me to type a password, where do I enter it", ["command-requests"]],
  ["make my phone buzz when an agent is waiting on me", ["notifications"]],
  ["run a dev server and look at the preview next to my shell", ["terminal-workspace"]],
  ["stop agents from running dangerous shell commands", ["agent-rules"]],
  ["switch to another LLM in a conversation that is already running", ["live-sessions"]],
  ["the agent asked me a yes or no question, where do I reply", ["human-requests"]],
  ["push a to-do through implementation and code review automatically", ["task-flows"]],
  ["bundle an agent setup so a teammate can import it", ["agent-packages"]],
  ["use the orchestration tools from inside the opencode plugin", ["opencode"]],
  ["integrate the pi coding agent", ["pi"]],
  ["host it on my own VPS and connect from my laptop", ["self-hosted"]],
  ["back up and restore the server data", ["self-hosted"]],
  ["download the build for an M1 mac", ["install"]],
  ["teach agents reusable procedures written as SKILL.md files", ["skills"]],
  ["explain the main building blocks like projects, sessions and memory", ["concepts"]],
  ["what should I do right after installing for my first session", ["quick-start"]],
  ["ask the assistant to delegate a focused investigation", ["assistant"]],
  ["hook up claude code to the MCP server", ["connect-agents"]],
  ["use the dashboard from my phone browser", ["desktop-and-web"]],
  ["record a decision so the next agent can find it later", ["usage-guide"]],
  ["high level overview of what this product can automate", ["what-is-orc"]],
  ["page through REST list endpoints with a cursor", ["api"]],
  [
    "environment variable for the database path and listening port",
    ["configuration", "self-hosted"],
  ],
  ["run code that calls several tools in one go in meta mode", ["mcp"]],
  ["terminal command flags to create a task", ["cli"]],
  ["route models through Bedrock or a LiteLLM proxy", ["configuration"]],
  ["which header carries the bearer token on HTTP calls", ["api"]],
  ["docker compose but let agents run on the host machine", ["install"]],
  ["postpone an approval request until later", ["human-requests"]],
];

type Variant = {
  name: string;
  score: (sortedDesc: number[]) => number;
  perDocument?: number;
  shipped?: boolean;
};
const sumNext = (s: number[], k: number) => s.slice(1, 1 + k).reduce((a, b) => a + b, 0);
const VARIANTS: Variant[] = [
  { name: "old: best + 0.1*sum(all others)", score: (s) => (s[0] ?? 0) + 0.1 * sumNext(s, 1e9) },
  { name: "max-sim (best chunk only)", score: (s) => s[0] ?? 0 },
  { name: "best + 0.1*sum(next 2)", score: (s) => (s[0] ?? 0) + 0.1 * sumNext(s, 2) },
  { name: "best*(1+0.1*log(1+extra))", score: (s) => (s[0] ?? 0) * (1 + 0.1 * Math.log(s.length)) },
  { name: "best + 0.02*sum(next 3)", score: (s) => (s[0] ?? 0) + 0.02 * sumNext(s, 3) },
  { name: "max-sim, 3 candidates per doc", score: (s) => s[0] ?? 0, perDocument: 3 },
  { name: "shipped documentScore()", score: (s) => s[0] ?? 0, shipped: true },
];

const RRF_K = 60;
const CANDIDATES = 60;
const ctx: KbCallContext = { source: "ui", actor: {} };

const root = mkdtempSync(join(tmpdir(), "orc-kb-eval-"));
try {
  const model = process.env.ORC_EVAL_MODEL ?? "qwen3-embedding:0.6b";
  const base = OrcConfigSchema.parse({}).knowledge;
  const config = {
    ...base,
    root,
    embedding: { ...base.embedding, provider: "ollama" as const, model },
  };
  const embedder = createEmbeddingProvider(config.embedding);
  if (!embedder) throw new Error("no embedder");
  const svc = await KnowledgeService.open({
    db: getSqlite(createTestDb()),
    config: () => config,
    root,
    embedder,
  });
  svc.start();
  const kb = svc.createKb(ctx, { name: "ORC docs", project_id: null });
  const dir = join(import.meta.dir, "../../../docs/docs");
  const docIdBySlug = new Map<string, string>();
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
    const content = readFileSync(join(dir, f), "utf8");
    const title = /^# (.+)$/m.exec(content)?.[1] ?? f;
    const doc = svc.createDocument(ctx, kb.id, { title, content, path: f });
    docIdBySlug.set(f.replace(/\.md$/, ""), doc.id);
  }
  await svc.jobs.idle();
  const idx = svc.engine.idx;
  const chunkCount = new Map<string, number>();
  for (const [slug, id] of docIdBySlug) chunkCount.set(slug, idx.documentChunks(id).length);
  const slugById = new Map([...docIdBySlug].map(([s, id]) => [id, s]));
  console.log(
    `model ${model}; ${docIdBySlug.size} documents, ${[...chunkCount.values()].reduce((a, b) => a + b, 0)} chunks; longest:`,
    [...chunkCount]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([s, n]) => `${s}=${n}`)
      .join(" "),
  );

  const filter = { kb_ids: [kb.id] };
  const vectors = await embedder.embed(
    QUERIES.map(([q]) => q),
    "query",
  );
  const rows: string[][] = [];
  const topOffenders = new Map<string, number>();
  for (const mode of ["lexical", "semantic", "hybrid"] as const) {
    for (const v of VARIANTS) {
      let hit1 = 0;
      let hit5 = 0;
      let rr = 0;
      QUERIES.forEach(([q, targets], qi) => {
        const fused = new Map<number, number>();
        const add = (ids: number[]) =>
          ids.forEach((id, rank) => {
            fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
          });
        if (mode !== "semantic")
          add(idx.lexical(q, filter, CANDIDATES, v.perDocument).map((h) => h.id));
        if (mode !== "lexical")
          add(
            idx
              .semantic(vectors[qi] ?? [], embedder.profile, filter, CANDIDATES, v.perDocument)
              .map((h) => h.id),
          );
        const perDoc = new Map<string, number[]>();
        for (const c of idx.getChunks([...fused.keys()])) {
          const list = perDoc.get(c.document_id) ?? [];
          list.push(fused.get(c.id) ?? 0);
          perDoc.set(c.document_id, list);
        }
        const ranking = [...perDoc]
          .map(([id, s]) => ({
            slug: slugById.get(id) ?? id,
            score: (v.shipped ? (x: number[]) => documentScore(x, mode) : v.score)(
              s.sort((a, b) => b - a),
            ),
          }))
          .sort((a, b) => b.score - a.score)
          .map((r) => r.slug);
        const pos = ranking.findIndex((s) => targets.includes(s));
        if (pos === 0) hit1++;
        if (pos >= 0 && pos < 5) hit5++;
        if (pos >= 0) rr += 1 / (pos + 1);
        if (v === VARIANTS[0] && mode === "semantic" && pos !== 0 && ranking[0])
          topOffenders.set(ranking[0], (topOffenders.get(ranking[0]) ?? 0) + 1);
      });
      rows.push([
        mode,
        v.name,
        `${hit1}/${QUERIES.length}`,
        `${hit5}/${QUERIES.length}`,
        (rr / QUERIES.length).toFixed(2),
      ]);
    }
  }
  console.log(["mode", "variant", "hit@1", "hit@5", "MRR"].join(" | "));
  for (const r of rows) console.log(r.join(" | "));
  console.log("old formula, semantic: wrong #1 documents", Object.fromEntries(topOffenders));

  // End to end through the real Searcher, so the shipped code path is what gets measured.
  for (const mode of ["lexical", "semantic", "hybrid"] as const) {
    let hit5 = 0;
    let rr = 0;
    for (const [q, targets] of QUERIES) {
      const res = await svc.search(ctx, { query: q, mode, limit: 10 });
      const pos = res.hits.findIndex((h) => targets.includes(slugById.get(h.document_id) ?? ""));
      if (pos >= 0 && pos < 5) hit5++;
      if (pos >= 0) rr += 1 / (pos + 1);
    }
    console.log(
      `svc.search ${mode}: hit@5 ${hit5}/${QUERIES.length} MRR ${(rr / QUERIES.length).toFixed(2)}`,
    );
  }
  await svc.stop();
  svc.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
// Provider keep-alive sockets can hold the process open after the report.
process.exit(0);
