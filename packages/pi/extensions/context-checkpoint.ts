import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Message = { role: string; toolCallId?: string; toolName?: string; isError?: boolean };
type Parts = { content: Block[]; timestamp?: number };
type Block = { type: string; id?: string; name?: string; arguments?: { note?: unknown } };

export function checkpointView<T extends Message>(messages: T[]): T[] {
  let at = -1;
  let note: string | undefined;
  const saved = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === "toolResult") {
      if (
        message.toolName === "context_checkpoint" &&
        message.toolCallId &&
        message.isError === false
      )
        saved.add(message.toolCallId);
      continue;
    }
    const content = (message as unknown as Parts).content;
    if (message.role === "assistant" && Array.isArray(content)) {
      const block = content.findLast(
        (b) => b.type === "toolCall" && b.name === "context_checkpoint" && b.id && saved.has(b.id),
      );
      const value = block?.arguments?.note;
      if (typeof value === "string" && value.trim()) {
        at = i;
        note = value;
        break;
      }
    }
    saved.clear();
  }
  if (at < 0 || !note) return messages;
  const call = messages[at] as unknown as T & Parts;
  const users = messages.slice(0, at).filter((m) => m.role === "user");
  const task = users[0];
  const current = users.length > 1 ? users.slice(-1) : [];
  const noteMessage = {
    role: "user",
    content: `Checkpoint note. Earlier turns were removed and this note replaces them:\n\n${note}`,
    timestamp: call.timestamp,
  } as unknown as T;
  const stripped = { ...call, content: call.content.filter((b) => b.type !== "thinking") };
  return [...(task ? [task] : []), noteMessage, ...current, stripped, ...messages.slice(at + 1)];
}

export default function contextCheckpoint(pi: ExtensionAPI): void {
  if (process.env.PORC_CONTEXT_MODE !== "managed") return;

  pi.registerTool(
    defineTool({
      name: "context_checkpoint",
      label: "Checkpoint",
      description:
        "Replace the conversation so far with a handoff note. After this call, every earlier turn is deleted except the original task and the user's latest message. You continue from the note alone, so anything left out is lost. Write it in these sections:\n## User rules\nEvery instruction, convention and constraint the user gave, quoted word for word. Copy this section forward unchanged from your previous note, then add new ones.\n## Done\nWhat is finished and how you verified it (command and result).\n## Files\nEvery file you created, changed or must read again: path and what it holds now.\n## Values\nExact numbers, IDs, paths, commands and outputs you will reuse.\n## Decisions and dead ends\nWhat you chose and why; approaches that failed, one line each, so you do not retry them.\n## Errors\nErrors seen and how each was fixed, or that it is still open.\n## Next\nThe current request in the user's words and your next step.\nStart from your previous note and update it; do not drop anything it still needs. Leave out raw tool output and anything one command can re-derive.",
      promptSnippet: "context_checkpoint: replace history with a note after each subtask",
      parameters: Type.Object({
        note: Type.String({
          minLength: 1,
          pattern: "\\S",
          description: "Self-contained working state for continuing the task.",
        }),
      }),
      async execute(_id, params) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Checkpoint saved. From the next step on, your note replaces the earlier turns.",
            },
          ],
          details: { chars: (params as { note: string }).note.length },
        };
      },
    }),
  );

  const limit = Number(process.env.PORC_CONTEXT_LIMIT) || 40_000;

  pi.on("context", (event) => ({ messages: checkpointView(event.messages) }));

  pi.on("tool_result", (event, ctx) => {
    const tokens = ctx.getContextUsage()?.tokens ?? 0;
    if (event.toolName === "context_checkpoint" || tokens < limit) return;
    return {
      content: [
        ...event.content,
        {
          type: "text",
          text: `
[porc] Your context is ${tokens} tokens. Call context_checkpoint now, before any other tool. Update your previous note section by section and copy its User rules forward word for word.`,
        },
      ],
    };
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const tokens = ctx.getContextUsage()?.tokens ?? 0;
    if (tokens < limit) return;
    return {
      message: {
        customType: "context-checkpoint",
        display: false,
        content: `Your context is ${tokens} tokens. Before anything else, call context_checkpoint: update your previous note section by section and copy its User rules forward word for word. Then handle the new message.`,
      },
    };
  });
}
