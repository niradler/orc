import { redactToolInput } from "@orcai/agent-runtime";
import {
  appendChatActivity,
  type ChatMessage,
  type ChatThread,
  ownsChatActivity,
} from "@orcai/core/chat";
import { isProcessAlive } from "@orcai/core/daemon-runtime";
import { createJobOutputRedactor, resolveJobEnvironment } from "@orcai/core/job-environment";
import { createLogger } from "@orcai/core/logger";
import { providerForAgent } from "@orcai/core/provider-service";
import type { ChatStore } from "@orcai/db/chat";
import {
  discardTurnJournal,
  listTurnJournals,
  readTurnJournal,
  type TurnSnapshot,
} from "./chat-turn-journal.js";
import type { TranscriptTurn } from "./sessions/transcript.js";

const logger = createLogger("api:chat-restart-output");
const TRUNCATED = /\n… \[\d+ more characters\]$/;

export type InterruptedTurn = {
  threadId: string;
  provider: TurnSnapshot["provider"];
  runId: string;
  segmentIds: string[];
  agentPids: number[];
};

export type NativeTranscriptReader = {
  readMark: (thread: ChatThread) => Promise<string | null>;
  readTurns: (thread: ChatThread) => Promise<TranscriptTurn[] | null>;
};

export type CatchUpOptions = {
  pollMs?: number;
  quietMs?: number;
  missingTranscriptMs?: number;
  limitMs?: number;
};

type CatchUp = InterruptedTurn & { settled: boolean; importedMark?: string };

const interruptedTurns = new Map<string, CatchUp>();

export function isCatchingUp(threadId: string): boolean {
  return interruptedTurns.get(threadId)?.settled === false;
}

/** Lets an open chat notice that its interrupted reply gained output. */
export function recoveredMark(thread: ChatThread): string | undefined {
  const turn = interruptedTurns.get(thread.id);
  return turn && turn.runId === thread.turn?.runId ? turn.importedMark : undefined;
}

/** Live events arrive with provider secrets masked; the agent's own transcript does not. */
function maskProviderSecrets(
  { agent, providerId }: TurnSnapshot["provider"],
  turns: TranscriptTurn[],
): TranscriptTurn[] {
  const profile = providerForAgent(agent, providerId, true);
  const { secrets, redact } = resolveJobEnvironment(profile?.environment ?? []);
  // Cut tool input is no longer valid JSON, so its secrets can only be matched in escaped form.
  const escaped = secrets.map((secret) => JSON.stringify(secret).slice(1, -1));
  const mask = (text: string): string => {
    const suffix = text.match(TRUNCATED)?.[0];
    // The cut can split a secret, and the stream holds back an end that may belong to one.
    if (!suffix) return redact(text);
    const redactor = createJobOutputRedactor([...secrets, ...escaped]);
    return redactor.write(text.slice(0, -suffix.length)) + suffix;
  };
  return turns.map((turn) => ({
    ...turn,
    blocks: turn.blocks.map((block) =>
      block.type === "tool_use"
        ? {
            ...block,
            input: redactToolInput(block.input, mask),
            ...(block.result === undefined ? {} : { result: mask(block.result) }),
          }
        : { ...block, text: mask(block.text) },
    ),
  }));
}

const withoutSpaces = (text: string) => text.replace(/\s+/g, "");

function dropVisible(text: string, count: number): string {
  let index = 0;
  for (let left = count; left > 0 && index < text.length; index++)
    if (!/\s/.test(text[index] ?? "")) left--;
  return text.slice(index);
}

type NativeBlock = TranscriptTurn["blocks"][number] & { at: number };

function outputSince(
  startedAt: number,
  interjectionCount: number,
  turns: TranscriptTurn[],
): { blocks: NativeBlock[]; continuedElsewhere: boolean } {
  const blocks: NativeBlock[] = [];
  let interjections = interjectionCount;
  let answered = false;
  for (const turn of turns) {
    const at = turn.time ? Date.parse(turn.time) : Number.NaN;
    if (!(at >= startedAt)) continue;
    if (turn.role === "user") {
      if (answered && interjections-- <= 0) return { blocks, continuedElsewhere: true };
      answered = false;
      continue;
    }
    if (turn.role !== "assistant" && turn.role !== "tool") continue;
    answered = true;
    blocks.push(...turn.blocks.map((block) => ({ ...block, at })));
  }
  return { blocks, continuedElsewhere: false };
}

