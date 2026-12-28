import type { ChatHistoryPage, ChatThread } from "@orcai/core/chat";

export type ChatCursor = number | string;

export const threadCursor = (thread: Pick<ChatThread, "olderId" | "historyBefore">) =>
  thread.olderId ?? thread.historyBefore ?? null;

export const pageCursor = (page: ChatHistoryPage) => page.beforeId ?? page.before;
