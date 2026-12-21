import { createHash } from "node:crypto";
import { appendChatActivity, type ChatMessage, chatSystemPrompt } from "@orcai/core/chat";
import type { TranscriptTurn } from "./transcript.js";

/** Display the imported transcript without replaying it as a new prompt. */
export function chatHistory(
  turns: TranscriptTurn[],
  agent: string,
  model?: string,
  origin?: { threadId: string; offset: number },
  system?: string,
): ChatMessage[] {
  // OpenCode ACP stores the webchat instructions and the first prompt as one user message.
  const prefix = agent === "opencode" ? `${chatSystemPrompt(system, { webchat: true })}\n\n` : null;
  const messages: ChatMessage[] = [];
  const source = new Map<ChatMessage, { timed: boolean; outcome: TranscriptTurn["outcome"] }>();
  for (const [index, turn] of turns.entries()) {
    if (turn.role === "system" || turn.role === "compaction") continue;
    const raw = turn.blocks
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    const content =
      turn.role === "user" && prefix && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const timestamp = turn.time ? Date.parse(turn.time) : Number.NaN;
    const turnModel = turn.model ?? model;
    const message: ChatMessage = {
      // A transcript page can be read first for the Inspector, then for chat at another offset.
      id: origin
        ? createHash("sha256")
            .update(JSON.stringify([origin.threadId, origin.offset + index, turn.role, content]))
            .digest("hex")
        : crypto.randomUUID(),
      role: turn.role === "user" ? "user" : "assistant",
      content,
      timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
      agent,
      ...(turnModel ? { model: turnModel } : {}),
      activity: [],
    };
    let offset = 0;
    for (const block of turn.blocks) {
      if (block.type === "text") offset += (offset ? 1 : 0) + block.text.length;
      if (block.type === "thinking")
        message.activity = appendChatActivity(
          message.activity ?? [],
          {
            type: "thinking",
            text: block.text,
          },
          offset,
          message.timestamp,
        );
      if (block.type === "tool_use") {
        const id = block.id ?? crypto.randomUUID();
        message.activity = appendChatActivity(
          message.activity ?? [],
          {
            type: "tool_use",
            data: { id, name: block.name, input: block.input },
          },
          offset,
          message.timestamp,
        );
        if (block.result !== undefined)
          message.activity = appendChatActivity(message.activity, {
            type: "tool_result",
            data: { toolUseId: id, content: block.result, isError: block.isError ?? false },
          });
      }
      if (block.type === "tool_result") {
        const owner =
          [...messages]
            .reverse()
            .find(
              (previous) =>
                previous.role === "assistant" &&
                previous.activity?.some((item) => item.type === "tool" && item.id === block.forId),
            ) ?? message;
        owner.activity = appendChatActivity(
          owner.activity ?? [],
          {
            type: "tool_result",
            data: {
              toolUseId: block.forId ?? crypto.randomUUID(),
              content: block.text,
              isError: block.isError ?? false,
            },
          },
          owner.content.length,
          message.timestamp,
        );
      }
    }
    if (message.content || message.activity?.length) {
      source.set(message, { timed: Number.isFinite(timestamp), outcome: turn.outcome });
      messages.push(message);
    }
  }
  let prompt: ChatMessage | undefined;
  let answer: ChatMessage | undefined;
  const close = () => {
    if (!answer) return;
    const record = source.get(answer);
    if (
      prompt &&
      source.get(prompt)?.timed &&
      record?.timed &&
      answer.timestamp >= prompt.timestamp
    )
      answer.turn = {
        startedAt: prompt.timestamp,
        finishedAt: answer.timestamp,
        durationMs: answer.timestamp - prompt.timestamp,
        outcome: record.outcome ?? "completed",
      };
    // A page can start mid-answer. Keep the provider status without inventing a duration.
    else if (record?.outcome)
      answer.turn = { startedAt: answer.timestamp, outcome: record.outcome };
    answer = undefined;
  };
  for (const message of messages) {
    if (message.role === "assistant") answer = message;
    else {
      close();
      prompt = message;
    }
  }
  close();
  return messages;
}
