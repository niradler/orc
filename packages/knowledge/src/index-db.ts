import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ParsedBlock } from "@orcai/core/kb";
import type { Chunk } from "./chunker.js";
import {
  cosineDistance,
  decodeVector,
  encodeVector,
  loadVectorBackend,
  type VectorBackend,
  validateVector,
} from "./vector.js";

const INDEX_SCHEMA_VERSION = 2;

function rankedChunksSql(query: string, metric: "score" | "distance", perDocument?: number) {
  if (!perDocument) return `${query} ORDER BY ${metric}, id LIMIT ?`;
  return `WITH candidates AS MATERIALIZED (${query}), ranked AS (
    SELECT id, document_id, ${metric}, row_number() OVER (
      PARTITION BY document_id ORDER BY ${metric}, id
    ) AS position FROM candidates
  ) SELECT id, document_id, ${metric} FROM ranked WHERE position <= ? ORDER BY ${metric}, id LIMIT ?`;
}

export type IndexedChunk = {
  id: number;
  document_id: string;
  kb_id: string;
  revision: number;
  ordinal: number;
  title: string;
  heading_path: string[];
  locator: ParsedBlock["locator"] | null;
  text: string;
  labels: string[];
  media_type: string;
};

export type ChunkFilter = {
  kb_ids: string[];
  labels?: string[];
  media_types?: string[];
  document_family?: string | undefined;
  after?: string | undefined;
  before?: string | undefined;
};
export type DocumentIndexInput = {
  document_id: string;
  kb_id: string;
  revision: number;
  title: string;
  labels: string[];
  media_type: string;
  chunks: (Chunk & { turn_time?: string | null })[];
};

type ChunkRow = Omit<IndexedChunk, "heading_path" | "locator" | "labels"> & {
  heading_path: string;
  locator: string | null;
  labels: string;
};

const toChunk = (r: ChunkRow): IndexedChunk => ({
  ...r,
  heading_path: JSON.parse(r.heading_path) as string[],
  locator: r.locator ? (JSON.parse(r.locator) as IndexedChunk["locator"]) : null,
  labels: JSON.parse(r.labels) as string[],
});

/** What gets embedded: the title and heading trail give short passages their context. */
export const embeddingInput = (c: Pick<IndexedChunk, "title" | "heading_path" | "text">) =>
  [c.title, c.heading_path.join(" > "), c.text].filter(Boolean).join("\n\n");

export const inputHash = (text: string) => createHash("sha256").update(text).digest("hex");

// Only the relaxed OR fallback drops English filler when meaningful terms remain.
// Strict matching, all-filler queries, identifiers and other languages retain their terms.
const QUERY_FILLER = new Set(
  "a an the and or of to in on for from with by at is are was were be been this that these those it its as do does did how what when where why which who can could should would will i we you they he she my our your their".split(
    " ",
  ),
);

/** FTS5 query from free text: every term quoted (no syntax injection), last term as a prefix. */
export function ftsQuery(query: string, op: "AND" | "OR"): string | null {
  let terms = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 32) ?? [];
  if (op === "OR") {
    const meaningful = terms.filter((term) => !QUERY_FILLER.has(term.toLowerCase()));
    if (meaningful.length) terms = meaningful;
  }
  if (!terms.length) return null;
  return terms
    .map((t, i) => `"${t}"${i === terms.length - 1 && t.length >= 3 ? "*" : ""}`)
    .join(` ${op} `);
}

/**
 * Rebuildable search index (chunks, FTS5, vectors, embedding cache) at <knowledge root>/index.db.
 * orc.db stays authoritative; losing this file only costs a reindex.
 */
export class IndexDb {
  readonly db: Database;
  backend: VectorBackend = "exact-scan";
  backendDetail: string | undefined;

