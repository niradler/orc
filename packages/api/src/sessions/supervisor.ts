import { supervise } from "@orcai/agent-runtime";
import { readAgent } from "@orcai/core/agent-service";
import {
  type ChatMessage,
  type ChatThread,
  type ChatTurn,
  goalBudget,
  SUPERVISOR_PROFILE,
  SupervisorOptionsSchema,
  type SupervisorState,
} from "@orcai/core/chat";
import { githubPullReference } from "@orcai/core/github-sync";
import { isSessionGoalWatch, SESSION_GOAL_WATCH } from "@orcai/core/monitors";
import { redactRegisteredSecrets } from "@orcai/core/secret-redactor";
import { getSqlite } from "@orcai/db/client";
import { MonitorStore } from "@orcai/db/monitors";
import { getTaskGoal } from "@orcai/runner/goal-service";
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
  if (!ref) return { tasks: [], goals: [], issues: [], pulls: [], monitors: [] };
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
  const issues = links
    .filter((l) => l.kind === "github_issue")
    .slice(0, 3)
    .map((l) => l.id);
  const goals = (
    await Promise.all(
      tasks.map(async (task) => {
        const goal = await getTaskGoal(task.id);
        if (!goal) return null;
        return {
          id: goal.id,
          taskId: task.id,
          objective: redactRegisteredSecrets(goal.objective).slice(0, 400),
          status: goal.run?.status ?? goal.status,
          iteration: goal.run?.iteration ?? 0,
          limit: goal.spec.budget.iterations,
          lastExit: goal.run?.last_check?.exit ?? null,
          haltReason: goal.run?.halt_reason
            ? redactRegisteredSecrets(goal.run.halt_reason).slice(0, 200)
            : undefined,
        };
      }),
    )
  ).filter((g) => g !== null);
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
        const { title, state, ci, decision, feedback, head } = await readLinkedPullStatus(
          pull,
          linkedPullDeps(null),
          AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          true,
        );
        return {
          url: pull.url,
          title: redactRegisteredSecrets(title).slice(0, 140),
          state,
          ci: ci.state,
          decision,
          feedback,
          head,
        };
      } catch {
        return { url: pull.url, state: "unknown" };
      }
    }),
  );
  return { tasks, goals, issues, pulls, monitors };
}

// Retain diagnostic identifiers without copying shell commands, stack traces or log bodies.
function diagnosticClues(input: string, result: string | undefined) {
  const output = result?.slice(-4000) ?? "";
  const files = [
    ...new Set(
      `${input.slice(0, 1200)} ${output}`
        .replace(/\\[nrt]/g, " ")
        .match(
          /[\w.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|sql|vue|swift|kt|json|ya?ml|toml|md|csv)\b/gi,
        ),
    ),
  ]
    .slice(-4)
    .map((name) => name.slice(-120));
  const codes = [
    ...new Set(
      output.match(
        /\b(?:TS\d{4,5}|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|EADDRINUSE|ERR_[A-Z_]+)\b/g,
      ),
    ),
  ].slice(-3);
  const tests = Array.from(
    output.matchAll(/(?:^|\n)\s*(?:\(fail\)|FAIL|✗|×)\s+([\w .:/>-]{3,96})/g),
    (m) => m[1]?.trim(),
  ).slice(-2);
  return {
    ...(files.length ? { files } : {}),
    ...(codes.length ? { codes } : {}),
    ...(tests.length ? { tests } : {}),
  };
}

