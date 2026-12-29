import { supervise } from "@orcai/agent-runtime";
import type { ChatThread, ChatTurn } from "@orcai/core/chat";

export type Supervision = { request: string; questions: string[] };
type Review = { record: NonNullable<ChatTurn["supervisor"]>; next?: Supervision };

export async function reviewStop(
  thread: ChatThread,
  chain: Supervision,
  answer: string,
  signal: AbortSignal,
  mock: boolean,
): Promise<Review> {
  const unavailable: Review = { record: { decision: "unavailable" } };
  if (chain.questions.length >= 5) return { record: { decision: "limit" } };
  const agent = thread.config.agent;
  if (agent !== "codex" && agent !== "claude") return unavailable;
  const recent = thread.messages
    .slice(-7)
    .map(({ role, content, automation }) => ({ role, automation, content: content.slice(-1200) }));
  const input = JSON.stringify({ ...chain, recent, answer: answer.slice(-3000) });
  const review = mock
    ? chain.questions.length === 0 && answer === "I can run the requested tests if you like."
      ? {
          decision: "continue" as const,
          question: "Which requested tests remain? Run them and report the results.",
          model: "fixture",
          costUsd: 0,
        }
      : { decision: "accept" as const, model: "fixture", costUsd: 0 }
    : await supervise(agent, input, thread.config.providerId, thread.cwd, signal);
  if (!review) return unavailable;
  const { decision, model, costUsd } = review;
  const record = { decision, model, costUsd };
  if (review.decision !== "continue") return { record };
  if (
    chain.questions.includes(review.question) ||
    (chain.questions.length > 0 &&
      recent.some((m) => m.role === "assistant" && m.content === answer))
  )
    return { record: { ...record, decision: "stalled" } };
  return { record, next: { ...chain, questions: [...chain.questions, review.question] } };
}
