import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Message = { role: string };
type Parts = { content: Block[]; timestamp?: number };
type Block = { type: string; name?: string; arguments?: { note?: unknown } };

export function checkpointView<T extends Message>(messages: T[]): T[] {
  const at = messages.findLastIndex(
    (m) =>
      m.role === "assistant" &&
      Array.isArray((m as unknown as Parts).content) &&
      (m as unknown as Parts).content.some(
        (b) => b.type === "toolCall" && b.name === "context_checkpoint",
      ),
  );
  if (at < 0) return messages;
  const call = messages[at] as unknown as T & Parts;
  const note = call.content.find((b) => b.name === "context_checkpoint")?.arguments?.note;
  const users = messages.slice(0, at).filter((m) => m.role === "user");
  const task = users[0];
  const current = users.length > 1 ? users.slice(-1) : [];
  const noteMessage = {
    role: "user",
    content: `Checkpoint note. Earlier turns were removed and this note replaces them:\n\n${String(note ?? "")}`,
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
        "Replace the conversation so far with your note, to keep your context short and focused. Call it each time you finish a subtask, or once you have read output you no longer need verbatim. Everything before the checkpoint is dropped, except the original task, so the note must hold all you still need: what is done and verified, decisions and why, files changed, exact values, paths, commands and errors you will need again, and the next step.",
      promptSnippet: "context_checkpoint: replace history with a note after each subtask",
      parameters: Type.Object({
        note: Type.String({ description: "Self-contained working state for continuing the task." }),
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
          text: `\n[porc] Your context is ${tokens} tokens. Call context_checkpoint next, with a note that carries forward the task, every convention, decision, file and value you still need, and the next step. Then continue.`,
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
        content: `Your context is ${tokens} tokens. Before anything else, call context_checkpoint with a note that carries forward every convention, rule, decision, file and value the rest of this session still needs, then handle the new message.`,
      },
    };
  });
}
