import type { ChatQuestion } from "@orcai/core/chat";
import type { ElicitFn } from "./code-mode.js";

export type PendingQuestion = { session_id: string; run_id: string; question: ChatQuestion };

export function questionForm(question: ChatQuestion): {
  message: string;
  requestedSchema: Record<string, unknown>;
} {
  const properties: Record<string, unknown> = {};
  for (const item of question.questions) {
    const labels = item.options?.map((option) => option.label) ?? [];
    const choice = labels.length ? { type: "string", enum: labels } : { type: "string" };
    properties[item.id] = {
      title: item.header || item.id,
      description: item.question,
      ...(item.multiSelect && labels.length ? { type: "array", items: choice } : choice),
    };
  }
  return {
    message: question.questions.map((item) => item.question).join("\n\n"),
    requestedSchema: {
      type: "object",
      properties,
      required: question.questions.map((item) => item.id),
    },
  };
}

export function questionAnswers(
  question: ChatQuestion,
  content: Record<string, unknown> | undefined,
): Record<string, string[]> | null {
  const answers: Record<string, string[]> = {};
  for (const item of question.questions) {
    const raw = content?.[item.id];
    const values = (Array.isArray(raw) ? raw : [raw])
      .filter((value) => value !== undefined && value !== null)
      .map(String)
      .filter((value) => value.trim());
    if (!values.length) return null;
    answers[item.id] = values;
  }
  return answers;
}

export async function askCallerQuestion(
  pending: PendingQuestion,
  ask: ElicitFn,
  signal?: AbortSignal,
): Promise<Record<string, string[]> | null> {
  if (pending.question.questions.some((item) => item.isSecret)) return null;
  try {
    const reply = await ask({ ...questionForm(pending.question), signal });
    return reply.action === "accept" ? questionAnswers(pending.question, reply.content) : null;
  } catch {
    return null;
  }
}

export function pendingQuestionSummary(pending: PendingQuestion, link: string) {
  return {
    run_id: pending.run_id,
    request_id: pending.question.requestId,
    questions: pending.question.questions.map((item) => ({
      id: item.id,
      header: item.header,
      question: item.question,
      ...(item.isSecret ? { is_secret: true } : {}),
      ...(item.options?.length ? { options: item.options.map((option) => option.label) } : {}),
    })),
    answer_link: link,
  };
}