  private constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;",
    );
    const version = (this.db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version;
    if (version !== 0 && version !== INDEX_SCHEMA_VERSION) {
      // Derived data only: drop and let reconcile() requeue every document.
      this.db.exec(
        "DROP TABLE IF EXISTS chunk_vectors; DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS embed_cache;",
      );
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        document_id TEXT NOT NULL,
        kb_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        ordinal INTEGER NOT NULL,
        title TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        locator TEXT,
        text TEXT NOT NULL,
        labels TEXT NOT NULL,
        media_type TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        turn_time TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chunks_doc_idx ON chunks(document_id, ordinal);
      CREATE INDEX IF NOT EXISTS chunks_hash_idx ON chunks(input_hash);
      CREATE INDEX IF NOT EXISTS chunks_kb_idx ON chunks(kb_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        title, headings, labels, text, tokenize = 'unicode61 remove_diacritics 2'
      );
      -- A rowid table on purpose: vectors are kilobytes, and WITHOUT ROWID rows that large
      -- spill to overflow pages that made each KNN scan ~9x slower.
      CREATE TABLE IF NOT EXISTS chunk_vectors (
        chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
        profile TEXT NOT NULL,
        embedding BLOB NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS chunk_vectors_key ON chunk_vectors(profile, chunk_id);
      CREATE INDEX IF NOT EXISTS chunk_vectors_chunk_idx ON chunk_vectors(chunk_id);
      CREATE TABLE IF NOT EXISTS embed_cache (
        profile TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        embedding BLOB NOT NULL,
        PRIMARY KEY (profile, input_hash)
      ) WITHOUT ROWID;
      PRAGMA user_version = ${INDEX_SCHEMA_VERSION};
    `);
  }

  static async open(path: string): Promise<IndexDb> {
    const idx = new IndexDb(path);
    if (!idx.db.query("SELECT 1 FROM pragma_table_info('chunks') WHERE name = 'turn_time'").get()) {
      idx.db.transaction(() => {
        idx.db.exec("ALTER TABLE chunks ADD COLUMN turn_time TEXT");
        idx.db.run("UPDATE chunks SET revision = 0 WHERE media_type = ?", [
          "application/x-orc-session",
        ]);
      })();
    }
    const { backend, detail } = await loadVectorBackend(idx.db);
    idx.backend = backend;
    idx.backendDetail = detail;
    return idx;
  }

  close() {
    this.db.close();
  }

  /** Replaces a document's chunks atomically; unchanged passages keep their cached embeddings. */
  replaceDocument(doc: DocumentIndexInput) {
    const insert = this.db.query(
      `INSERT INTO chunks (document_id, kb_id, revision, ordinal, title, heading_path, locator, text, labels, media_type, input_hash, turn_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const fts = this.db.query(
      "INSERT INTO chunks_fts (rowid, title, headings, labels, text) VALUES (?, ?, ?, ?, ?)",
    );
    this.db.transaction(() => {
      this.deleteDocument(doc.document_id);
      for (const c of doc.chunks) {
        const hash = inputHash(embeddingInput({ ...c, title: doc.title }));
        const res = insert.run(
          doc.document_id,
          doc.kb_id,
          doc.revision,
          c.ordinal,
          doc.title,
          JSON.stringify(c.heading_path),
          c.locator ? JSON.stringify(c.locator) : null,
          c.text,
          JSON.stringify(doc.labels),
          doc.media_type,
          hash,
          c.turn_time ?? null,
        );
        const id = Number(res.lastInsertRowid);
        fts.run(id, doc.title, c.heading_path.join(" "), doc.labels.join(" "), c.text);
      }
    })();
  }

  // An FTS row marks a live chunk. Keep the source chunks for recovery but
  // withdraw every retrieval path, including shared-cache writes from late jobs.
  hideDocument(documentId: string) {
    this.db
      .transaction(() => {
        this.db.run(
          "DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE document_id = ?)",
          [documentId],
        );
        this.db.run(
          "DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)",
          [documentId],
        );
        this.db.run(
          `DELETE FROM embed_cache WHERE input_hash IN (SELECT input_hash FROM chunks WHERE document_id = ?)
        AND NOT EXISTS (SELECT 1 FROM chunks c JOIN chunks_fts f ON f.rowid = c.id WHERE c.input_hash = embed_cache.input_hash)`,
          [documentId],
        );
      })
      .immediate();
  }

  deleteDocument(documentId: string) {
    const ids = this.db.query("SELECT id FROM chunks WHERE document_id = ?").all(documentId) as {
      id: number;
    }[];
    if (!ids.length) return;
    const delFts = this.db.query("DELETE FROM chunks_fts WHERE rowid = ?");
    this.db.transaction(() => {
      for (const { id } of ids) delFts.run(id);
      this.db.run("DELETE FROM chunks WHERE document_id = ?", [documentId]);
    })();
  }

  deleteKb(kbId: string) {
    const docs = this.db
      .query("SELECT DISTINCT document_id FROM chunks WHERE kb_id = ?")
      .all(kbId) as { document_id: string }[];
    for (const d of docs) this.deleteDocument(d.document_id);
  }

  documentChunkCounts(): Map<string, number> {
    const rows = this.db
      .query("SELECT document_id, count(*) n FROM chunks GROUP BY document_id")
      .all() as { document_id: string; n: number }[];
    return new Map(rows.map((r) => [r.document_id, r.n]));
  }

  /** A mixed or superseded revision is not a usable projection of the current catalog. */
  documentRevisions(): Map<string, number> {
    const rows = this.db
      .query(
        "SELECT document_id, min(revision) AS revision FROM chunks GROUP BY document_id HAVING min(revision) = max(revision)",
      )
      .all() as { document_id: string; revision: number }[];
    return new Map(rows.map((row) => [row.document_id, row.revision]));
  }

  chunkCount(): number {
    return (this.db.query("SELECT count(*) n FROM chunks_fts").get() as { n: number }).n;
  }

  getChunks(ids: number[]): IndexedChunk[] {
    const unique = [...new Set(ids)];
    const chunks: IndexedChunk[] = [];
    for (let offset = 0; offset < unique.length; offset += 500) {
      const batch = unique.slice(offset, offset + 500);
      const rows = this.db
        .query(
          `SELECT c.* FROM chunks c JOIN chunks_fts f ON f.rowid=c.id WHERE c.id IN (${batch.map(() => "?").join(",")})`,
        )
        .all(...batch) as (ChunkRow & { input_hash?: string })[];
      chunks.push(...rows.map(({ input_hash: _, ...r }) => toChunk(r)));
    }
    return chunks;
  }

  documentChunks(documentId: string): IndexedChunk[] {
    const rows = this.db
      .query(
        "SELECT c.* FROM chunks c JOIN chunks_fts f ON f.rowid=c.id WHERE c.document_id = ? ORDER BY c.ordinal",
      )
      .all(documentId) as (ChunkRow & { input_hash?: string })[];
    return rows.map(({ input_hash: _, ...r }) => toChunk(r));
  }

  private filterSql(f: ChunkFilter, alias: string): { sql: string; params: string[] } {
    const parts = [`${alias}.kb_id IN (${f.kb_ids.map(() => "?").join(",")})`];
    const params = [...f.kb_ids];
    if (f.document_family) {
      parts.push(
        `(${alias}.document_id = ? OR substr(${alias}.document_id, 1, length(?) + 1) = ? || '@')`,
      );
      params.push(f.document_family, f.document_family, f.document_family);
    }
    if (f.after) {
      parts.push(`${alias}.turn_time >= ?`);
      params.push(new Date(f.after).toISOString());
    }
    if (f.before) {
      parts.push(`${alias}.turn_time < ?`);
      params.push(new Date(f.before).toISOString());
    }
    if (f.labels?.length) {
      parts.push(
        `EXISTS (SELECT 1 FROM json_each(${alias}.labels) WHERE value IN (${f.labels.map(() => "?").join(",")}))`,
      );
      params.push(...f.labels);
    }
    if (f.media_types?.length) {
      parts.push(`${alias}.media_type IN (${f.media_types.map(() => "?").join(",")})`);
      params.push(...f.media_types);
    }
    return { sql: parts.join(" AND "), params };
  }

  matchingDocuments(filter: ChunkFilter): string[] {
    if (!filter.kb_ids.length) return [];
    const { sql, params } = this.filterSql(filter, "c");
    return this.db
      .query<{ document_id: string }, string[]>(
        `SELECT DISTINCT document_id FROM chunks c JOIN chunks_fts live ON live.rowid = c.id WHERE ${sql}`,
      )
      .all(...params)
      .map((row) => row.document_id);
  }

  /** BM25 over title/headings/labels/text; AND first, widened to OR when AND is too narrow. */
  lexical(
    query: string,
    f: ChunkFilter,
    limit: number,
    perDocument?: number,
  ): { id: number; score: number }[] {
    if (!f.kb_ids.length) return [];
    const filter = this.filterSql(f, "c");
    const run = (q: string) =>
      this.db
        .query(
          rankedChunksSql(
            `SELECT c.id, c.document_id, bm25(chunks_fts, 4.0, 2.0, 2.0, 1.0) AS score
           FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
           WHERE chunks_fts MATCH ? AND ${filter.sql}`,
            "score",
            perDocument,
          ),
        )
        .all(q, ...filter.params, ...(perDocument ? [perDocument] : []), limit) as {
        id: number;
        document_id: string;
        score: number;
      }[];
    const cap = (hits: ReturnType<typeof run>) => {
      const counts = new Map<string, number>();
      return hits
        .filter((hit) => {
          if (!perDocument) return true;
          const count = counts.get(hit.document_id) ?? 0;
          counts.set(hit.document_id, count + 1);
          return count < perDocument;
        })
        .slice(0, limit)
        .map(({ id, score }) => ({ id, score }));
    };
    const and = ftsQuery(query, "AND");
    if (!and) return [];
    const hits = run(and);
    if (hits.length >= Math.min(limit, 5)) return cap(hits);
    const or = ftsQuery(query, "OR");
    if (!or || or === and) return cap(hits);
    const seen = new Set(hits.map((h) => h.id));
    return cap([...hits, ...run(or).filter((h) => !seen.has(h.id))]);
  }

  /** Exact cosine KNN over the eligible rows (filters apply before ranking, not after). */
  semantic(vector: number[], profile: string, f: ChunkFilter, limit: number, perDocument?: number) {
    if (!f.kb_ids.length) return [];
    validateVector(vector, this.vectorDimensions(profile) ?? undefined);
    const filter = this.filterSql(f, "c");
    if (this.backend === "sqlite-vec") {
      const rows = this.db
        .query(
          rankedChunksSql(
            `SELECT v.chunk_id AS id, c.document_id, vec_distance_cosine(v.embedding, ?) AS distance
           FROM chunk_vectors v JOIN chunks c ON c.id = v.chunk_id
           WHERE v.profile = ? AND ${filter.sql}`,
            "distance",
            perDocument,
          ),
        )
        .all(
          encodeVector(vector),
          profile,
          ...filter.params,
          ...(perDocument ? [perDocument] : []),
          limit,
        ) as {
        id: number;
        distance: number;
      }[];
      return rows.map(({ id, distance }) => ({ id, distance }));
    }
    const q = Float32Array.from(vector);
    const rows = this.db
      .query(
        `SELECT v.chunk_id AS id, c.document_id, v.embedding FROM chunk_vectors v JOIN chunks c ON c.id = v.chunk_id
         WHERE v.profile = ? AND ${filter.sql}`,
      )
      .all(profile, ...filter.params) as {
      id: number;
      document_id: string;
      embedding: Uint8Array;
    }[];
    const counts = new Map<string, number>();
    return rows
      .map((r) => ({
        id: r.id,
        document_id: r.document_id,
        distance: cosineDistance(q, decodeVector(r.embedding)),
      }))
      .sort((a, b) => a.distance - b.distance || a.id - b.id)
      .filter((row) => {
        if (!perDocument) return true;
        const count = counts.get(row.document_id) ?? 0;
        counts.set(row.document_id, count + 1);
        return count < perDocument;
      })
      .slice(0, limit)
      .map(({ id, distance }) => ({ id, distance }));
  }

  /** Dimensions of the vectors stored for this profile (float32), or null before the first. */
  vectorDimensions(profile: string): number | null {
    const row = this.db
      .query("SELECT length(embedding) / 4 AS n FROM chunk_vectors WHERE profile = ? LIMIT 1")
      .get(profile) as { n: number } | null;
    return row?.n ?? null;
  }

  /** Chunks still lacking a vector for this profile, optionally for one document. */
  pendingEmbeddings(profile: string, limit: number, documentId?: string) {
    return this.db
      .query(
        `SELECT c.id, c.title, c.heading_path, c.text, c.input_hash FROM chunks c
         LEFT JOIN chunk_vectors v ON v.chunk_id = c.id AND v.profile = ?
         WHERE EXISTS (SELECT 1 FROM chunks_fts live WHERE live.rowid = c.id) AND v.chunk_id IS NULL ${documentId ? "AND c.document_id = ?" : ""}
         ORDER BY c.id LIMIT ?`,
      )
      .all(...(documentId ? [profile, documentId, limit] : [profile, limit]))
      .map((r) => {
        const row = r as {
          id: number;
          title: string;
          heading_path: string;
          text: string;
          input_hash: string;
        };
        return { ...row, heading_path: JSON.parse(row.heading_path) as string[] };
      });
  }

  pendingEmbeddingCount(profile: string): number {
    return (
      this.db
        .query(
          `SELECT count(*) n FROM chunks c LEFT JOIN chunk_vectors v ON v.chunk_id = c.id AND v.profile = ?
           WHERE EXISTS (SELECT 1 FROM chunks_fts live WHERE live.rowid = c.id) AND v.chunk_id IS NULL`,
        )
        .get(profile) as { n: number }
    ).n;
  }

  cachedEmbedding(profile: string, hash: string): Uint8Array | null {
    const row = this.db
      .query("SELECT embedding FROM embed_cache WHERE profile = ? AND input_hash = ?")
      .get(profile, hash) as { embedding: Uint8Array } | null;
    return row?.embedding ?? null;
  }

  putVectors(profile: string, rows: { chunk_id: number; hash: string; vector: Uint8Array }[]) {
    const vec = this.db.query(
      "INSERT OR REPLACE INTO chunk_vectors (chunk_id, profile, embedding) VALUES (?, ?, ?)",
    );
    const cache = this.db.query(
      "INSERT OR REPLACE INTO embed_cache (profile, input_hash, embedding) VALUES (?, ?, ?)",
    );
    // The chunk may have been replaced by a newer revision while the embedding call was in flight.
    const exists = this.db.query(
      "SELECT 1 FROM chunks c JOIN chunks_fts f ON f.rowid = c.id WHERE c.id = ? AND c.input_hash = ?",
    );
    this.db
      .transaction(() => {
        let dimensions = this.vectorDimensions(profile) ?? undefined;
        for (const row of rows) {
          const vector = decodeVector(row.vector);
          dimensions ??= vector.length;
          validateVector(vector, dimensions);
        }
        const cached = new Set<string>();
        for (const r of rows) {
          if (!exists.get(r.chunk_id, r.hash)) continue;
          if (!cached.has(r.hash)) cache.run(profile, r.hash, r.vector);
          cached.add(r.hash);
          vec.run(r.chunk_id, profile, r.vector);
        }
      })
      .immediate();
  }

  /** True when every chunk of the document has a vector for this profile. */
  fullyEmbedded(profile: string, documentId: string): boolean {
    return !this.db
      .query(
        `SELECT 1 FROM chunks c LEFT JOIN chunk_vectors v ON v.chunk_id = c.id AND v.profile = ?
         WHERE c.document_id = ? AND v.chunk_id IS NULL AND EXISTS (SELECT 1 FROM chunks_fts f WHERE f.rowid=c.id) LIMIT 1`,
      )
      .get(profile, documentId);
  }
}
