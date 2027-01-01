import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  appendChatActivity,
  type ChatEvent,
  type ChatMessage,
  ChatMessageSchema,
  type ChatThread,
  ownsChatActivity,
} from "@orcai/core/chat";
import { orcHome } from "@orcai/core/home";
import { createLogger } from "@orcai/core/logger";

const logger = createLogger("api:chat-turn-journal");
const COMPACT_BYTES = 16 * 1024 * 1024;
const RUN_ID_PATTERN = /^[\w-]+$/;
const RECORDED_EVENTS = new Set<ChatEvent["type"]>([
  "text",
  "thinking",
  "tool_use",
  "tool_result",
  "system_status",
  "narration",
  "plan",
  "subagent",
]);

export type SealedSegment = { message: ChatMessage; beforeId?: string | undefined };

export type TurnSnapshot = {
  threadId: string;
  provider: Pick<ChatThread["config"], "agent" | "providerId">;
  live: ChatMessage;
  sealed: SealedSegment[];
};

export type RecordedTurn = TurnSnapshot & { agentPids: number[] };

type JournalLine =
  | ({ type: "snapshot" } & TurnSnapshot)
  | { type: "event"; at: number; event: ChatEvent }
  | { type: "pids"; pids: number[] };

/** The live turn and its replay after a crash share this reducer, so both build the same messages. */
export function applySegmentEvent(
  live: ChatMessage,
  sealed: ChatMessage[],
  event: ChatEvent,
  at: number,
): void {
  if (event.type === "text") live.content += event.text;
  // Stateful updates belong to the segment that owns the entry: a seal must not
  // orphan a running tool call, plan or subagent in the prose above the interjection.
  const owner = ownsChatActivity(live.activity, event)
    ? undefined
    : sealed.findLast((segment) => ownsChatActivity(segment.activity, event));
  if (owner) owner.activity = appendChatActivity(owner.activity ?? [], event, undefined, at);
  else live.activity = appendChatActivity(live.activity ?? [], event, live.content.length, at);
}

function journalDirectory(): string {
  return join(orcHome(), "chat-turns");
}

function journalPath(runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) throw new Error("Invalid chat turn id");
  return join(journalDirectory(), `${runId}.jsonl`);
}

/** Append-only record of one running turn. It survives a killed daemon and is removed once the turn is saved. */
export class TurnJournal {
  private readonly path: string;
  private file: number | undefined;
  private bytes = 0;
  private knownPids = "";

  constructor(
    runId: string,
    private readonly readSnapshot: () => TurnSnapshot,
  ) {
    this.path = journalPath(runId);
    this.attempt(() => {
      mkdirSync(journalDirectory(), { recursive: true, mode: 0o700 });
      this.file = openSync(this.path, "a", 0o600);
    });
    this.recordSnapshot();
  }

  recordSnapshot(): void {
    this.append({ type: "snapshot", ...this.readSnapshot() });
  }

  recordEvent(event: ChatEvent, at: number): void {
    if (!RECORDED_EVENTS.has(event.type)) return;
    this.append({ type: "event", at, event });
    if (this.bytes > COMPACT_BYTES) this.compact();
  }

  recordAgentPids(pids: number[]): void {
    const key = pids.join(",");
    if (!key || key === this.knownPids) return;
    this.knownPids = key;
    this.append({ type: "pids", pids });
  }

  close(): void {
    const file = this.file;
    this.file = undefined;
    if (file !== undefined) closeSync(file);
  }

  discard(): void {
    this.attempt(() => {
      this.close();
      rmSync(this.path, { force: true });
    });
  }

  private append(line: JournalLine): void {
    this.attempt(() => {
      if (this.file === undefined) return;
      const text = `${JSON.stringify(line)}\n`;
      appendFileSync(this.file, text);
      this.bytes += text.length;
    });
  }

  private compact(): void {
    this.attempt(() => {
      const pids = this.knownPids.split(",").filter(Boolean).map(Number);
      const lines: JournalLine[] = [
        { type: "snapshot", ...this.readSnapshot() },
        { type: "pids", pids },
      ];
      const next = `${this.path}.next`;
      writeFileSync(next, lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
        mode: 0o600,
      });
      this.close();
      renameSync(next, this.path);
      this.file = openSync(this.path, "a", 0o600);
      this.bytes = 0;
    });
  }

  private attempt(write: () => void): void {
    try {
      write();
    } catch (error) {
      logger.warn("Could not record the running turn; a restart may lose its output", { error });
      try {
        this.close();
      } catch {
        // The descriptor is already unusable.
      }
    }
  }
}

export function readTurnJournal(runId: string): RecordedTurn | undefined {
  let text: string;
  try {
    text = readFileSync(journalPath(runId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      logger.warn("Could not read the record of an interrupted turn", { runId, error });
    return undefined;
  }
  let turn: RecordedTurn | undefined;
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let line: JournalLine;
    try {
      line = JSON.parse(raw) as JournalLine;
    } catch {
      // A killed daemon can leave its last line half written.
      break;
    }
    if (line.type === "snapshot") {
      turn = {
        threadId: line.threadId,
        provider: line.provider,
        live: ChatMessageSchema.parse(line.live),
        sealed: line.sealed.map((segment) => ({
          ...segment,
          message: ChatMessageSchema.parse(segment.message),
        })),
        agentPids: turn?.agentPids ?? [],
      };
    } else if (turn && line.type === "pids") turn.agentPids = line.pids;
    else if (turn && line.type === "event")
      applySegmentEvent(
        turn.live,
        turn.sealed.map((segment) => segment.message),
        line.event,
        line.at,
      );
  }
  return turn;
}

export function discardTurnJournal(runId: string): void {
  rmSync(journalPath(runId), { force: true });
}

export function listTurnJournals(): string[] {
  try {
    return readdirSync(journalDirectory())
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => name.slice(0, -".jsonl".length));
  } catch {
    return [];
  }
}
