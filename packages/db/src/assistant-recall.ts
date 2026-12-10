import type { Database } from "bun:sqlite";
import { ASSISTANT_ID } from "@orc/core/chat";

const MAX_VECTORS = 512;

type VectorKey = { threadId: string; digest: string };
type RecallVector = VectorKey & { embedding: Uint8Array };

export function installAssistantRecall(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assistant_recall_vectors (
      id INTEGER PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
      profile TEXT NOT NULL,
      digest TEXT NOT NULL,
      embedding BLOB NOT NULL,
      UNIQUE (project_id, profile, thread_id, digest)
    );
    CREATE INDEX IF NOT EXISTS assistant_recall_vectors_thread_idx
      ON assistant_recall_vectors(thread_id);
  `);
}

export class AssistantRecallVectorStore {
  constructor(private readonly db: Database) {}

  read(projectId: string, profile: string, keys: VectorKey[]): RecallVector[] {
    return this.db
      .query<RecallVector, [string, string, string]>(
        `SELECT thread_id AS threadId, digest, embedding
         FROM assistant_recall_vectors AS v
         JOIN json_each(?) AS k
           ON v.thread_id = json_extract(k.value, '$.threadId')
          AND v.digest = json_extract(k.value, '$.digest')
         WHERE v.project_id = ? AND v.profile = ?`,
      )
      .all(JSON.stringify(keys), projectId, profile);
  }

  save(projectId: string, profile: string, vectors: RecallVector[]) {
    const insert = this.db.query<
      never,
      {
        $project: string;
        $thread: string;
        $profile: string;
        $digest: string;
        $vector: Uint8Array;
        $assistant: string;
      }
    >(`INSERT INTO assistant_recall_vectors (project_id, thread_id, profile, digest, embedding)
      SELECT $project, $thread, $profile, $digest, $vector FROM chat_threads AS t
      JOIN projects AS p ON p.id = $project AND p.status = 'active'
      WHERE t.id = $thread AND CASE WHEN json_valid(t.data) THEN
        json_extract(t.data, '$.projectId') = $project AND json_extract(t.data, '$.assistant.id') = $assistant END
      ON CONFLICT (project_id, profile, thread_id, digest) DO UPDATE SET embedding = excluded.embedding`);
    this.db
      .transaction(() => {
        for (const vector of vectors) {
          insert.run({
            $project: projectId,
            $thread: vector.threadId,
            $profile: profile,
            $digest: vector.digest,
            $vector: vector.embedding,
            $assistant: ASSISTANT_ID,
          });
        }
        this.db.run("DELETE FROM assistant_recall_vectors WHERE project_id = ? AND profile != ?", [
          projectId,
          profile,
        ]);
        this.db.run(
          `DELETE FROM assistant_recall_vectors WHERE id IN (
          SELECT id FROM assistant_recall_vectors WHERE project_id = ? AND profile = ?
          ORDER BY id DESC LIMIT -1 OFFSET ?
        )`,
          [projectId, profile, MAX_VECTORS],
        );
      })
      .immediate();
  }

  clearIncompatibleDimensions(projectId: string, profile: string, bytes: number) {
    this.db.run(
      "DELETE FROM assistant_recall_vectors WHERE project_id = ? AND profile = ? AND length(embedding) != ?",
      [projectId, profile, bytes],
    );
  }
}
