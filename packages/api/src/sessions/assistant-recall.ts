import { loadConfig } from "@orc/core/config";
import { redactRegisteredSecrets } from "@orc/core/secret-redactor";
import { AssistantRecallVectorStore } from "@orc/db/assistant-recall";
import { type AssistantRecallMessage, ChatStore } from "@orc/db/chat";
import { getSqlite } from "@orc/db/client";
import { splitPassageText } from "@orc/knowledge/chunker";
import {
  createEmbeddingProvider,
  type EmbeddingProvider,
  validateEmbeddingVectors,
} from "@orc/knowledge/embeddings";
import { inputHash } from "@orc/knowledge/index-db";
import { cosineDistance, decodeVector, encodeVector } from "@orc/knowledge/vector";
import {
  type AssistantRecallHit,
  assistantRecallSecrets,
  formatAssistantRecallHit,
} from "@orc/mcp";
import { activeAssistantProject } from "./assistant.js";

const MAX_MESSAGES = 96;
const MAX_PASSAGES = 96;
const PASSAGE_CHARS = 460;
const MAX_NEW_VECTORS = 32;
const MAX_DIMENSIONS = 8192;
const MAX_DISTANCE = 0.65;
const PROVIDER_TIMEOUT_SECONDS = 3;
const MAX_PENDING_SCOPES = 3;

type Passage = { message: AssistantRecallMessage; text: string; digest: string };
const pending = new Map<string, Promise<void>>();
const key = (threadId: string, digest: string) => `${threadId}:${digest}`;

function passageGroups(messages: AssistantRecallMessage[], secrets: string[]): Passage[] {
  const groups = messages.map((message) => {
    const text = redactRegisteredSecrets(message.content, secrets).trim();
    const chunks = splitPassageText(
      text.length > 4800 ? `${text.slice(0, 3600)}\n\n…\n\n${text.slice(-1200)}` : text,
      PASSAGE_CHARS,
    );
    return chunks.map((text) => ({ message, text, digest: inputHash(text) }));
  });
  const passages: Passage[] = [];
  // Give other messages a place in the candidate window before adding a long reply's next passage.
  const depth = Math.max(0, ...groups.map((group) => group.length));
  for (let ordinal = 0; ordinal < depth; ordinal++) {
    for (const group of groups) {
      const passage = group[ordinal];
      if (passage) passages.push(passage);
      if (passages.length >= MAX_PASSAGES) return passages;
    }
  }
  return passages;
}

async function fetchVectors(provider: EmbeddingProvider, passages: Passage[]) {
  const vectors = validateEmbeddingVectors(
    await provider.embed(
      passages.map((passage) => passage.text),
      "document",
    ),
    passages.length,
  );
  return vectors.flatMap((vector, i) => {
    const passage = passages[i];
    if (!passage || vector.length > MAX_DIMENSIONS) return [];
    return [
      {
        threadId: passage.message.threadId,
        digest: passage.digest,
        embedding: encodeVector(vector),
      },
    ];
  });
}

function readVectors(
  store: AssistantRecallVectorStore,
  projectId: string,
  provider: EmbeddingProvider,
  passages: Passage[],
) {
  return new Map(
    store
      .read(
        projectId,
        provider.profile,
        passages.map(({ message, digest }) => ({
          threadId: message.threadId,
          digest,
        })),
      )
      .map(({ threadId, digest, embedding }) => [key(threadId, digest), embedding]),
  );
}

function warmVectors(
  store: AssistantRecallVectorStore,
  provider: EmbeddingProvider,
  projectId: string,
  passages: Passage[],
) {
  const scope = `${provider.profile}:${projectId}`;
  const existing = pending.get(scope);
  if (existing) return existing;
  if (pending.size >= MAX_PENDING_SCOPES) return;
  const stored = readVectors(store, projectId, provider, passages);
  const unseen = new Map<string, Passage>();
  for (const passage of passages) {
    const id = key(passage.message.threadId, passage.digest);
    if (!stored.has(id)) unseen.set(id, passage);
  }
  const fresh = [...unseen.values()].slice(0, Math.min(provider.batchSize, MAX_NEW_VECTORS));
  if (!fresh.length) return;
  const job = fetchVectors(provider, fresh)
    .then((vectors) => {
      if (vectors.length && settings()?.provider.profile === provider.profile)
        store.save(projectId, provider.profile, vectors);
    })
    .catch(() => {})
    .finally(() => pending.delete(scope));
  pending.set(scope, job);
  return job;
}

function settings() {
  const config = loadConfig();
  if (!config.assistant?.memory || !config.knowledge.session_embeddings) return null;
  const provider = createEmbeddingProvider(
    {
      ...config.knowledge.embedding,
      timeout_secs: Math.min(config.knowledge.embedding.timeout_secs, PROVIDER_TIMEOUT_SECONDS),
    },
    { localOnly: true },
  );
  if (!provider) return null;
  return { provider, secrets: assistantRecallSecrets(config) };
}

export async function semanticAssistantRecall(
  threadId: string,
  query: string,
  limit: number,
  expectedProjectId: string,
): Promise<AssistantRecallHit[]> {
  const opts = settings();
  if (!opts) return [];
  const { provider, secrets } = opts;
  const db = getSqlite();
  const chats = new ChatStore(db);
  const store = new AssistantRecallVectorStore(db);
  const projectId = chats.assistantOwner(threadId)?.projectId;
  if (!projectId || projectId !== expectedProjectId || !activeAssistantProject(projectId))
    return [];
  const needle = query.trim();
  if (!needle || redactRegisteredSecrets(needle, secrets) !== needle) return [];
  const candidates = (redactions: string[]) =>
    passageGroups(chats.assistantRecallMessages(threadId, { limit: MAX_MESSAGES }), redactions);
  const passages = candidates(secrets);
  if (!passages.length) return [];
  const [embedded] = await Promise.allSettled([
    provider.embed([needle], "query"),
    warmVectors(store, provider, projectId, passages),
  ]);
  if (embedded.status !== "fulfilled") return [];
  const [vector] = embedded.value;
  if (!vector || vector.length > MAX_DIMENSIONS) return [];
  const current = settings();
  if (
    current?.provider.profile !== provider.profile ||
    chats.assistantOwner(threadId)?.projectId !== projectId ||
    !activeAssistantProject(projectId)
  )
    return [];

  const queryVector = Float32Array.from(vector);
  const live = candidates(current.secrets);
  const stored = readVectors(store, projectId, provider, live);
  if ([...stored.values()].some((embedding) => embedding.byteLength !== queryVector.byteLength))
    store.clearIncompatibleDimensions(projectId, provider.profile, queryVector.byteLength);
  const ranked = live
    .flatMap((passage) => {
      const embedding = stored.get(key(passage.message.threadId, passage.digest));
      if (!embedding || embedding.byteLength !== queryVector.byteLength) return [];
      const distance = cosineDistance(queryVector, decodeVector(embedding));
      return distance <= MAX_DISTANCE ? [{ passage, distance }] : [];
    })
    .sort((a, b) => a.distance - b.distance);
  const seen = new Set<string>();
  const hits: AssistantRecallHit[] = [];
  for (const { passage } of ranked) {
    const identity = JSON.stringify([passage.message.threadId, passage.message.messageId]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    hits.push(formatAssistantRecallHit(passage.message, passage.text));
    if (hits.length >= limit) break;
  }
  return hits;
}