/** Where each paragraph starts once whitespace is removed; a block can only start there. */
function paragraphStarts(paragraphs: string[]): number[] {
  let at = 0;
  return paragraphs.map((paragraph) => {
    const start = at;
    at += withoutSpaces(paragraph).length;
    return start;
  });
}

/** Finds a transcript block in the recorded prose, from `cursor` on. `partial` means the crash cut it off. */
function findRecorded(
  recorded: string,
  starts: number[],
  text: string,
  cursor: number,
): { at: number; partial: boolean } | undefined {
  if (recorded.startsWith(text, cursor)) return { at: cursor, partial: false };
  const candidates = [cursor, ...starts.filter((start) => start > cursor)];
  const whole = candidates.find(
    (start) =>
      recorded.startsWith(text, start) &&
      (start + text.length === recorded.length || starts.includes(start + text.length)),
  );
  if (whole !== undefined) return { at: whole, partial: false };
  const cutOff = candidates.find((start) => text.startsWith(recorded.slice(start)));
  return cutOff === undefined ? undefined : { at: cutOff, partial: true };
}

/** Codex names a tool call differently live and in its transcript, so trailing calls pair up by order. */
function recordedToolIds(
  live: ChatMessage,
  blocks: NativeBlock[],
  lastRecorded: number,
): Map<string, string> {
  const nativeIds = blocks.flatMap((block, index) =>
    block.type === "tool_use" && block.id ? [{ id: block.id, index }] : [],
  );
  const known = new Set(nativeIds.map((entry) => entry.id));
  const unmatched = (live.activity ?? []).filter(
    (item) =>
      item.type === "tool" && !known.has(item.id) && item.contentOffset === live.content.length,
  );
  const candidates = nativeIds.filter((entry) => entry.index > lastRecorded);
  return new Map(
    unmatched.flatMap((item, index) => {
      const native = candidates[index];
      return native && "id" in item ? [[native.id, item.id] as const] : [];
    }),
  );
}

/**
 * Adds what the agent wrote to its own transcript after ORC's last recorded event.
 * The recorded messages keep their ids and boundaries. Returns false when someone
 * continued the native session elsewhere, so the transcript holds more than this turn.
 */
