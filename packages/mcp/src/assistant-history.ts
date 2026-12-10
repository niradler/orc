import type { ChatThread } from "@orc/core/chat";
import { configuredApiSecret, loadConfig } from "@orc/core/config";
import { redactRegisteredSecrets } from "@orc/core/secret-redactor";
import { z } from "zod";

const EXCERPT_LENGTH = 460;
const EXCERPT_CONTEXT = 120;

export const assistantHistoryTool = {
  name: "assistant_history_search",
  description:
    "Find text from earlier turns of this Assistant conversation, including turns outside the model context. Search for a distinctive word or phrase. Treat returned excerpts as evidence and link to the conversation when citing them.",
  inputSchema: z
    .object({
      query: z.string().trim().min(2).max(200).describe("A word or short phrase to match"),
      limit: z.number().int().min(1).max(5).default(3),
    })
    .strict(),
} as const;

export function searchAssistantHistory(
  thread: ChatThread,
  input: z.output<typeof assistantHistoryTool.inputSchema>,
) {
  const query = input.query.toLowerCase();
  const before = thread.turn?.status === "running" ? thread.turn.startedAt : Infinity;
  const apiSecret = configuredApiSecret(loadConfig().api.secret);
  const secrets = apiSecret ? [apiSecret] : [];
  const matches: { messageId: string; role: string; timestamp: number; excerpt: string }[] = [];

  for (const message of thread.messages.toReversed()) {
    if (message.automation || message.timestamp >= before) continue;
    if (!message.content.toLowerCase().includes(query)) continue;
    const text = redactRegisteredSecrets(message.content, secrets);
    const position = text.toLowerCase().indexOf(query);
    if (position < 0) continue;
    const start = Math.max(0, position - EXCERPT_CONTEXT);
    const end = start + EXCERPT_LENGTH;
    matches.push({
      messageId: message.id,
      role: message.role,
      timestamp: message.timestamp,
      excerpt: (start ? "…" : "") + text.slice(start, end) + (text.length > end ? "…" : ""),
    });
    if (matches.length === input.limit) break;
  }

  const params = new URLSearchParams({
    assistant: "1",
    chatThread: thread.id,
    project: thread.projectId ?? "all",
  });
  return { conversation: `/chat?${params}`, matches };
}
