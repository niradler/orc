import { stripVTControlCharacters } from "node:util";
import type { AgentEvent } from "./types.js";

const TRIMMED_PAYLOAD_CHARS = 4096;

const TRIM_NOTE = "turn passed agent_output.max_turn_bytes]";

function trimPayload(text: string): string {
  if (
    text.length <= TRIMMED_PAYLOAD_CHARS ||
    (text.length < TRIMMED_PAYLOAD_CHARS + 100 && text.endsWith(TRIM_NOTE))
  )
    return text;
  const head: string = JSON.parse(JSON.stringify(text.slice(0, TRIMMED_PAYLOAD_CHARS)));
  return `${head}\n[trimmed ${text.length - TRIMMED_PAYLOAD_CHARS} characters: ${TRIM_NOTE}`;
}

export function agentEventSize(event: AgentEvent): number {
  if (event.type === "text" || event.type === "thinking") return event.data.length;
  if (event.type === "tool_use") return event.data.input.length + event.data.name.length;
  if (event.type === "tool_result") return event.data.content.length;
  return JSON.stringify(event).length;
}

export function boundAgentEvent(event: AgentEvent, used: number, limit: number): AgentEvent {
  if (used + agentEventSize(event) <= limit) return event;
  if (event.type === "tool_use")
    return { ...event, data: { ...event.data, input: trimPayload(event.data.input) } };
  if (event.type === "tool_result")
    return { ...event, data: { ...event.data, content: trimPayload(event.data.content) } };
  return event;
}

export async function readLines(
  stream: ReadableStream<Uint8Array> | number,
  onLine: (line: string) => void,
  signal?: AbortSignal,
  maxLineLength = Number.POSITIVE_INFINITY,
): Promise<void> {
  if (typeof stream === "number" || signal?.aborted) return;
  const reader = stream.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let buf = "";
  const tooLong = () =>
    new Error(
      `Agent protocol message exceeded the ${maxLineLength} byte limit (agent_output.max_message_bytes).`,
    );
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || signal?.aborted) break;
      const scanFrom = buf.length;
      buf += decoder.decode(value, { stream: true });
      let start = 0;
      for (let end = buf.indexOf("\n", scanFrom); end !== -1; end = buf.indexOf("\n", start)) {
        if (end - start > maxLineLength) throw tooLong();
        const line = buf.slice(start, end);
        start = end + 1;
        if (line.trim()) onLine(line);
      }
      if (start) buf = buf.slice(start);
      if (buf.length > maxLineLength) throw tooLong();
    }
    if (buf.trim() && !signal?.aborted) onLine(buf);
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export function writeToStdin(
  stdin: import("bun").FileSink | number | undefined,
  data: Uint8Array,
): void {
  if (!stdin || typeof stdin === "number") return;
  stdin.write(data);
}

export function endStdin(stdin: import("bun").FileSink | number | undefined): void {
  if (!stdin || typeof stdin === "number") return;
  stdin.end();
}

/** How long an exited process's pipes may stay open, e.g. held by a leftover grandchild. */
export const STREAM_DRAIN_TIMEOUT_MS = 2000;

type OutputStream = ReadableStream<Uint8Array> | number | null | undefined;

export function stderrTail(stream: OutputStream, signal?: AbortSignal) {
  let tail = "";
  const drained = stream
    ? readLines(
        stream,
        (line) => {
          tail = `${tail}${stripVTControlCharacters(line)}\n`.slice(-8192);
        },
        signal,
      ).catch(() => {})
    : Promise.resolve();
  return {
    settled: () => Promise.race([drained, Bun.sleep(STREAM_DRAIN_TIMEOUT_MS)]),
    append: (message: string) => (tail.trim() ? `${message}\n${tail.trim()}` : message),
  };
}

export interface ProcessOutputHandlers {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** A pipe failed mid-read; lines already delivered stay delivered. */
  onError?: (err: unknown, stream: "stdout" | "stderr") => void;
}

/**
 * Reads a child's stdout and stderr line by line. The returned `drain` waits until both
 * end, but gives up after `timeoutMs` and cancels the readers, so a leftover grandchild
 * holding the pipes can neither stall the caller nor feed lines into a later turn.
 * Cancelling closes our end, so such a child gets EPIPE if it writes afterwards.
 */
export function readProcessOutput(
  proc: { stdout?: OutputStream; stderr?: OutputStream },
  handlers: ProcessOutputHandlers,
): (timeoutMs?: number) => Promise<void> {
  const readers = new AbortController();
  const read = (name: "stdout" | "stderr") => {
    const stream = proc[name];
    const onLine = handlers[name];
    if (!stream || !onLine) return Promise.resolve();
    return readLines(stream, onLine, readers.signal).catch((err) => handlers.onError?.(err, name));
  };
  const finished = Promise.all([read("stdout"), read("stderr")]);
  return async (timeoutMs = STREAM_DRAIN_TIMEOUT_MS) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([finished, timeout]);
    clearTimeout(timer);
    readers.abort();
  };
}