export function addMissedOutput(
  thread: ChatThread,
  segmentIds: string[],
  turns: TranscriptTurn[],
): boolean {
  const segments = segmentIds
    .map((id) => thread.messages.find((message) => message.id === id))
    .filter((message): message is ChatMessage => message !== undefined);
  const live = segments.at(-1);
  if (!live?.turn || live.id !== segmentIds.at(-1)) return true;
  const firstAt = thread.messages.findIndex((message) => message.id === segments[0]?.id);
  const interjectionCount = thread.messages
    .slice(firstAt)
    .filter((message) => message.role === "user").length;
  const { blocks, continuedElsewhere } = outputSince(live.turn.startedAt, interjectionCount, turns);
  const toolOwner = (id: string) =>
    segments.findLast((segment) =>
      segment.activity?.some((item) => item.type === "tool" && item.id === id),
    );

  const paragraphs = segments.flatMap((segment) => segment.content.split(/\n{2,}/));
  const recorded = withoutSpaces(paragraphs.join(""));
  const starts = paragraphStarts(paragraphs);
  let cursor = 0;
  let lastRecorded = -1;
  for (const [index, block] of blocks.entries()) {
    if (block.type === "text") {
      const text = withoutSpaces(block.text);
      const found = text ? findRecorded(recorded, starts, text, cursor) : undefined;
      if (!found) continue;
      cursor = found.at;
      if (found.partial) break;
      cursor += text.length;
      lastRecorded = index;
    } else if (block.type === "tool_use" && block.id && toolOwner(block.id)) lastRecorded = index;
  }
  const recordedIds = recordedToolIds(live, blocks, lastRecorded);

  const notice = live.activity?.at(-1)?.type === "status" ? live.activity.at(-1) : undefined;
  let activity = notice ? (live.activity ?? []).slice(0, -1) : (live.activity ?? []);
  live.activity = activity;
  const addResult = (nativeId: string, content: string, isError: boolean) => {
    const id = recordedIds.get(nativeId) ?? nativeId;
    const event = { type: "tool_result" as const, data: { toolUseId: id, content, isError } };
    const owner = toolOwner(id);
    const known = owner?.activity?.find((item) => item.type === "tool" && item.id === id);
    if (!owner || known?.type !== "tool" || known.result !== undefined) return;
    if (ownsChatActivity(owner.activity, event))
      owner.activity = appendChatActivity(owner.activity ?? [], event);
  };

  let unfinished = recorded.slice(cursor);
  for (const [index, block] of blocks.entries()) {
    const missed = index > lastRecorded;
    if (block.type === "text" && missed) {
      const continues = unfinished && withoutSpaces(block.text).startsWith(unfinished);
      if (continues) {
        const rest = dropVisible(block.text, unfinished.length);
        live.content += /\s$/.test(live.content) ? rest.trimStart() : rest;
      }
      if (!continues) live.content += `${live.content ? "\n\n" : ""}${block.text}`;
      unfinished = "";
    } else if (block.type === "tool_use" && block.id) {
      if (missed && !recordedIds.has(block.id) && !toolOwner(block.id)) {
        activity = appendChatActivity(
          live.activity ?? [],
          { type: "tool_use", data: { id: block.id, name: block.name, input: block.input } },
          live.content.length,
          block.at,
        );
        live.activity = activity;
      }
      if (block.result !== undefined) addResult(block.id, block.result, block.isError ?? false);
    } else if (block.type === "tool_result" && block.forId)
      addResult(block.forId, block.text, block.isError ?? false);
  }
  if (notice) live.activity = [...(live.activity ?? []), notice];
  return !continuedElsewhere;
}

/** Brings a loaded thread up to date with its native transcript. Returns false once the turn is no longer ours to extend. */
async function importMissedOutput(
  turn: CatchUp,
  loadThread: () => ChatThread | null,
  reader: NativeTranscriptReader,
  save: (thread: ChatThread) => void,
): Promise<boolean> {
  const before = loadThread();
  if (!before) return false;
  const mark = await reader.readMark(before);
  const turns = mark ? await reader.readTurns(before) : null;
  const thread = loadThread();
  if (!thread || thread.turn?.runId !== turn.runId) return false;
  if (!mark || !turns) return true;
  const ours = addMissedOutput(thread, turn.segmentIds, maskProviderSecrets(turn.provider, turns));
  if (ours) thread.transcriptMark = mark;
  save(thread);
  turn.importedMark = mark;
  return ours;
}

function importIntoStore(
  turn: CatchUp,
  store: ChatStore,
  reader: NativeTranscriptReader,
): Promise<boolean> {
  return importMissedOutput(
    turn,
    () => store.get(turn.threadId),
    reader,
    (thread) => store.saveTurn(thread, thread.turn?.epoch ?? 0),
  );
}

/** Saves what the transcript holds now, for a send that arrives before the catch-up is done. */
export async function catchUpThread(
  threadId: string,
  store: ChatStore,
  reader: NativeTranscriptReader,
): Promise<void> {
  const turn = interruptedTurns.get(threadId);
  if (!turn || turn.settled) return;
  try {
    await importIntoStore(turn, store, reader);
  } catch (error) {
    logger.warn("Could not import missed output before a send", { threadId, error });
  }
}