async function evaluate(
  thread: ChatThread,
  state: Supervision,
  answer: ChatMessage | undefined,
  signal: AbortSignal,
  mock: boolean,
  previous?: Supervision,
) {
  const agent = thread.config.agent;
  if (agent !== "codex" && agent !== "claude") return null;
  const options = SupervisorOptionsSchema.parse(thread.config.supervisorOptions ?? {});
  const profile = readAgent(options.profile);
  if (!profile || (profile.id !== SUPERVISOR_PROFILE && profile.source !== "user")) return null;
  const start = state.goalMessageId ?? previous?.goalMessageId;
  const window = thread.messages.slice(-7);
  const boundary = start ? window.findIndex((message) => message.id === start) : -1;
  const messages = boundary < 0 ? window : window.slice(boundary);
  if (answer && messages.at(-1)?.id !== answer.id) messages.push(answer);
  // Plans are whole snapshots. Keep the latest one, not stale versions of a changed scope.
  const activity = messages.flatMap((message) => message.activity ?? []);
  const workerPlan = activity.findLast((item) => item.type === "plan");
  const reviews = [
    ...new Map(
      activity.filter((item) => item.type === "subagent").map((item) => [item.id, item]),
    ).values(),
  ]
    .slice(-3)
    .map((item) => ({
      title: item.title,
      status: item.status,
      result: item.text?.slice(-400),
    }));
  const recent = messages
    .filter((m) => m.automation !== "supervisor")
    .map(({ id, role, content, automation, activity }) => ({
      role,
      automation,
      content: id === answer?.id ? undefined : content.slice(-1200),
      tools: activity
        ?.filter((item) => item.type === "tool")
        .slice(-6)
        .map((item) => ({
          name: item.name.slice(0, 80),
          ...diagnosticClues(item.input, item.result),
          outcome: item.isError
            ? "error"
            : item.background
              ? "background"
              : item.result === undefined
                ? "unknown"
                : "returned",
          counts: item.result
            ?.slice(-2000)
            .match(
              /\b\d+ (?:passed|failed|skipped|filtered out|pending|cancelled|pass|fail|errors?|warnings?)\b/gi,
            )
            ?.slice(-6),
        })),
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
  state.work = {
    checkedAt: Date.now(),
    tasks: context.tasks.map(({ id, title, status, progress }) => ({
      id,
      title: redactRegisteredSecrets(title),
      status,
      progress,
    })),
    goals: context.goals,
    issues: context.issues,
    pulls: context.pulls.map(({ feedback, ...pull }) => ({
      ...pull,
      feedbackCount: feedback?.length,
    })),
  };
  delete state.links;
  state.evidence = [...new Set([...(state.evidence ?? []), ...handoffEvidence(messages)])]
    .slice(-12)
    .map((text) => redactRegisteredSecrets(text).slice(0, 256));
  const input = redactRegisteredSecrets(
    JSON.stringify({
      request: state.request,
      historicalContext:
        boundary > 0
          ? window
              .slice(0, boundary)
              .slice(-2)
              .map((m) => ({ role: m.role, text: m.content.slice(-400) }))
          : undefined,
      previousAssignment: previous && {
        request: previous.request,
        checklist: previous.checklist,
        progress: previous.progress,
        remaining: previous.remaining,
      },
      checklist: state.checklist,
      progress: state.progress,
      remaining: state.remaining,
      questions: state.questions,
      withoutProgress: state.withoutProgress ?? 0,
      history: state.history?.slice(-4),
      evidence: state.evidence,
      recent,
      workerPlan: workerPlan?.entries
        .slice(0, 20)
        .map(({ content, status }) => ({ step: content.slice(0, 180), status })),
      subagents: reviews.length ? reviews : undefined,
      ...context,
      answer: answer?.content.slice(-3000),
    }),
  );
  if (signal.aborted) return null;
  const pending = context.pulls.filter((p) => p.ci === "pending" && p.state === "open" && p.head);
  const candidate = pending.length === 1 ? pending[0] : undefined;
  const recordUsage = (costUsd: number | undefined) => {
    state.calls++;
    state.costUsd += costUsd ?? 0;
    if (costUsd === undefined) state.unpriced = true;
  };
  const result = mock
    ? mockResponse(answer?.content, state)
    : await supervise(agent, input, thread.config.providerId, thread.cwd, signal, {
        onUsage: recordUsage,
        model: options.model,
        phase: answer ? "review" : "prepare",
        instructions: redactRegisteredSecrets(
          [profile.content.slice(0, 3000), options.instructions].join("\n"),
        ),
      });
  if (mock && result) recordUsage(result.costUsd);
  if (!result) return null;
  return {
    ...result,
    ...(candidate?.head ? { pending: { url: candidate.url, head: candidate.head } } : {}),
  };
}

function mockResponse(
  answer: string | undefined,
  state: Supervision,
): NonNullable<Awaited<ReturnType<typeof supervise>>> {
  const usage = { model: "fixture", costUsd: 0 };
  if (!answer)
    return {
      ...usage,
      decision: "prepare",
      continues: state.request === "Did all checkout tests run?",
      criteria: [state.request.slice(0, 180)],
      guidance: "Verify the requested outcome and report the evidence.",
    };
  if (answer === "Access to checkout requires a user decision.")
    return { ...usage, decision: "blocked", remaining: answer };
  if (answer.startsWith("Completed batch ")) {
    const count = state.followUps ?? 0;
    return {
      ...usage,
      decision: "continue",
      advanced: true,
      resolvedPrevious:
        state.request.includes("distinct gaps") ||
        (state.request === "Process twelve batches." && count % 3 === 0),
      progress: answer,
      question: `Verify batch ${count + 1} and process the next outstanding batch.`,
    };
  }
  if (answer.startsWith("CI result:"))
    return { ...usage, decision: "continue", question: "Verify the failed checkout checks." };
  if (answer === "The checkout suite still needs to run.")
    return { ...usage, decision: "continue", question: "Run checkout now and report failures." };
  if (answer === "Waiting for CI.") return { ...usage, decision: "waiting" };
  if (answer === "I can run the requested tests if you like.")
    return {
      ...usage,
      decision: "continue",
      question:
        [
          "Run the checkout tests and report the pass and failure counts.",
          "Which checkout suites are available in the test runner? Run the matching suite.",
          "Run one checkout case in isolation to locate the first failure.",
          "What prevents checkout from starting? Capture the failing command and exit code.",
        ][state.questions.length] ?? "Check the checkout runner configuration.",
      remaining: "Run the requested tests.",
    };
  return { ...usage, decision: "accept", progress: answer.slice(0, 160), remaining: "" };
}

export async function prepareSupervision(
  thread: ChatThread,
  state: Supervision,
  signal: AbortSignal,
  mock: boolean,
  prior?: Supervision,
) {
  // Never splice a clipped instruction into a new assignment. A pause ends continuity.
  const combined = prior && `${prior.request}\n\nLatest user message: ${state.request}`;
  const previous =
    combined && combined.length <= 3000 && prior?.status !== "paused" ? prior : undefined;
  const result = await evaluate(thread, state, undefined, signal, mock, previous);
  if (result?.decision !== "prepare") state.status = "unavailable";
  else {
    if (previous && combined && result.continues) {
      state.request = combined;
      state.goalMessageId = previous.goalMessageId;
      state.evidence = previous.evidence;
      state.followUps = previous.followUps ?? previous.questions.length;
      state.stops = previous.stops;
      state.stopMessages = previous.stopMessages;
      state.progress = previous.progress;
      state.checklist = previous.checklist;
    }
    state.guidance = result.guidance;
    if (result.criteria?.length)
      state.checklist = [...new Set(result.criteria)].map((requirement) => ({
        requirement: redactRegisteredSecrets(requirement).slice(0, 180),
        status: "open",
        evidence: "Awaiting first reply",
      }));
  }
}

export async function reviewStop(
  thread: ChatThread,
  chain: Supervision,
  answer: ChatMessage,
  signal: AbortSignal,
  mock: boolean,
): Promise<Review> {
  const excerpt = redactRegisteredSecrets(answer.content).trim().slice(-600);
  const result = await decideStop(thread, chain, answer, signal, mock, excerpt);
  const state = result.next ?? chain;
  state.history = [
    ...(chain.history ?? []),
    {
      messageId: answer.id,
      question: chain.watch ? undefined : chain.questions.at(-1),
      answer: excerpt,
      decision: result.record.decision,
      remaining: state.remaining,
    },
  ].slice(-11);
  return result;
}

async function decideStop(
  thread: ChatThread,
  chain: Supervision,
  answer: ChatMessage,
  signal: AbortSignal,
  mock: boolean,
  excerpt: string,
): Promise<Review> {
  const count = chain.followUps ?? chain.questions.length;
  const review = await evaluate(thread, chain, answer, signal, mock);
  if (!review || review.decision === "prepare") return { record: { decision: "unavailable" } };
  const { decision, model, costUsd } = review;
  if (chain.checklist) {
    const assessments = mock
      ? chain.checklist.map(() => ({
          status:
            decision === "accept"
              ? ("met" as const)
              : decision === "blocked"
                ? ("blocked" as const)
                : ("open" as const),
          evidence: review.remaining || review.progress || excerpt,
        }))
      : review.assessments;
    if (assessments?.length === chain.checklist.length)
      chain.checklist = chain.checklist.map((item, i) => {
        const check = assessments[i];
        return check
          ? {
              requirement: item.requirement,
              status: check.status,
              evidence: redactRegisteredSecrets(check.evidence).slice(0, 240),
            }
          : item;
      });
  }
  const repeated = chain.history?.some((entry) => entry.answer === excerpt);
  const advanced =
    review.advanced && !repeated && !!review.progress?.trim() && review.progress !== chain.progress;
  chain.progress = review.progress ?? chain.progress;
  chain.remaining = review.remaining ?? (decision === "accept" ? "" : chain.remaining);
  const record = { decision, model, costUsd };
  if (decision === "accept" || decision === "blocked") return { record };
  if (decision === "waiting")
    return review.pending ? { record, pending: review.pending } : { record };

  const budget = goalBudget(thread.config.supervisorOptions);
  // Advancing part of the same work must not refill its message budget.
  const newStop =
    count === 0 || (!budget.legacy && (chain.watch || (advanced && review.resolvedPrevious)));
  const stops = (chain.stops ?? (count ? 1 : 0)) + (newStop ? 1 : 0);
  const stopMessages = newStop ? 1 : (chain.stopMessages ?? count) + 1;
  if (stops > budget.maxStops || (budget.messagesPerStop && stopMessages > budget.messagesPerStop))
    return { record: { ...record, decision: "limit" } };

  // Count unsuccessful prompts, not the initial answer or a CI notification.
  const misses = advanced ? 0 : (chain.withoutProgress ?? 0) + (count && !chain.watch ? 1 : 0);
  chain.withoutProgress = misses;
  const action = review.question;
  if (!action) return { record: { ...record, decision: "unavailable" } };
  if (misses >= 4) {
    chain.remaining = chain.remaining || action;
    return { record: { ...record, decision: "stalled" } };
  }
  return {
    record,
    next: {
      ...chain,
      stops,
      stopMessages,
      followUps: count + 1,
      questions: [...chain.questions, action].slice(-10),
    },
  };
}

export async function watchStillCurrent(
  thread: ChatThread,
  state: Supervision,
  signal: AbortSignal,
) {
  const watch = state.watch;
  const pull = watch && githubPullReference(watch.url);
  if (!watch || !pull) return false;
  const reviewed = state.work?.pulls.find((entry) => entry.url === watch.url);
  if (reviewed?.ci !== "failure" && reviewed?.ci !== "success") return false;
  const current = await readLinkedPullStatus(
    pull,
    linkedPullDeps(null),
    AbortSignal.any([signal, AbortSignal.timeout(5000)]),
  );
  const ref = resolveSessionRef(thread.id);
  return (
    !!ref &&
    current.state === "open" &&
    current.head === watch.head &&
    current.ci.state === reviewed.ci &&
    listSessionAssociations(ref).some((link) => link.kind === "github_pr" && link.id === watch.url)
  );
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
    SESSION_GOAL_WATCH,
  );
  state.watch = { ...pending, id: monitor.id, expiresAt: monitor.expires_at * 1000 };
}

export function cancelWatch(thread: ChatThread) {
  const watch = thread.supervision?.watch;
  if (!watch) return;
  const store = new MonitorStore(getSqlite());
  const active = store
    .list(thread.id)
    .some((m) => m.id === watch.id && m.state === "active" && isSessionGoalWatch(m.label));
  if (active) store.stop(watch.id, "supervisor");
  delete thread.supervision?.watch;
}
