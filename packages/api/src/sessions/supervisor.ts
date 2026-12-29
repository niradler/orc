import { supervise } from "@orcai/agent-runtime";
import { readAgent } from "@orcai/core/agent-service";
import {
  type ChatMessage,
  type ChatThread,
  type ChatTurn,
  SUPERVISOR_PROFILE,
  SupervisorOptionsSchema,
  type SupervisorState,
} from "@orcai/core/chat";
import { githubPullReference } from "@orcai/core/github-sync";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import { getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { linkedPullDeps, readLinkedPullStatus } from "../git/pull-review.js";
import { handoffEvidence } from "./assistant.js";
import { listSessionAssociations } from "./associations.js";
import { resolveSessionRef } from "./resolve.js";

export type Supervision = SupervisorState;
type Review = {
  pending?: { url: string; head: string };
  record: NonNullable<ChatTurn["supervisor"]>;
  next?: Supervision;
};

export function assignment(thread: ChatThread, request: string): Supervision {
  const previous = thread.supervision;
  return {
    request: request.slice(0, 3000),
    questions: [],
    status: "monitoring",
    costUsd: previous?.costUsd ?? 0,
    calls: previous?.calls ?? 0,
    unpriced: previous?.unpriced ?? false,
  };
}

async function linkedContext(thread: ChatThread, signal: AbortSignal) {
  const ref = resolveSessionRef(thread.id);
  if (!ref) return { tasks: [], pulls: [], monitors: [] };
  const db = getSqlite();
  const links = listSessionAssociations(ref);
  const created = db
    .query<{ id: string }, [string, string | null, string | null]>(
      "SELECT id FROM tasks WHERE origin_session_id IN (?,?) AND project_id IS ? ORDER BY updated_at DESC LIMIT 3",
    )
    .all(ref.canonicalId, ref.liveId, thread.projectId ?? null);
  const taskIds = new Set([...links.filter((l) => l.kind === "task"), ...created].map((t) => t.id));
  const tasks = [...taskIds].slice(0, 3).flatMap((id) => {
    const task = db
      .query<
        {
          title: string;
          status: string;
          progress: number;
          body: string | null;
          github_pr: string | null;
        },
        [string, string | null]
      >(
        "SELECT title,status,progress,substr(body,1,700) AS body,github_pr FROM tasks WHERE id=? AND project_id IS ?",
      )
      .get(id, thread.projectId ?? null);
    return task ? [{ ...task, id, title: task.title.slice(0, 140) }] : [];
  });
  const urls = new Set([
    ...links.filter((l) => l.kind === "github_pr").map((l) => l.id),
    ...tasks.map((t) => t.github_pr).filter((url): url is string => !!url),
  ]);
  const monitors = new MonitorStore(db)
    .list(ref.canonicalId, ref.liveId)
    .filter((m) => m.source.kind === "github_pr" && urls.has(m.source.url))
    .slice(0, 3)
    .map((m) => ({ state: m.state, event: m.last_event?.slice(0, 180) }));
  const pulls = await Promise.all(
    [...urls].slice(0, 3).map(async (url) => {
      const pull = githubPullReference(url);
      if (!pull) return { url: url.slice(0, 220), state: "unknown" };
      try {
        const { state, ci, decision, feedback, head } = await readLinkedPullStatus(
          pull,
          linkedPullDeps(null),
          AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          true,
        );
        return { url: pull.url, state, ci: ci.state, decision, feedback, head };
      } catch {
        return { url: pull.url, state: "unknown" };
      }
    }),
  );
  return { tasks, pulls, monitors };
}

async function evaluate(
  thread: ChatThread,
  state: Supervision,
  answer: ChatMessage | undefined,
  signal: AbortSignal,
  mock: boolean,
) {
  const agent = thread.config.agent;
  if (agent !== "codex" && agent !== "claude") return null;
  const options = SupervisorOptionsSchema.parse(thread.config.supervisorOptions ?? {});
  const profile = readAgent(options.profile);
  if (!profile || (profile.id !== SUPERVISOR_PROFILE && profile.source !== "user")) return null;
  const messages = thread.messages.slice(-7);
  if (answer && messages.at(-1)?.id !== answer.id) messages.push(answer);
  const recent = messages.map(({ role, content, automation, activity }) => ({
    role,
    automation,
    content: content.slice(-1200),
    tools: activity
      ?.filter((item) => item.type === "tool")
      .slice(-2)
      .map((item) => ({ name: item.name, result: item.result?.slice(-240) })),
  }));
  const context = await linkedContext(thread, signal);
  if (
    state.watch &&
    !context.pulls.some(
      (p) =>
        p.url === state.watch?.url &&
        p.head === state.watch.head &&
        p.state === "open" &&
        ["failure", "success"].includes(p.ci ?? ""),
    )
  )
    return null;
  state.links = [
    ...context.tasks.map((t) => `${t.id} · ${t.status} · ${t.title}`),
    ...context.pulls.map((p) => `${p.url} · ${p.state}${p.ci ? ` · CI ${p.ci}` : ""}`),
  ].map((text) => redactRegisteredSecrets(text).slice(0, 350));
  state.evidence = [...new Set([...(state.evidence ?? []), ...handoffEvidence(messages)])]
    .slice(-12)
    .map((text) => redactRegisteredSecrets(text).slice(0, 256));
  const input = redactRegisteredSecrets(
    JSON.stringify({
      request: state.request,
      progress: state.progress,
      remaining: state.remaining,
      questions: state.questions,
      evidence: state.evidence,
      recent,
      ...context,
      answer: answer?.content.slice(-3000),
    }),
  );
  if (signal.aborted) return null;
  const pending = context.pulls.filter((p) => p.ci === "pending" && p.state === "open" && p.head);
  const candidate = pending.length === 1 ? pending[0] : undefined;
  const result = mock
    ? mockResponse(answer?.content)
    : await supervise(agent, input, thread.config.providerId, thread.cwd, signal, {
        model: options.model,
        phase: answer ? "review" : "prepare",
        instructions: redactRegisteredSecrets(
          [profile.content.slice(0, 3000), options.instructions].join("\n"),
        ),
      });
  if (result) {
    state.calls++;
    state.costUsd += result.costUsd ?? 0;
    if (result.costUsd === undefined) state.unpriced = true;
  }
  if (!result) return null;
  return {
    ...result,
    ...(candidate?.head ? { pending: { url: candidate.url, head: candidate.head } } : {}),
  };
}

function mockResponse(answer?: string): NonNullable<Awaited<ReturnType<typeof supervise>>> {
  const usage = { model: "fixture", costUsd: 0 };
  if (!answer)
    return {
      ...usage,
      decision: "prepare",
      guidance: "Verify the requested outcome and report the evidence.",
    };
  if (answer.startsWith("CI result:"))
    return { ...usage, decision: "continue", question: "Verify the failed checkout checks." };
  if (answer === "Waiting for CI.") return { ...usage, decision: "waiting" };
  if (answer === "I can run the requested tests if you like.")
    return {
      ...usage,
      decision: "continue",
      question: "Which requested tests remain? Run them and report the results.",
      remaining: "Run the requested tests.",
    };
  return { ...usage, decision: "accept", progress: answer.slice(0, 160), remaining: "" };
}

export async function prepareSupervision(
  thread: ChatThread,
  state: Supervision,
  signal: AbortSignal,
  mock: boolean,
) {
  const result = await evaluate(thread, state, undefined, signal, mock);
  if (result?.decision !== "prepare") state.status = "unavailable";
  else state.guidance = result.guidance;
}

export async function reviewStop(
  thread: ChatThread,
  chain: Supervision,
  answer: ChatMessage,
  signal: AbortSignal,
  mock: boolean,
): Promise<Review> {
  if (chain.questions.length >= (thread.config.supervisorOptions?.limit ?? 5))
    return { record: { decision: "limit" } };
  const review = await evaluate(thread, chain, answer, signal, mock);
  if (!review || review.decision === "prepare") return { record: { decision: "unavailable" } };
  const { decision, model, costUsd } = review;
  chain.progress = review.progress ?? chain.progress;
  chain.remaining = review.remaining ?? (decision === "accept" ? "" : chain.remaining);
  const record = { decision, model, costUsd };
  if (review.decision === "waiting" && review.pending) return { record, pending: review.pending };
  if (review.decision !== "continue" || !review.question) return { record };
  if (
    chain.questions.includes(review.question) ||
    (chain.questions.length > 0 &&
      thread.messages.slice(-7).some((m) => m.role === "assistant" && m.content === answer.content))
  )
    return { record: { ...record, decision: "stalled" } };
  return { record, next: { ...chain, questions: [...chain.questions, review.question] } };
}

// A watch belongs to one assignment and one commit. Never borrow or cancel a user's watch.
export function watchChecks(thread: ChatThread, pending: NonNullable<Review["pending"]>) {
  const state = thread.supervision;
  const ref = resolveSessionRef(thread.id);
  if (
    !state ||
    !ref ||
    !thread.config.supervisorOptions?.watchChecks ||
    !listSessionAssociations(ref).some((l) => l.kind === "github_pr" && l.id === pending.url)
  )
    return;
  const monitors = new MonitorStore(getSqlite());
  if (
    monitors
      .list(thread.id)
      .some(
        (m) =>
          m.state === "active" &&
          m.source.kind === "github_pr" &&
          m.source.url === pending.url &&
          m.source.wait_for,
      )
  )
    return;
  const monitor = monitors.create(
    {
      session_id: thread.id,
      source: { kind: "github_pr", url: pending.url, events: [], wait_for: "checks" },
      timeout_secs: 1800,
      interval_secs: 60,
      delivery: "notify",
    },
    thread.projectId ?? ref.gateway?.project_id ?? null,
    "supervisor",
    ref.liveId,
    "Supervisor",
  );
  state.watch = { ...pending, id: monitor.id, expiresAt: monitor.expires_at * 1000 };
}

export function cancelWatch(thread: ChatThread) {
  const watch = thread.supervision?.watch;
  if (!watch) return;
  const store = new MonitorStore(getSqlite());
  const active = store
    .list(thread.id)
    .some((m) => m.id === watch.id && m.state === "active" && m.label === "Supervisor");
  if (active) store.stop(watch.id, "supervisor");
  delete thread.supervision?.watch;
}