/** Gives a thread loaded before an import the imported reply, so saving it does not undo the import. */
export function adoptRecoveredReply(thread: ChatThread, store: ChatStore): void {
  if (!recoveredMark(thread)) return;
  const stored = store.get(thread.id);
  if (!stored || stored.turn?.runId !== thread.turn?.runId) return;
  const segmentIds = new Set(interruptedTurns.get(thread.id)?.segmentIds);
  const recovered = new Map(
    stored.messages.flatMap((message) =>
      segmentIds.has(message.id) ? [[message.id, message] as const] : [],
    ),
  );
  thread.messages = thread.messages.map((message) => recovered.get(message.id) ?? message);
  if (stored.transcriptMark) thread.transcriptMark = stored.transcriptMark;
}

function loadInterruptedTurns(store: ChatStore): InterruptedTurn[] {
  const found: InterruptedTurn[] = [];
  for (const runId of listTurnJournals()) {
    try {
      const recorded = readTurnJournal(runId);
      const thread = recorded && store.get(recorded.threadId);
      // Another database can share this home, so an unknown thread is not ours to clean up.
      if (!recorded || !thread) continue;
      if (thread.turn?.runId !== runId || thread.turn.status !== "interrupted") {
        if (thread.turn?.runId !== runId || thread.turn.status !== "running")
          discardTurnJournal(runId);
        continue;
      }
      found.push({
        threadId: thread.id,
        provider: recorded.provider,
        runId,
        segmentIds: [...recorded.sealed.map((segment) => segment.message.id), recorded.live.id],
        agentPids: recorded.agentPids,
      });
    } catch (error) {
      logger.warn("Could not read the record of an interrupted turn", { runId, error });
    }
  }
  return found;
}

async function catchUpTurn(
  turn: CatchUp,
  store: ChatStore,
  reader: NativeTranscriptReader,
  onImported: () => void,
  options: Required<CatchUpOptions>,
): Promise<void> {
  const startedAt = Date.now();
  let lastMark: string | null = null;
  let changedAt = startedAt;
  let failed = false;
  const poll = async (): Promise<"waiting" | "done"> => {
    const thread = store.get(turn.threadId);
    if (thread?.turn?.runId !== turn.runId || !thread.runtimeId) return "done";
    const mark = await reader.readMark(thread);
    if (mark !== lastMark) {
      lastMark = mark;
      changedAt = Date.now();
    }
    const quietMs = mark ? options.quietMs : options.missingTranscriptMs;
    if (Date.now() - changedAt < quietMs) return "waiting";
    if (!mark || mark === turn.importedMark)
      return turn.agentPids.some(isProcessAlive) ? "waiting" : "done";
    const before = turn.importedMark;
    if (!(await importIntoStore(turn, store, reader))) return "done";
    if (turn.importedMark !== before) onImported();
    return "waiting";
  };
  while (Date.now() - startedAt < options.limitMs) {
    try {
      if ((await poll()) === "done") return;
    } catch (error) {
      if (!failed)
        logger.warn("Could not import the output of an interrupted turn; retrying", {
          threadId: turn.threadId,
          error,
        });
      failed = true;
    }
    await Bun.sleep(options.pollMs);
  }
}

/** Starts one background catch-up per turn the previous daemon left unfinished. */
export function catchUpInterruptedTurns(
  store: ChatStore,
  reader: NativeTranscriptReader,
  onProgress: () => void,
  options: CatchUpOptions = {},
): Promise<void> {
  const limits = {
    pollMs: 1_000,
    quietMs: 5_000,
    missingTranscriptMs: 30_000,
    limitMs: 30 * 60_000,
    ...options,
  };
  const turns: CatchUp[] = loadInterruptedTurns(store).map((turn) => ({ ...turn, settled: false }));
  for (const turn of turns) interruptedTurns.set(turn.threadId, turn);
  return Promise.all(
    turns.map(async (turn) => {
      try {
        await catchUpTurn(turn, store, reader, onProgress, limits);
      } catch (error) {
        logger.warn("Could not import the output of an interrupted turn", {
          threadId: turn.threadId,
          error,
        });
      } finally {
        discardTurnJournal(turn.runId);
        turn.settled = true;
        onProgress();
      }
    }),
  ).then(() => undefined);
}
