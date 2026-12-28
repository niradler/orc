import type { ChatMessage } from "@orcai/core/chat";

export interface ChatMessageGroups {
  messages: ChatMessage[];
  displayId: Map<string, string>;
}

const cache = new WeakMap<ChatMessage[], ChatMessageGroups>();

function merge(run: ChatMessage[]): ChatMessage {
  const first = run[0] as ChatMessage;
  const last = run[run.length - 1] as ChatMessage;
  if (run.length === 1) return first;
  const joined = <T>(pick: (message: ChatMessage) => T[] | undefined) => {
    const items = run.flatMap((message) => pick(message) ?? []);
    return items.length ? items : undefined;
  };
  let content = "";
  const activity = run.flatMap((message) => {
    // An imported tool-only record belongs at the end of the preceding prose.
    if (message.content && content) content += "\n\n";
    const start = content.length;
    content += message.content;
    return (message.activity ?? []).map((item) =>
      start && "contentOffset" in item && item.contentOffset !== undefined
        ? { ...item, contentOffset: start + item.contentOffset }
        : item,
    );
  });
  return {
    ...first,
    id: last.id,
    content,
    turn: last.turn ?? first.turn,
    model: last.model ?? first.model,
    activity: activity.length ? activity : undefined,
    providerActivity: joined((message) => message.providerActivity),
    attachments: joined((message) => message.attachments),
  };
}

export function groupChatMessages(messages: ChatMessage[]): ChatMessageGroups {
  const cached = cache.get(messages);
  if (cached) return cached;
  const grouped: ChatMessage[] = [];
  const displayId = new Map<string, string>();
  let run: ChatMessage[] = [];
  const flush = () => {
    if (!run.length) return;
    const merged = merge(run);
    for (const message of run) displayId.set(message.id, merged.id);
    grouped.push(merged);
    run = [];
  };
  for (const message of messages) {
    if (message.role === "assistant") {
      run.push(message);
      continue;
    }
    flush();
    displayId.set(message.id, message.id);
    grouped.push(message);
  }
  flush();
  const result = { messages: grouped, displayId };
  cache.set(messages, result);
  return result;
}
