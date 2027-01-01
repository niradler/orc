import type { ChatMessage, ChatThread } from "@orcai/core/chat";

export const CHAT_WINDOW = {
  tail: { turns: 8, chars: 512 * 1024 },
  page: { turns: 20, chars: 1024 * 1024 },
  clipChars: 16 * 1024,
  deferChars: 128 * 1024,
} as const;

type ReadMessage = (index: number) => ChatMessage;

type ToolPayload = { type: string; id: string; result?: string | undefined };

function clipTool<T extends ToolPayload>(tool: T): T {
  const result = tool.result;
  if (
    !result ||
    result.length <= CHAT_WINDOW.clipChars ||
    /;base64,|"type":\s*"base64"/.test(result)
  )
    return tool;
  return { ...tool, result: result.slice(0, CHAT_WINDOW.clipChars), resultChars: result.length };
}

function clipMessage(message: ChatMessage): ChatMessage {
  if (!message.activity?.length) return message;
  return {
    ...message,
    activity: message.activity.map((item) =>
      item.type === "tool"
        ? clipTool(item)
        : item.type === "subagent"
          ? {
              ...item,
              activity: item.activity.map((child) =>
                child.type === "tool" ? clipTool(child) : child,
              ),
            }
          : item,
    ),
  };
}

export function chatWindow(
  messages: readonly ChatMessage[],
  end: number,
  size: { turns: number; chars: number },
  read: ReadMessage = (index) => messages[index] as ChatMessage,
): { messages: ChatMessage[]; olderId: string | null } {
  const window: ChatMessage[] = [];
  let chars = 0;
  let turns = 0;
  let start = end;
  while (start > 0) {
    const message = clipMessage(read(--start));
    window.push(message);
    chars += JSON.stringify(message).length;
    if (
      message.role === "user"
        ? ++turns >= size.turns || chars >= size.chars
        : chars >= size.chars * 2
    )
      break;
  }
  window.reverse();
  return { messages: window, olderId: start > 0 ? (window[0]?.id ?? null) : null };
}

export function tailThread(thread: ChatThread, read?: ReadMessage): ChatThread {
  const { messages } = thread;
  return { ...thread, ...chatWindow(messages, messages.length, CHAT_WINDOW.tail, read) };
}

/** Leaves large tool activity out of a tail, so the text arrives first. */
export function deferActivity(tail: ChatThread): ChatThread {
  const activity = tail.messages.map((message) => [message.activity, message.providerActivity]);
  if (JSON.stringify(activity).length <= CHAT_WINDOW.deferChars) return tail;
  return {
    ...tail,
    messages: tail.messages.map(({ activity: _, providerActivity: __, ...text }) => text),
    activityDeferred: true,
  };
}

export function findTool(messages: readonly ChatMessage[], id: string): ToolPayload | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    for (const item of messages[index]?.activity ?? []) {
      if (item.type === "tool" && item.id === id) return item;
      if (item.type === "subagent") {
        const child = item.activity.find((entry) => entry.type === "tool" && entry.id === id);
        if (child) return child;
      }
    }
  }
  return undefined;
}
