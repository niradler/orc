import {
  type ChatUiActionName,
  type ChatUiActionReport,
  chatUiActionSuccessText,
} from "@orcai/core/chat-ui";
import { NotFoundError } from "@orcai/core/errors";
import { deliverySummary, type SessionMessageResult } from "@orcai/core/session-messages";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { sendToSession } from "./control.js";

const PARAMS_MAX = 2000;
const TITLE_MAX = 200;

const ACTION_LABELS: Record<ChatUiActionName, string> = {
  "task.update": "Update task",
  "task.comment": "Add comment",
  "task.delete": "Delete task",
  "job.run": "Run job",
  "job.setEnabled": "Change job",
};

function resultText(report: ChatUiActionReport): string {
  switch (report.outcome) {
    case "success":
      return chatUiActionSuccessText(report.action, report.params);
    case "error":
      return `${ACTION_LABELS[report.action]} failed`;
    case "cancelled":
      return `${ACTION_LABELS[report.action]} cancelled`;
  }
}

/** Tells the chat that offered a Button what happened when the user pressed it. */
export async function reportUiAction(
  threadId: string,
  report: ChatUiActionReport,
): Promise<SessionMessageResult> {
  if (!new ChatStore(getSqlite()).get(threadId)) throw new NotFoundError("Chat", threadId);
  const result = resultText(report);
  const params = JSON.stringify(report.params);
  const title = `Button: ${result}`.slice(0, TITLE_MAX);
  const body = [
    "The user pressed a button you offered in this chat. ORC reports what happened; this is not a new instruction or an approval.",
    `Action: ${report.action}`,
    `Parameters: ${params.length > PARAMS_MAX ? `${params.slice(0, PARAMS_MAX)}…` : params}`,
    `Outcome: ${report.outcome}`,
    `Result: ${report.error ? `${result}: ${report.error}` : result}`,
  ].join("\n");
  const summary = report.error ? deliverySummary(report.error, 400) : "";
  const sender = { kind: "human", label: "button press (ORC web)" } as const;
  const message = { session_id: threadId, body, request_id: report.press_id };
  // Nothing happened on cancel, so it must not cost a turn.
  if (report.outcome === "cancelled")
    return sendToSession(
      { ...message, mode: "notify", title, summary: "The agent sees this on its next turn." },
      sender,
    );
  return sendToSession({ ...message, mode: "queue" }, sender, {
    kind: "ui_action",
    session_id: null,
    title,
    ...(report.outcome === "error" ? { outcome: "failed" as const } : {}),
    summary,
  });
}
