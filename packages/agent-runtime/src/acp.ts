import {
  type ClientCapabilities,
  type ClientConnection,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  client,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type InitializeResponse,
  type ListSessionsResponse,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  ndJsonStream,
  PROTOCOL_VERSION,
  type PromptRequest,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk";
import { signalProcessGroup } from "@orcai/core/background-jobs";
import {
  AGENT_COMMAND_PATTERN,
  CHAT_QUESTION_DISMISS_ANSWER,
  CHAT_SUBAGENT_MAX_ITEMS,
  type ChatQuestion,
  ChatQuestionSchema,
  type ChatSubagentActivity,
  type ChatSubagentPayload,
} from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { type HostProcess, hostBinary, hostIsDirectory, hostSpawn } from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import type { AgentCapabilities } from "@orcai/core/types";
import { z } from "zod";
import { createAcpxParser } from "./acpx.js";
import { ACP_CAPABILITIES, CURSOR_CAPABILITIES, OPENCODE_CAPABILITIES } from "./capabilities.js";
import { acpElicitationForm } from "./elicitation.js";
import { sessionExecHost } from "./execution-host.js";
import { agentEventSize, boundAgentEvent, endStdin, stderrTail, writeToStdin } from "./io.js";
import { buildOrcMcpServer } from "./orc-mcp.js";
import { planEvent, planFromToolInput } from "./plan.js";
import { registerBackend } from "./registry.js";
import {
  type AgentBackend,
  type AgentEvent,
  type AgentSession,
  type ImageAttachment,
  isSpeakTool,
  NativeSessionUnavailableError,
  type PermissionResult,
  type SessionOpts,
  SteerNotConsumedError,
} from "./types.js";

export type AcpEffortChoice = { value: string; label: string };

type SteeringResponse = {
  outcome?: "injected" | "promptRequired" | "startedNewTurn";
  reason?: string;
};

/** Effort levels from a thought_level select option, flattening option groups. */
function effortChoicesOf(option: SessionConfigOption | undefined): AcpEffortChoice[] | undefined {
  if (option?.type !== "select" || option.category !== "thought_level") return undefined;
  const choices = option.options
    .flatMap((entry) => ("group" in entry ? entry.options : [entry]))
    .slice(0, 16)
    .map((entry) => ({ value: entry.value, label: entry.name || entry.value }));
  return choices.length ? choices : undefined;
}

function thoughtLevelOption(
  options: readonly SessionConfigOption[],
): SessionConfigOption | undefined {
  return options.find((option) => option.category === "thought_level" && option.type === "select");
}

type ChildSessionMeta = { id: string; title?: string; parentId?: string };

const RetryStatusSchema = z.object({
  attempt: z.number().int().nonnegative(),
  nextRetryAt: z.string(),
  error: z.object({ type: z.string(), message: z.string() }).partial().optional(),
});
type RetryStatus = z.infer<typeof RetryStatusSchema>;

/** OpenCode 2.6+ streams child sessions through an extension notification. */
const ChildSessionUpdateSchema = z.discriminatedUnion("type", [
  z.object({
    rootSessionId: z.string().min(1),
    childSessionId: z.string().min(1),
    parentSessionId: z.string().min(1),
    depth: z.number().int().nonnegative(),
    title: z.string().nullish(),
    type: z.literal("update"),
    update: z.record(z.string(), z.unknown()),
  }),
  z.object({
    rootSessionId: z.string().min(1),
    childSessionId: z.string().min(1),
    parentSessionId: z.string().min(1),
    depth: z.number().int().nonnegative(),
    title: z.string().nullish(),
    type: z.literal("status"),
    status: z.enum(["created", "running", "completed", "failed", "interrupted"]),
    error: z.object({ type: z.string(), message: z.string() }).partial().nullish(),
  }),
]);

function retryStatus(value: unknown): RetryStatus | null {
  const parsed = RetryStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function retryDetail(retry: RetryStatus): string {
  return retry.error?.message?.trim() || retry.error?.type?.trim() || "";
}

const CursorQuestionSchema = z.object({
  title: z.string().optional(),
  questions: z
    .array(
      z.object({
        id: z.string(),
        prompt: z.string(),
        options: z.array(z.object({ id: z.string(), label: z.string() })),
        allowMultiple: z.boolean().optional(),
      }),
    )
    .min(1),
});
type CursorQuestion = z.infer<typeof CursorQuestionSchema>;
type CursorQuestionResponse = {
  outcome:
    | { outcome: "answered"; answers: { questionId: string; selectedOptionIds: string[] }[] }
    | { outcome: "skipped"; reason: string }
    | { outcome: "cancelled" };
};
const CursorPlanSchema = z.object({ plan: z.string() });
const CursorTodosSchema = z.object({
  todos: z.array(z.object({ id: z.string(), content: z.string(), status: z.string() })),
  merge: z.boolean().optional(),
});

function cursorAnswer(
  question: CursorQuestion,
  answers: Record<string, string[]>,
): CursorQuestionResponse {
  const typed: string[] = [];
  const chosen = question.questions.flatMap((entry) => {
    const ids = (answers[entry.id] ?? [])
      .filter((value) => value !== CHAT_QUESTION_DISMISS_ANSWER)
      .flatMap((value) => {
        const option = entry.options.find((item) => item.label === value);
        if (!option) typed.push(`${entry.prompt}: ${value}`);
        return option ? [option.id] : [];
      });
    return ids.length ? [{ questionId: entry.id, selectedOptionIds: ids }] : [];
  });
  if (typed.length)
    return {
      outcome: {
        outcome: "skipped",
        reason: `The user answered in their own words. ${typed.join("; ")}`,
      },
    };
  if (!chosen.length)
    return { outcome: { outcome: "skipped", reason: CHAT_QUESTION_DISMISS_ANSWER } };
  return { outcome: { outcome: "answered", answers: chosen } };
}

/**
 * OpenCode's native question tool blocks the turn until its form is answered.
 * Versions that surface it over ACP send `elicitation/create` referencing the
 * tool call within milliseconds (verified on 2.2.6 and 2.3.0); a question tool
 * call that stays pending without one can never be answered through ORC, so it
 * fails the turn instead of hanging silently (#512).
 */
const QUESTION_SURFACE_GRACE_MS = 30_000;
const QUESTION_NOT_SURFACED_MESSAGE =
  "The agent asked a question with its native question tool, but the question never reached ORC over ACP. The turn was stopped instead of waiting forever. Update the agent on the execution host if this repeats.";

type QuestionToolFrame = {
  sessionUpdate?: string;
  toolCallId?: string;
  name?: unknown;
  title?: string | null;
  status?: string | null;
};

/** OpenCode tags child-session updates with _meta["opencode/child-session"]. */
function childSessionMeta(update: unknown): ChildSessionMeta | null {
  const meta = (update as { _meta?: Record<string, unknown> } | null)?._meta?.[
    "opencode/child-session"
  ];
  if (!meta || typeof meta !== "object") return null;
  const record = meta as { id?: unknown; title?: unknown; parentID?: unknown };
  if (typeof record.id !== "string" || !record.id) return null;
  return {
    id: record.id.slice(0, 200),
    ...(typeof record.title === "string" && record.title
      ? { title: record.title.slice(0, 200) }
      : {}),
    ...(typeof record.parentID === "string" && record.parentID
      ? { parentId: record.parentID.slice(0, 200) }
      : {}),
  };
}

/** The child session a completed parent tool call spawned, when it names one. */
function completedChildSession(update: {
  sessionUpdate?: string;
  status?: string | null;
  rawOutput?: unknown;
}): { id: string; failed: boolean } | null {
  if (update.sessionUpdate !== "tool_call_update") return null;
  if (update.status !== "completed" && update.status !== "failed") return null;
  const output = update.rawOutput;
  if (!output || typeof output !== "object") return null;
  const record = output as { metadata?: { sessionId?: unknown }; sessionId?: unknown };
  const id = record.metadata?.sessionId ?? record.sessionId;
  if (typeof id !== "string" || !id) return null;
  return { id: id.slice(0, 200), failed: update.status === "failed" };
}

/** Inline child activity keeps bounded excerpts; the full transcript stays in the child session. */
const CHILD_INPUT_LIMIT = 1000;
const CHILD_RESULT_LIMIT = 2000;

function appendChildActivity(
  activity: ChatSubagentActivity,
  event: AgentEvent,
): ChatSubagentActivity {
  if (event.type === "tool_use") {
    const input = event.data.input.slice(0, CHILD_INPUT_LIMIT);
    const at = activity.findIndex((item) => item.type === "tool" && item.id === event.data.id);
    if (at >= 0) {
      const next = [...activity];
      const previous = next[at];
      if (previous?.type === "tool") next[at] = { ...previous, name: event.data.name, input };
      return next;
    }
    return [...activity, { type: "tool", ...event.data, input, startedAt: Date.now() }].slice(
      -CHAT_SUBAGENT_MAX_ITEMS,
    ) as ChatSubagentActivity;
  }
  if (event.type === "tool_result") {
    return activity.map((item) =>
      item.type === "tool" && item.id === event.data.toolUseId
        ? {
            ...item,
            result: event.data.content.slice(0, CHILD_RESULT_LIMIT),
            isError: event.data.isError,
          }
        : item,
    );
  }
  if (event.type === "thinking") {
    const last = activity[activity.length - 1];
    if (last?.type === "thinking")
      return [...activity.slice(0, -1), { ...last, text: (last.text + event.data).slice(-20000) }];
    return [...activity, { type: "thinking", id: ulid(), text: event.data.slice(0, 20000) }].slice(
      -CHAT_SUBAGENT_MAX_ITEMS,
    ) as ChatSubagentActivity;
  }
  return activity;
}

type ChildState = {
  nodeId: string;
  parentId?: string;
  title?: string;
  startedAt: number;
  status: "running" | "completed" | "failed" | "stopped";
  parse: (line: string) => AgentEvent[];
  activity: ChatSubagentActivity;
  text: string;
};

export class AcpSession implements AgentSession {
  readonly id = ulid();
  capabilities: AgentCapabilities = { ...ACP_CAPABILITIES };
  private connection: ClientConnection | undefined;
  private child: HostProcess | undefined;
  private runtimeId: string | undefined;
  /** The folder the session actually runs in; a resume can move it into a worktree. */
  private effectiveCwd: string;
  private movedFrom: string | undefined;
  private contextWindow: number | undefined;
  private moveNoted = false;
  private sessionList = false;
  private canDeleteSession = false;
  private canResumeSession = false;
  private canCloseSession = false;
  private sessionAttached = false;
  private readonly openCode: boolean;
  /** OpenCode 2.x steers through `_session/steering`; a second prompt is rejected. */
  private steeringExtension = false;
  /**
   * ACP has no system slot: the instructions ride in the first prompt that
   * reaches the agent and live in its history afterwards. The caller keeps
   * offering them until a turn confirms delivery (opts.systemPromptDelivered),
   * so a first turn that never reached the agent is offered them again.
   */
  readonly systemPromptOnce = true;
  private systemPromptPending = true;
  private closed = false;
  private done = true;
  private busy = false;
  private cancelling = false;
  private readonly reasons: string[] = [];
  private readonly rejected = new Set<string>();
  private replaying = false;
  private turnCompacted = false;
  /** Compaction IDs already announced in the current turn, so patches do not repeat status. */
  private readonly compactions = new Map<string, string>();
  private failure: string | undefined;
  private stderr = stderrTail(null);
  private outputBytes = 0;
  private readonly queue: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private parse = createAcpxParser();
  /** Live child sessions (OpenCode subagents), keyed by their native session id. */
  private readonly children = new Map<string, ChildState>();
  // OpenCode can finish the launcher and parent prompt while a child is still working.
  private readonly openChildren = new Set<string>();
  private childrenSettled: (() => void) | undefined;
  /** Task tool calls shown as subagents when the agent does not stream the child session. */
  private readonly tasks = new Map<string, ChatSubagentPayload>();
  /** Notices from session setup; send() clears the queue, so they wait for the turn. */
  private readonly setupNotes: string[] = [];
  private readonly pending = new Map<
    string,
    { params: RequestPermissionRequest; resolve: (value: RequestPermissionResponse) => void }
  >();
  private readonly questions = new Map<
    string,
    { answer: (answers: Record<string, string[]>) => void; cancel: () => void }
  >();
  private readonly todos = new Map<string, { id: string; content: string; status: string }>();
  /** Pending OpenCode `question` tool calls awaiting their elicitation, by tool-call id. */
  private readonly questionSurfaceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly opts: SessionOpts,
    private readonly command: readonly string[],
    initial: AgentCapabilities = ACP_CAPABILITIES,
    private readonly guardNativeQuestions = false,
    private readonly allowOtherAnswers = false,
    openCode = false,
  ) {
    this.openCode = openCode || opts.acpAgent === "opencode";
    this.capabilities = { ...initial };
    this.runtimeId = opts.runtimeSessionId;
    this.effectiveCwd = opts.cwd;
  }

  private push(raw: AgentEvent): void {
    if (this.closed) return;
    const event = boundAgentEvent(raw, this.outputBytes, loadConfig().agent_output.max_turn_bytes);
    if (event.type !== "subagent") this.outputBytes += agentEventSize(event);
    this.queue.push(event);
    this.wake?.();
    this.wake = undefined;
  }

  private fail(message: string, withStderr = true): void {
    if (this.failure || this.closed) return;
    this.childrenSettled?.();
    this.failure = withStderr ? this.stderr.append(message) : message;
    if (!this.done) this.queue.push({ type: "error", data: this.failure });
    this.done = true;
    this.clearQuestionSurfaceTimers();
    this.cancelPending();
    this.wake?.();
    this.connection?.close();
    this.child?.kill();
  }

  private cancelPermissions(): void {
    for (const pending of [...this.pending.values()])
      pending.resolve({ outcome: { outcome: "cancelled" } });
    this.pending.clear();
  }

  private cancelQuestions(): void {
    for (const question of [...this.questions.values()]) question.cancel();
    this.questions.clear();
  }

  private cancelPending(): void {
    this.cancelPermissions();
    this.cancelQuestions();
  }

  /** Stop watching every pending native question (turn end, close, or failure). */
  private clearQuestionSurfaceTimers(): void {
    for (const timer of this.questionSurfaceTimers.values()) clearTimeout(timer);
    this.questionSurfaceTimers.clear();
  }

  /** A surfaced question (its elicitation arrived) no longer needs the guard. */
  private clearQuestionSurface(toolCallId: string | undefined): void {
    if (!toolCallId) return;
    const timer = this.questionSurfaceTimers.get(toolCallId);
    if (timer) {
      clearTimeout(timer);
      this.questionSurfaceTimers.delete(toolCallId);
    }
  }

  /** Arms or disarms the no-deadlock guard from a parent tool-call frame. */
  private watchQuestionTool(update: unknown): void {
    if (!this.guardNativeQuestions || this.closed || this.failure) return;
    const frame = update as QuestionToolFrame;
    if (frame.sessionUpdate !== "tool_call" && frame.sessionUpdate !== "tool_call_update") return;
    const toolCallId = frame.toolCallId;
    if (!toolCallId) return;
    const status = frame.status;
    if (status === "completed" || status === "failed" || status === "cancelled") {
      this.clearQuestionSurface(toolCallId);
      return;
    }
    const isQuestion = frame.title === "question" || frame.name === "question";
    if (!isQuestion) return;
    if (status !== "pending" && status !== "in_progress") return;
    if (this.questionSurfaceTimers.has(toolCallId)) return;
    const grace = this.opts.acpQuestionSurfaceMs ?? QUESTION_SURFACE_GRACE_MS;
    const timer = setTimeout(() => {
      this.questionSurfaceTimers.delete(toolCallId);
      if (this.closed || this.failure || this.done) return;
      this.push({ type: "error", data: QUESTION_NOT_SURFACED_MESSAGE });
      // close() cancels the turn first, so the agent can settle its own form
      // instead of leaving it pending in its store.
      void this.close();
    }, grace);
    timer.unref();
    this.questionSurfaceTimers.set(toolCallId, timer);
  }

  private async request<T>(operation: Promise<T>, method: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`ACP ${method} timed out.`)), 30000);
        }),
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message.trim() : "";
      // An agent-reported failure already explains itself; the generic hint only
      // helps when the agent never answered.
      if (message && message !== `ACP ${method} timed out.`)
        throw new Error(`ACP ${method} failed: ${message}`);
      throw new Error(
        `ACP ${method} failed. Check the agent's login, protocol support and configuration.`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** Ask a capable agent where it keeps a saved session; sessions can move into worktrees. */
  private async savedDirectory(sessionId: string): Promise<string | undefined> {
    if (!this.sessionList || !this.connection) return undefined;
    const listed = await this.request(
      this.connection.agent.request<ListSessionsResponse>("session/list", { cwd: null }),
      "session/list",
    );
    return listed.sessions.find((session) => session.sessionId === sessionId)?.cwd;
  }

  private permission(
    params: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    if (
      this.replaying ||
      this.closed ||
      this.failure ||
      !this.busy ||
      this.done ||
      this.cancelling ||
      params.sessionId !== this.runtimeId ||
      signal.aborted
    )
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    // Never turn an ordinary ORC approval into the agent's persistent policy.
    const once = params.options.find((option) => option.kind === "allow_once");
    if (
      (this.opts.autoApprove || isSpeakTool(params.toolCall.name ?? params.toolCall.title ?? "")) &&
      once
    )
      return Promise.resolve({ outcome: { outcome: "selected", optionId: once.optionId } });
    const id = ulid();
    return new Promise<RequestPermissionResponse>((resolve) => {
      const finish = (value: RequestPermissionResponse) => {
        signal.removeEventListener("abort", abort);
        if (this.pending.delete(id))
          this.push({ type: "request_resolved", data: { requestId: id } });
        resolve(value);
      };
      const abort = () => finish({ outcome: { outcome: "cancelled" } });
      this.pending.set(id, { params, resolve: finish });
      signal.addEventListener("abort", abort, { once: true });
      // A child session's approval names the subagent so the prompt is unambiguous.
      const child = childSessionMeta(params.toolCall);
      const title = params.toolCall.title ?? "Agent action";
      this.push({
        type: "permission_request",
        data: {
          requestId: id,
          tool: params.toolCall.kind ?? "tool",
          command: child?.title ? `${child.title}: ${title}` : title,
          input: { toolCall: params.toolCall },
          cwd: this.effectiveCwd,
          allowSession: params.options.some((option) => option.kind === "allow_always"),
          grant: JSON.stringify(params.toolCall.rawInput ?? title),
        },
      });
    });
  }

  private elicitation(
    params: CreateElicitationRequest,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    // The question surfaced over ACP, so the guard must not fire for it. A form
    // elicitation without a toolCallId clears every watch rather than risk
    // failing a turn that is legitimately waiting (#512).
    const surfacedToolCallId = (params as { toolCallId?: unknown }).toolCallId;
    if (typeof surfacedToolCallId === "string" && surfacedToolCallId)
      this.clearQuestionSurface(surfacedToolCallId);
    else this.clearQuestionSurfaceTimers();
    if (
      this.replaying ||
      this.closed ||
      this.failure ||
      !this.busy ||
      this.done ||
      this.cancelling ||
      signal.aborted ||
      ("sessionId" in params && params.sessionId !== this.runtimeId)
    )
      return Promise.resolve({ action: "cancel" });
    if (params.mode !== "form") {
      this.push({
        type: "system_status",
        data:
          params.mode === "url"
            ? "This agent needs input in its native client: it requested URL elicitation."
            : `This agent needs input in its native client: unsupported elicitation mode "${params.mode}".`,
      });
      return Promise.resolve({ action: "decline" });
    }
    const id = ulid();
    let form: ReturnType<typeof acpElicitationForm>;
    try {
      form = acpElicitationForm(id, params, { allowOther: this.allowOtherAnswers });
    } catch (error) {
      this.push({
        type: "system_status",
        data: `${error instanceof Error ? error.message : "The agent requested an unsupported form."} Continue in the agent's native client.`,
      });
      return Promise.resolve({ action: "decline" });
    }
    return this.ask(
      form.question,
      signal,
      (answers): CreateElicitationResponse => {
        let content: ReturnType<typeof form.content>;
        try {
          content = form.content(answers);
        } catch {
          // An answer that does not fit the form must not throw out of the answer
          // delivery and end the whole turn; cancel the elicitation so the agent
          // continues instead.
          return { action: "cancel" };
        }
        return content ? { action: "accept", content } : { action: "decline" };
      },
      { action: "cancel" },
    );
  }

  private ask<T>(
    question: ChatQuestion,
    signal: AbortSignal,
    answer: (answers: Record<string, string[]>) => T,
    cancelled: T,
  ): Promise<T> {
    return new Promise<T>((resolve) => {
      const finish = (value: T) => {
        signal.removeEventListener("abort", abort);
        if (this.questions.delete(question.requestId))
          this.push({ type: "request_resolved", data: { requestId: question.requestId } });
        resolve(value);
      };
      const abort = () => finish(cancelled);
      this.questions.set(question.requestId, {
        answer: (answers) => finish(answer(answers)),
        cancel: abort,
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
        return;
      }
      this.push({ type: "question_request", data: question });
    });
  }

  private cursorQuestion(
    params: CursorQuestion,
    signal: AbortSignal,
  ): Promise<CursorQuestionResponse> {
    const cancelled: CursorQuestionResponse = { outcome: { outcome: "cancelled" } };
    if (this.replaying || this.closed || this.failure || !this.busy || this.done || this.cancelling)
      return Promise.resolve(cancelled);
    const question = ChatQuestionSchema.safeParse({
      requestId: ulid(),
      questions: params.questions.map((entry) => ({
        id: entry.id,
        header: (params.title ?? "").slice(0, 500),
        question: entry.prompt,
        multiSelect: entry.allowMultiple === true,
        options: entry.options.map((option) => ({ label: option.label, description: "" })),
      })),
    });
    if (!question.success) {
      this.push({
        type: "system_status",
        data: "Cursor asked a question ORC cannot show; it continues without an answer.",
      });
      return Promise.resolve({
        outcome: { outcome: "skipped", reason: "The client could not display this question." },
      });
    }
    return this.ask(question.data, signal, (answers) => cursorAnswer(params, answers), cancelled);
  }

  private cursorTodos(params: z.infer<typeof CursorTodosSchema>): void {
    if (this.replaying || this.closed || this.done) return;
    if (!params.merge) this.todos.clear();
    for (const todo of params.todos) this.todos.set(todo.id, todo);
    const plan = planEvent("todos", [...this.todos.values()]);
    if (plan) this.push(plan);
  }

  private ensureChild(meta: ChildSessionMeta): ChildState {
    let state = this.children.get(meta.id);
    if (!state) {
      const adopted = [...this.tasks.values()].find(
        (task) =>
          task.status === "running" &&
          ![...this.children.values()].some((child) => child.nodeId === task.id),
      );
      const parent = meta.parentId ? this.children.get(meta.parentId) : undefined;
      state = {
        nodeId: adopted?.id ?? meta.id,
        ...(parent ? { parentId: parent.nodeId } : {}),
        startedAt: adopted?.startedAt ?? Date.now(),
        status: "running",
        parse: createAcpxParser(),
        activity: [],
        text: "",
      };
      this.children.set(meta.id, state);
    }
    if (meta.title) state.title = meta.title;
    return state;
  }

  /**
   * Child-session updates arrive on the parent's session id, tagged with the
   * child's identity. They accumulate into one inline transcript block per child
   * instead of mixing into the parent's text and tool stream.
   */
  private childUpdate(meta: ChildSessionMeta, params: { update: unknown }): void {
    const state = this.ensureChild(meta);
    const events = state.parse(JSON.stringify({ method: "session/update", params }));
    let discrete = false;
    for (const event of events) {
      if (event.type === "text") {
        state.text = (state.text + event.data).slice(-100000);
        continue;
      }
      if (event.type === "tool_use" || event.type === "tool_result") discrete = true;
      state.activity = appendChildActivity(state.activity, event);
    }
    // Text and thinking stream into the block silently; pushing every chunk would
    // resend the whole transcript each time. Discrete tool events carry it live.
    if (discrete) this.pushChild(state);
  }

  /** OpenCode 2.6+ reports child updates and lifecycle through an extension notification. */
  private extensionChildUpdate(value: unknown): void {
    if (this.replaying || this.closed || this.done) return;
    const parsed = ChildSessionUpdateSchema.safeParse(value);
    if (!parsed.success) return;
    const payload = parsed.data;
    if (payload.rootSessionId !== this.runtimeId) return;
    const meta: ChildSessionMeta = {
      id: payload.childSessionId.slice(0, 200),
      ...(payload.title ? { title: payload.title.slice(0, 200) } : {}),
      ...(payload.parentSessionId && payload.parentSessionId !== this.runtimeId
        ? { parentId: payload.parentSessionId.slice(0, 200) }
        : {}),
    };
    if (payload.type === "update") {
      this.childUpdate(meta, { update: payload.update });
      return;
    }
    if (payload.status === "created" || payload.status === "running")
      this.openChildren.add(meta.id);
    else if (this.openChildren.delete(meta.id) && !this.openChildren.size) this.childrenSettled?.();
    const existing = this.children.get(meta.id);
    const state = this.ensureChild(meta);
    if (payload.status === "created") {
      state.status = "running";
      this.pushChild(state);
      return;
    }
    if (payload.status === "running") {
      if (existing && existing.status === "running") return;
      state.status = "running";
      this.pushChild(state);
      return;
    }
    state.status =
      payload.status === "completed"
        ? "completed"
        : payload.status === "failed"
          ? "failed"
          : "stopped";
    if (payload.status === "failed") {
      const detail = payload.error?.message?.trim();
      if (detail)
        state.activity = [
          ...state.activity,
          { type: "status", id: ulid(), text: `Failed: ${detail}`.slice(0, 2000) },
        ].slice(-CHAT_SUBAGENT_MAX_ITEMS) as ChatSubagentActivity;
    }
    this.pushChild(state);
  }

  private compactionUpdate(compactionId: string, status: string, error?: string): void {
    const previous = this.compactions.get(compactionId);
    this.compactions.set(compactionId, status);
    if (status === "in_progress") {
      if (previous !== "in_progress")
        this.push({ type: "system_status", data: "Compacting context…" });
      return;
    }
    if (status === "completed") {
      if (previous === "completed") return;
      this.turnCompacted = true;
      this.push({ type: "system_status", data: "Context compacted." });
      return;
    }
    if (status === "failed") {
      if (previous === "failed") return;
      const detail = error?.trim();
      this.push({
        type: "system_status",
        data: detail ? `Compaction failed: ${detail}` : "Compaction failed.",
      });
      return;
    }
    if (status === "cancelled") {
      if (previous === "cancelled") return;
      this.push({ type: "system_status", data: "Compaction cancelled." });
    }
  }

  private sessionInfoUpdate(update: { _meta?: Record<string, unknown> | null }): void {
    const meta = update._meta;
    if (!meta) return;
    const compaction = meta["opencode/compaction"];
    if (compaction && typeof compaction === "object") {
      const record = compaction as { status?: unknown; messageId?: unknown; error?: unknown };
      if (typeof record.messageId === "string" && record.messageId) {
        const errorObject =
          record.error && typeof record.error === "object"
            ? (record.error as { type?: unknown; message?: unknown })
            : undefined;
        const errorMessage =
          typeof errorObject?.message === "string"
            ? errorObject.message
            : typeof record.error === "string"
              ? record.error
              : undefined;
        const errorType = typeof errorObject?.type === "string" ? errorObject.type : "";
        const status =
          record.status === "started"
            ? "in_progress"
            : record.status === "completed"
              ? "completed"
              : record.status === "failed"
                ? errorType === "aborted" || errorType === "compaction.interrupted"
                  ? "cancelled"
                  : "failed"
                : "";
        if (status) this.compactionUpdate(record.messageId, status, errorMessage);
      }
    }
    if ("opencode/retry" in meta) {
      const retry = retryStatus(meta["opencode/retry"]);
      if (!retry) return;
      const at = Date.parse(retry.nextRetryAt);
      const seconds = Number.isFinite(at) ? Math.max(0, Math.ceil((at - Date.now()) / 1000)) : null;
      const wait =
        seconds === null
          ? "Retrying the model request"
          : seconds > 0
            ? `Retrying in ${seconds}s`
            : "Retrying now";
      const detail = retryDetail(retry);
      this.push({
        type: "system_status",
        data: `${wait} (attempt ${retry.attempt})${detail ? `: ${detail}` : ""}`,
      });
    }
  }

  private pushChild(state: ChildState): void {
    this.push({
      type: "subagent",
      data: {
        id: state.nodeId,
        ...(state.parentId ? { parentId: state.parentId } : {}),
        ...(state.title ? { title: state.title } : {}),
        status: state.status,
        startedAt: state.startedAt,
        ...(state.status === "running" ? {} : { durationMs: Date.now() - state.startedAt }),
        activity: state.activity,
        ...(state.text ? { text: state.text } : {}),
      },
    });
  }

  private taskUpdate(update: {
    sessionUpdate?: string;
    toolCallId?: string;
    title?: string | null;
    status?: string | null;
    rawInput?: unknown;
  }): void {
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    if (!update.toolCallId) return;
    const input = (update.rawInput ?? {}) as {
      subagent_type?: unknown;
      description?: unknown;
      _toolName?: unknown;
    };
    const known = this.tasks.get(update.toolCallId);
    if (!known && typeof input.subagent_type !== "string" && input._toolName !== "task") return;
    if ([...this.children.values()].some((child) => child.nodeId === update.toolCallId)) return;
    const startedAt = known?.startedAt ?? Date.now();
    const status: ChatSubagentPayload["status"] =
      update.status === "completed"
        ? "completed"
        : update.status === "failed"
          ? "failed"
          : update.status === "cancelled"
            ? "stopped"
            : "running";
    const title =
      typeof input.description === "string" && input.description
        ? input.description
        : (known?.title ?? update.title ?? "Subagent");
    const next: ChatSubagentPayload = {
      id: update.toolCallId.slice(0, 200),
      title: title.slice(0, 200),
      status,
      startedAt,
      ...(status === "running" ? {} : { durationMs: Date.now() - startedAt }),
      activity: [],
    };
    if (known && known.status === next.status && known.title === next.title) return;
    this.tasks.set(update.toolCallId, next);
    this.push({ type: "subagent", data: next });
  }

  /** Older agents only signal completion through the parent task call. */
  private finishChild(id: string, failed: boolean): void {
    if (this.openChildren.has(id)) return;
    const state = this.children.get(id);
    if (state?.status !== "running") return;
    state.status = failed ? "failed" : "completed";
    this.pushChild(state);
  }

  async initialize(): Promise<void> {
    if (this.closed) throw new Error("ACP connection is closed.");
    try {
      this.child = await spawnAcp(this.opts, this.command, "pipe");
      const child = this.child;
      this.stderr = stderrTail(child.proc.stderr);
      if (!child.proc.stdout || typeof child.proc.stdout === "number")
        throw new Error("ACP agent has no protocol output.");
      const output = new WritableStream<Uint8Array>({
        write: (data) => {
          writeToStdin(child.proc.stdin, data);
        },
        close: () => endStdin(child.proc.stdin),
      });
      this.connection = client({ name: "orc" })
        .onRequest("session/request_permission", ({ params, signal }) =>
          this.permission(params, signal),
        )
        .onRequest("elicitation/create", ({ params, signal }) => this.elicitation(params, signal))
        .onNotification("session/update", ({ params }) => {
          if (this.replaying || this.closed || params.sessionId !== this.runtimeId || this.done)
            return;
          // Projected child updates carry the parent's session id and must route to
          // the child before any parent-only update handling.
          const child = childSessionMeta(params.update);
          if (child) {
            this.childUpdate(child, params);
            return;
          }
          if (params.update.sessionUpdate === "config_option_update") {
            // A model change can change the effort levels the session offers.
            const choices = effortChoicesOf(thoughtLevelOption(params.update.configOptions ?? []));
            const next = { ...this.capabilities };
            if (choices) next.effortChoices = choices;
            else delete next.effortChoices;
            this.capabilities = next;
            this.push({ type: "capabilities", data: next });
            return;
          }
          if (params.update.sessionUpdate === "usage_update") {
            if (Number.isSafeInteger(params.update.size) && params.update.size > 0)
              this.contextWindow = params.update.size;
            return;
          }
          if (params.update.sessionUpdate === "session_info_update") {
            this.sessionInfoUpdate(params.update);
            return;
          }
          if (params.update.sessionUpdate === "compaction_update") {
            this.compactionUpdate(
              params.update.compactionId,
              params.update.status,
              typeof params.update.error === "string" ? params.update.error : undefined,
            );
            return;
          }
          if (params.update.sessionUpdate === "compaction_summary_chunk") {
            if (!this.compactions.has(params.update.compactionId))
              this.compactionUpdate(params.update.compactionId, "in_progress");
            return;
          }
          if (
            this.reasons.length &&
            this.capabilities.steering === true &&
            ((params.update.sessionUpdate === "tool_call" &&
              !this.rejected.has(params.update.toolCallId)) ||
              params.update.sessionUpdate === "agent_message_chunk")
          )
            void this.steer(this.reasons.splice(0).join("\n\n")).catch(() =>
              this.push({
                type: "system_status",
                data: "The agent kept working before your reason arrived. Send it as a message.",
              }),
            );
          this.watchQuestionTool(params.update);
          const events = this.parse(JSON.stringify({ method: "session/update", params }));
          for (const event of events) {
            this.push(event);
            // OpenCode and other ACP agents publish their checklist as a tool call.
            if (event.type === "tool_use") {
              const plan = planFromToolInput(event.data.name, event.data.input);
              if (plan) this.push(plan);
            }
          }
          const finished = completedChildSession(params.update);
          if (finished) this.finishChild(finished.id, finished.failed);
          this.taskUpdate(params.update);
          if (params.update.sessionUpdate === "plan") {
            const plan = planEvent("plan", params.update.entries ?? []);
            if (plan) this.push(plan);
          } else if (
            (params.update.sessionUpdate === "agent_message_chunk" ||
              params.update.sessionUpdate === "agent_thought_chunk") &&
            params.update.content.type !== "text"
          )
            this.push({
              type: "system_status",
              data: `Agent returned ${params.update.content.type} content; view it in the native agent.`,
            });
        })
        .onNotification(
          "opencode/session/child_update",
          (params: unknown) => params,
          ({ params }) => this.extensionChildUpdate(params),
        )
        .onRequest(
          "cursor/ask_question",
          (params) => CursorQuestionSchema.parse(params),
          ({ params, signal }) => this.cursorQuestion(params, signal),
        )
        .onRequest(
          "cursor/create_plan",
          (params) => CursorPlanSchema.parse(params),
          ({ params }) => {
            if (!this.replaying && !this.closed && !this.done && params.plan.trim())
              this.push({ type: "text", data: `\n\n${params.plan.trim()}\n` });
            return { outcome: { outcome: "accepted" } };
          },
        )
        .onRequest(
          "cursor/update_todos",
          (params) => CursorTodosSchema.parse(params),
          ({ params }) => {
            this.cursorTodos(params);
            return {};
          },
        )
        .connect(
          ndJsonStream(output, child.proc.stdout, {
            maxMessageBytes: loadConfig().agent_output.max_message_bytes,
          }),
        );
      void this.connection.closed.then(async () => {
        await this.stderr.settled();
        if (!this.closed)
          this.fail("ACP connection closed. Resume this conversation after checking the agent.");
      });
      void child.proc.exited.then(async () => {
        await this.stderr.settled();
        if (!this.closed)
          this.fail("ACP agent exited. Resume this conversation after checking the agent.");
      });
      const agent = this.connection.agent;
      const clientCapabilities: ClientCapabilities = {
        elicitation: { form: {} },
        // Advertise the ID-addressed compaction contract so OpenCode streams
        // compaction lifecycle and summary updates instead of legacy markers.
        session: { compaction: {} },
        // OpenCode streams subagent activity on the parent session only when the
        // client opts in; other ACP agents ignore the unknown key.
        _meta: { "opencode/child-session-updates": true },
      };
      const initialized = await this.request(
        agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "orc", version: "1" },
          clientCapabilities,
        }),
        "initialize",
      );
      if (initialized.protocolVersion !== PROTOCOL_VERSION)
        throw new Error("Unsupported ACP protocol version.");
      const native = initialized.agentCapabilities;
      this.steeringExtension =
        (initialized as { _meta?: { steering?: { supported?: boolean } } })._meta?.steering
          ?.supported === true;
      this.sessionList = native?.sessionCapabilities?.list != null;
      this.canDeleteSession = native?.sessionCapabilities?.delete != null;
      this.canResumeSession = native?.sessionCapabilities?.resume != null;
      this.canCloseSession = native?.sessionCapabilities?.close != null;
      this.capabilities = {
        ...this.capabilities,
        source: "negotiated",
        resume: native?.loadSession === true || this.canResumeSession,
        images: native?.promptCapabilities?.image === true,
        mcp: native?.mcpCapabilities?.http === true,
        // `session/fork` is unstable in ACP, so only trust the negotiated handshake.
        fork: native?.sessionCapabilities?.fork != null,
        // Form elicitation is a client capability. The agent may use it after this handshake.
        questions: true,
        // ACP has no steering field. The backend's declaration survives the
        // handshake; steer() downgrades it if the agent rejects a mid-turn prompt.
      };
      const server = this.opts.orcMcp
        ? buildOrcMcpServer(
            sessionExecHost(this.opts),
            false,
            this.opts.orcMcpMode,
            this.opts.orcMcpProject,
            this.opts.orcPreviewSessionId ?? this.opts.attentionContext?.chatThreadId,
          )
        : null;
      if (server && !this.capabilities.mcp)
        throw new Error(
          "This ACP agent cannot connect to ORC over HTTP MCP. Disable ORC tools for this conversation or use ACPX.",
        );
      const mcpServers = server
        ? [
            {
              name: "orc",
              type: "http" as const,
              url: server.url,
              headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({
                name,
                value,
              })),
            },
          ]
        : [];
      const common = { cwd: this.effectiveCwd, mcpServers };
      let configOptions: SessionConfigOption[] = [];
      this.replaying = true;
      try {
        if (this.runtimeId) {
          if (!this.capabilities.resume)
            throw new Error(
              "This ACP agent cannot resume saved sessions; the original identity was preserved.",
            );
          const sessionId = this.runtimeId;
          const method = this.canResumeSession ? "session/resume" : "session/load";
          const restore = (cwd: string): Promise<ResumeSessionResponse | LoadSessionResponse> =>
            method === "session/resume"
              ? agent.request<ResumeSessionResponse, ResumeSessionRequest>("session/resume", {
                  ...common,
                  cwd,
                  sessionId,
                })
              : agent.request<LoadSessionResponse>("session/load", {
                  ...common,
                  cwd,
                  sessionId,
                });
          let loaded: ResumeSessionResponse | LoadSessionResponse;
          try {
            loaded = await this.request(restore(this.effectiveCwd), method);
          } catch (error) {
            // OpenCode can move a session into a worktree it created, so the folder
            // recorded by ORC no longer owns the session. Ask the agent where it
            // lives and resume it there instead of losing the conversation.
            const saved = await this.savedDirectory(sessionId).catch(() => null);
            if (!saved || saved === this.effectiveCwd) {
              if (
                saved !== null &&
                error instanceof Error &&
                error.message ===
                  `ACP ${method} failed: Invalid params: session not found: ${sessionId}`
              ) {
                throw new NativeSessionUnavailableError(error.message, { cause: error });
              }
              throw error;
            }
            if (!(await hostIsDirectory(sessionExecHost(this.opts), saved)))
              throw new Error(
                `ACP ${method} failed: the session moved to ${saved}, which is no longer available on the execution host.`,
              );
            loaded = await this.request(restore(saved), method);
            this.movedFrom = this.effectiveCwd;
            this.effectiveCwd = saved;
          }
          this.sessionAttached = true;
          configOptions = loaded?.configOptions ?? [];
        } else if (this.opts.forkSourceRuntimeId) {
          if (!this.capabilities.fork)
            throw new Error(
              "This ACP agent cannot fork sessions; its handshake advertises no session/fork.",
            );
          const forked = await this.request(
            agent.request<ForkSessionResponse, ForkSessionRequest>("session/fork", {
              ...common,
              sessionId: this.opts.forkSourceRuntimeId,
            }),
            "session/fork",
          );
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(forked.sessionId))
            throw new Error("ACP returned an invalid forked session identity.");
          this.runtimeId = forked.sessionId;
          this.sessionAttached = true;
          configOptions = forked.configOptions ?? [];
        } else {
          const created = await this.request(
            agent.request<NewSessionResponse, NewSessionRequest>("session/new", common),
            "session/new",
          );
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(created.sessionId))
            throw new Error("ACP returned an invalid session identity.");
          this.runtimeId = created.sessionId;
          this.sessionAttached = true;
          configOptions = created.configOptions ?? [];
        }
      } finally {
        this.replaying = false;
      }
      const model = configOptions.find(
        (option) => option.category === "model" && option.type === "select",
      );
      this.capabilities.modelSelection = !!model;
      if (this.opts.model) {
        if (!model)
          throw new Error(
            "This ACP agent does not expose model selection. Clear the explicit model or use ACPX.",
          );
        const choices =
          model.type === "select"
            ? model.options.flatMap((entry) => ("group" in entry ? entry.options : [entry]))
            : [];
        // A provider that removes a model from its config leaves saved defaults
        // stale. OpenCode can still start with its own default; another agent
        // rejects an id it did not advertise because its ids may be ambiguous.
        if (
          this.openCode &&
          choices.length &&
          !choices.some((entry) => entry.value === this.opts.model)
        ) {
          const fallback =
            model.currentValue && model.currentValue !== "default"
              ? ` (${model.currentValue})`
              : "";
          this.setupNotes.push(
            `Model "${this.opts.model}" is not available for this agent; using the agent default${fallback}.`,
          );
        } else {
          const changed = await this.request(
            agent.request<SetSessionConfigOptionResponse>("session/set_config_option", {
              sessionId: this.runtimeId,
              configId: model.id,
              value: this.opts.model,
            }),
            "session/set_config_option",
          );
          if (changed?.configOptions?.length) configOptions = changed.configOptions;
        }
      }
      const mode = configOptions.find(
        (option) => option.category === "mode" && option.type === "select",
      );
      const modes =
        mode?.type === "select"
          ? mode.options.flatMap((entry) => ("group" in entry ? entry.options : [entry]))
          : [];
      if (modes.some((entry) => entry.value === "plan")) {
        this.capabilities = { ...this.capabilities, permissionModes: ["default", "plan"] };
        const wanted =
          this.opts.permissionMode === "plan"
            ? "plan"
            : modes.find((entry) => entry.value !== "plan")?.value;
        if (mode && wanted && wanted !== mode.currentValue)
          await this.request(
            agent.request("session/set_config_option", {
              sessionId: this.runtimeId,
              configId: mode.id,
              value: wanted,
            }),
            "session/set_config_option",
          );
      }
      const effort = thoughtLevelOption(configOptions);
      const choices = effortChoicesOf(effort);
      if (choices) this.capabilities = { ...this.capabilities, effortChoices: choices };
      const saved = this.opts.chatAgentOptions;
      const requested = saved?.runtime === "opencode" ? saved.options.effort : undefined;
      if (requested && requested !== "default") {
        if (!choices)
          this.setupNotes.push(
            "This session does not expose effort levels; the agent default is used.",
          );
        else if (!choices.some((choice) => choice.value === requested))
          this.setupNotes.push(
            `Effort "${requested}" is not available for this model; the agent default is used.`,
          );
        else if (effort)
          await this.request(
            agent.request("session/set_config_option", {
              sessionId: this.runtimeId,
              configId: effort.id,
              value: requested,
            }),
            "session/set_config_option",
          );
      }
    } catch (error) {
      if (
        !this.opts.runtimeSessionId &&
        !this.opts.forkSourceRuntimeId &&
        this.canDeleteSession &&
        this.runtimeId &&
        this.connection
      ) {
        const connection = this.connection;
        const runtimeId = this.runtimeId;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          timer.unref();
          connection.agent
            .request("session/delete", { sessionId: runtimeId })
            .catch(() => {})
            .finally(() => {
              clearTimeout(timer);
              resolve();
            });
        });
      }
      await this.close();
      await this.stderr.settled();
      if (error instanceof NativeSessionUnavailableError) throw error;
      throw error instanceof Error ? new Error(this.stderr.append(error.message)) : error;
    }
  }

  async send(prompt: string, images?: ImageAttachment[]): Promise<void> {
    if (this.closed || this.failure || !this.connection || !this.runtimeId)
      throw new Error("ACP connection is unavailable.");
    if (this.busy) throw new Error("ACP turn is still running.");
    if (images?.length && !this.capabilities.images)
      throw new Error("This ACP agent does not accept images.");
    this.busy = true;
    this.cancelling = false;
    this.reasons.length = 0;
    this.rejected.clear();
    this.done = false;
    this.queue.length = 0;
    this.outputBytes = 0;
    this.turnCompacted = false;
    this.compactions.clear();
    this.parse = createAcpxParser();
    this.children.clear();
    this.openChildren.clear();
    this.tasks.clear();
    this.todos.clear();
    this.clearQuestionSurfaceTimers();
    this.push({ type: "capabilities", data: this.capabilities });
    for (const note of this.setupNotes.splice(0)) this.push({ type: "system_status", data: note });
    if (this.movedFrom && !this.moveNoted) {
      this.moveNoted = true;
      this.push({
        type: "system_status",
        data: `This session moved to ${this.effectiveCwd}; continuing there.`,
      });
    }
    const command = AGENT_COMMAND_PATTERN.test(prompt.trim());
    const append =
      !command && this.systemPromptPending && !this.opts.systemPromptDelivered
        ? this.opts.systemPromptAppend
        : undefined;
    // Once submitted, the agent's history owns the instructions; a later send
    // on this session must not repeat them.
    if (append) this.systemPromptPending = false;
    const text = command ? prompt.trim() : [append, prompt].filter(Boolean).join("\n\n");
    const { agent } = this.connection;
    const sessionId = this.runtimeId;
    const turn = (content: PromptRequest["prompt"]): Promise<PromptResponse> =>
      agent
        .request<PromptResponse, PromptRequest>("session/prompt", { sessionId, prompt: content })
        .then((result) => {
          const reasons = this.reasons.splice(0).join("\n\n");
          return reasons && result.stopReason === "end_turn" && !this.closed && !this.failure
            ? turn([{ type: "text", text: reasons }])
            : result;
        });
    void turn([
      { type: "text", text },
      ...(images ?? []).map((image) => ({
        type: "image" as const,
        mimeType: image.mimeType,
        data: Buffer.from(image.data).toString("base64"),
      })),
    ])
      .then(async (result) => {
        if (this.closed || this.failure) return;
        // The protocol connection dispatches notifications and responses concurrently.
        // Let final session/update frames flush before this turn stops accepting them.
        await Promise.resolve();
        if (this.closed || this.failure) return;
        while (
          result.stopReason === "end_turn" &&
          this.openChildren.size &&
          !this.cancelling &&
          !this.failure &&
          !this.closed
        ) {
          await new Promise<void>((resolve) => {
            this.childrenSettled = resolve;
          });
          this.childrenSettled = undefined;
        }
        if (this.closed || this.failure) return;
        const stopReason = this.cancelling ? "cancelled" : result.stopReason;
        if (stopReason === "cancelled")
          this.push({ type: "system_status", data: "ACP turn stopped." });
        else if (stopReason === "max_tokens")
          this.push({
            type: "system_status",
            data: "The response stopped at the model's output limit.",
          });
        else if (stopReason === "max_turn_requests")
          this.push({
            type: "system_status",
            data: "The response stopped at the agent's turn request limit.",
          });
        else if (stopReason === "refusal")
          this.push({
            type: "system_status",
            data: "The model refused to continue this request.",
          });
        else if (stopReason !== "end_turn")
          this.push({ type: "error", data: `ACP turn ended: ${stopReason}` });
        const pendingRetry = retryStatus(result._meta?.["opencode/retry"]);
        if (pendingRetry) {
          const detail = retryDetail(pendingRetry);
          this.push({
            type: "system_status",
            data: `A retry was still pending (attempt ${pendingRetry.attempt})${detail ? `: ${detail}` : ""}.`,
          });
        }
        const graceful =
          stopReason === "end_turn" ||
          stopReason === "max_tokens" ||
          stopReason === "max_turn_requests" ||
          stopReason === "refusal";
        // Close any child block whose task call never reported completion.
        for (const state of this.children.values())
          if (state.status === "running") {
            state.status = graceful
              ? "completed"
              : stopReason === "cancelled"
                ? "stopped"
                : "failed";
            this.pushChild(state);
          }
        for (const task of this.tasks.values())
          if (
            task.status === "running" &&
            ![...this.children.values()].some((child) => child.nodeId === task.id)
          )
            this.taskUpdate({
              sessionUpdate: "tool_call_update",
              toolCallId: task.id,
              status: graceful ? "completed" : stopReason === "cancelled" ? "cancelled" : "failed",
            });
        this.push({
          type: "result",
          data: {
            runtimeSessionId: this.runtimeId,
            usage: result.usage,
            ...(stopReason === "cancelled"
              ? { outcome: this.cancelling ? "stopped" : "interrupted" }
              : {}),
            ...(this.contextWindow ? { contextWindow: this.contextWindow } : {}),
            ...(this.movedFrom ? { cwd: this.effectiveCwd } : {}),
            ...(this.turnCompacted ? { compacted: true } : {}),
          },
        });
        this.done = true;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error && error.message ? error.message : String(error);
        if (message === "ACP connection closed")
          this.fail("ACP connection closed. Resume this conversation after checking the agent.");
        else if (error instanceof RequestError)
          this.fail(message.replace(/^Internal error: /, ""), false);
        else this.fail(message);
      })
      .finally(() => {
        this.done = true;
        this.busy = false;
        this.clearQuestionSurfaceTimers();
        this.cancelPending();
        this.wake?.();
      });
  }

  /**
   * OpenCode 2.x runs one prompt at a time and rejects a second `session/prompt`;
   * when it advertises the steering extension, steer through `_session/steering`
   * and let the owning prompt stay pending until the steered output finishes.
   * Older OpenCode (verified against 1.19.5) treats a second `session/prompt`
   * during a running turn as steering: the text joins the active turn and that
   * request resolves when the turn ends. Agents without the declared capability
   * keep steering=false and never reach this method.
   */
  async steer(prompt: string): Promise<void> {
    if (this.closed || this.failure || !this.connection || !this.runtimeId)
      throw new Error("ACP connection is unavailable.");
    if (this.capabilities.steering !== true)
      throw new Error("This ACP agent does not accept steering.");
    if (!this.busy || this.done || this.cancelling)
      throw new Error("ACP has no active turn to steer.");
    if (this.steeringExtension) {
      const started = Date.now();
      let result: SteeringResponse;
      try {
        result = await this.connection.agent.request<SteeringResponse>("_session/steering", {
          sessionId: this.runtimeId,
          prompt: [{ type: "text", text: prompt }],
          // Ask the agent to refuse rather than start a turn of its own when idle;
          // a refusal means the text was not consumed and can be queued safely.
          _meta: { steering: { idleBehavior: "promptRequired" } },
        });
      } catch (error) {
        if (Date.now() - started <= 2000 && !this.closed && !this.failure && !this.cancelling) {
          this.capabilities = { ...this.capabilities, steering: false };
          this.push({ type: "capabilities", data: this.capabilities });
          this.push({
            type: "system_status",
            data: "This agent rejected steering; the running turn continues. Queue the message instead.",
          });
        }
        throw error;
      }
      if (result?.outcome === "injected" || result?.outcome === "startedNewTurn") return;
      if (result?.outcome === "promptRequired") throw new SteerNotConsumedError();
      throw new Error("The agent did not confirm steering delivery.");
    }
    const started = Date.now();
    // OpenCode answers an accepted steer only when the turn ends, so do not wait
    // for it. A refusal is immediate; a later failure belongs to the turn itself
    // and must not relabel this session's steering support.
    void this.connection.agent
      .request<PromptResponse, PromptRequest>("session/prompt", {
        sessionId: this.runtimeId,
        prompt: [{ type: "text", text: prompt }],
      })
      .catch(() => {
        if (Date.now() - started > 2000) return;
        // A dead, closed or cancelling turn is not a steering refusal; its own
        // failure path already reports what happened.
        if (this.closed || this.failure || this.cancelling) return;
        this.capabilities = { ...this.capabilities, steering: false };
        // Tell the client now so its send control stops offering steering for
        // this turn instead of failing on the next attempt.
        this.push({ type: "capabilities", data: this.capabilities });
        this.push({
          type: "system_status",
          data: "This agent rejected steering; the running turn continues. Queue the message instead.",
        });
      });
  }

  respondQuestion(id: string, answers: Record<string, string[]>): void {
    const pending = this.questions.get(id);
    if (!pending) throw new Error("This question is no longer pending.");
    pending.answer(answers);
  }

  respondPermission(id: string, result: PermissionResult, feedback?: string): void {
    const pending = this.pending.get(id);
    if (!pending) throw new Error("This approval is no longer pending.");
    const kind =
      result === "denied" ? "reject_once" : result === "session" ? "allow_always" : "allow_once";
    const option =
      pending.params.options.find((entry) => entry.kind === kind) ??
      // Older or narrower agents may offer only the one-shot grant.
      (result === "session"
        ? pending.params.options.find((entry) => entry.kind === "allow_once")
        : undefined);
    pending.resolve({
      outcome: option
        ? { outcome: "selected", optionId: option.optionId }
        : { outcome: "cancelled" },
    });
    if (result === "denied" && feedback?.trim()) {
      this.reasons.push(feedback.trim());
      this.rejected.add(pending.params.toolCall.toolCallId);
    }
  }
  waitingForHuman(): boolean {
    return this.pending.size > 0 || this.questions.size > 0;
  }
  getRuntimeSessionId(): string | undefined {
    return this.runtimeId;
  }
  alive(): boolean {
    return !this.closed && !this.failure && this.child?.proc.exitCode === null;
  }
  async interrupt(): Promise<void> {
    if (!this.busy || !this.connection || !this.runtimeId) return;
    this.cancelling = true;
    this.childrenSettled?.();
    this.reasons.length = 0;
    this.cancelPending();
    await this.connection.agent.notify("session/cancel", { sessionId: this.runtimeId });
  }
  async *events(): AsyncIterable<AgentEvent> {
    while (!this.done || this.queue.length) {
      const event = this.queue.shift();
      if (event) yield event;
      else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
  }
  /** Release a capable agent's attached session so it can cancel and clean up before exit. */
  private async closeNativeSession(): Promise<void> {
    if (
      !this.canCloseSession ||
      !this.sessionAttached ||
      this.failure ||
      !this.connection ||
      !this.runtimeId
    )
      return;
    const connection = this.connection;
    const sessionId = this.runtimeId;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 6000);
      timer.unref();
      connection.agent
        .request<CloseSessionResponse, CloseSessionRequest>("session/close", { sessionId })
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          resolve();
        });
    });
  }
  async close(): Promise<void> {
    if (this.closed) return;
    // An explicit Stop already cancelled the turn; do not cancel a second time.
    if (!this.cancelling) await this.interrupt().catch(() => {});
    await this.closeNativeSession();
    this.closed = true;
    this.clearQuestionSurfaceTimers();
    this.cancelPending();
    this.connection?.close();
    if (this.child) {
      const child = this.child;
      endStdin(child.proc.stdin);
      const timer = setTimeout(() => child.kill(), 1000);
      try {
        await child.proc.exited;
      } finally {
        clearTimeout(timer);
      }
    }
    this.done = true;
    this.wake?.();
  }
}

/** An ACP agent ORC ships a launch command for; config can still override the command. */
type BuiltinAcpAgent = {
  name: string;
  command: readonly [string, ...string[]];
  capabilities: AgentCapabilities;
  requires: string;
  missing: string;
};

export const OPENCODE_BUILTIN: BuiltinAcpAgent = {
  name: "opencode",
  command: ["opencode", "acp"],
  capabilities: OPENCODE_CAPABILITIES,
  requires:
    "OpenCode with ACP support on the execution host, or an agent_loop.acp_commands.opencode override",
  missing:
    "OpenCode is not installed on the selected execution host. Install it (npm install -g opencode-ai, see https://opencode.ai) or point agent_loop.acp_commands.opencode at an installed ACP command.",
};

export const CURSOR_BUILTIN: BuiltinAcpAgent = {
  name: "cursor",
  command: ["cursor-agent", "acp"],
  capabilities: CURSOR_CAPABILITIES,
  requires:
    "Cursor Agent CLI with ACP support on the execution host, or an agent_loop.acp_commands.cursor override",
  missing:
    "Cursor Agent CLI is not installed on the selected execution host. Install it (curl https://cursor.com/install -fsS | bash, then cursor-agent login) or point agent_loop.acp_commands.cursor at an installed ACP command.",
};

function acpCommand(opts: SessionOpts, builtin?: BuiltinAcpAgent): string[] {
  const id = opts.acpAgent ?? opts.acpxAgent ?? builtin?.name;
  const configured = id ? loadConfig().agent_loop.acp_commands?.[id] : undefined;
  if (configured) return [configured.command, ...configured.args];
  if (builtin && id === builtin.name)
    return [opts.providerExecutable ?? builtin.command[0], ...builtin.command.slice(1)];
  throw new Error(
    "Configure agent_loop.acp_commands.<agent> with an ACP command and select that agent.",
  );
}

type AcpProbeOptions = {
  cwd: string;
  executionHost?: string | null | undefined;
  providerExecutable?: string | undefined;
  env?: Record<string, string> | undefined;
};

async function spawnAcp(
  opts: AcpProbeOptions,
  command: readonly string[],
  stderr: "pipe" | "ignore",
): Promise<HostProcess> {
  const host = sessionExecHost(opts);
  const child = await hostSpawn(host, command, {
    cwd: opts.cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr,
    env: { ...process.env, ...opts.env },
    passEnv: Object.keys(opts.env ?? {}),
  });
  // Cursor's Windows launcher starts PowerShell and Node. Killing the wrapper alone
  // leaves the server holding the probe directory and its protocol pipes open.
  if (
    process.platform !== "win32" ||
    host.kind !== "local" ||
    !/(?:^|[\\/])cursor-agent(?:\.cmd|\.bat)?$/i.test(command[0] ?? "")
  )
    return child;
  const { proc } = child;
  return {
    proc,
    kill: () => {
      if (proc.exitCode === null && proc.signalCode === null)
        signalProcessGroup(proc.pid, "SIGKILL");
    },
  };
}

async function withAcpProbe<T>(
  opts: AcpProbeOptions,
  command: readonly string[],
  read: (agent: ClientConnection["agent"], initialized: InitializeResponse) => Promise<T>,
): Promise<T> {
  let child: HostProcess | undefined;
  let connection: ClientConnection | undefined;
  const deadline = setTimeout(() => child?.kill(), 15_000);
  try {
    child = await spawnAcp(opts, command, "ignore");
    if (!child.proc.stdout || typeof child.proc.stdout === "number")
      throw new Error("ACP agent has no protocol output.");
    const proc = child;
    const output = new WritableStream<Uint8Array>({
      write: (data) => writeToStdin(proc.proc.stdin, data),
      close: () => endStdin(proc.proc.stdin),
    });
    connection = client({ name: "orc-probe" }).connect(
      ndJsonStream(output, child.proc.stdout, {
        maxMessageBytes: loadConfig().agent_output.max_message_bytes,
      }),
    );
    const initialized = await connection.agent.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "orc", version: "1" },
      clientCapabilities: { elicitation: { form: {} } },
    });
    return await read(connection.agent, initialized);
  } finally {
    clearTimeout(deadline);
    connection?.close();
    if (child) {
      const proc = child;
      endStdin(proc.proc.stdin);
      const kill = setTimeout(() => proc.kill(), 1000);
      await proc.proc.exited.catch(() => {});
      clearTimeout(kill);
    }
  }
}

/**
 * Effort levels for a chat that has not started: a metadata-only ACP handshake
 * (initialize + session/new), deleting the probe session afterwards so it never
 * reaches the session list. Null when the agent cannot clean up after itself,
 * exposes no effort option, or does not answer in time.
 */
export async function probeOpenCodeEffortChoices(
  opts: AcpProbeOptions,
): Promise<AcpEffortChoice[] | null> {
  try {
    return await withAcpProbe(
      opts,
      acpCommand({ ...opts, acpAgent: "opencode" }, OPENCODE_BUILTIN),
      async (agent, initialized) => {
        // Without session/delete the probe would leave a junk session behind.
        if (initialized.agentCapabilities?.sessionCapabilities?.delete == null) return null;
        const created = await agent.request<NewSessionResponse, NewSessionRequest>("session/new", {
          cwd: opts.cwd,
          mcpServers: [],
        });
        const choices = effortChoicesOf(thoughtLevelOption(created.configOptions ?? [])) ?? null;
        await agent.request("session/delete", { sessionId: created.sessionId }).catch(() => {});
        return choices;
      },
    );
  } catch {
    return null;
  }
}

export type AcpModelChoice = { id: string; name: string };

type CursorSessionModels = {
  models?: { availableModels?: { modelId?: unknown; name?: unknown }[] | null } | null;
};

export function probeCursorModels(
  opts: AcpProbeOptions,
): Promise<{ sessionId: string; models: AcpModelChoice[] }> {
  return withAcpProbe(
    opts,
    acpCommand({ ...opts, acpAgent: "cursor" }, CURSOR_BUILTIN),
    async (agent) => {
      const created = await agent.request<NewSessionResponse, NewSessionRequest>("session/new", {
        cwd: opts.cwd,
        mcpServers: [],
      });
      const advertised = (created as CursorSessionModels).models?.availableModels;
      const select = (created.configOptions ?? []).find(
        (option) => option.category === "model" && option.type === "select",
      );
      const models = Array.isArray(advertised)
        ? advertised.flatMap((entry) =>
            typeof entry?.modelId === "string" && entry.modelId
              ? [
                  {
                    id: entry.modelId,
                    name: typeof entry.name === "string" ? entry.name : entry.modelId,
                  },
                ]
              : [],
          )
        : select?.type === "select"
          ? select.options
              .flatMap((entry) => ("group" in entry ? entry.options : [entry]))
              .map((entry) => ({ id: entry.value, name: entry.name || entry.value }))
          : [];
      return { sessionId: created.sessionId, models };
    },
  );
}

function createAcpBackend(builtin?: BuiltinAcpAgent): AgentBackend {
  const open = async (opts: SessionOpts) => {
    if (opts.toolAllowlist !== undefined || opts.ruleGuard)
      throw new Error("Direct ACP cannot enforce a tool whitelist or native ORC hooks.");
    if (opts.chatAgentOptions?.runtime === "acpx" && opts.chatAgentOptions.args.length)
      throw new Error(
        "ACPX launch flags do not apply to direct ACP. Configure the ACP command in ORC config.",
      );
    const isOpenCode = builtin?.name === "opencode" || opts.acpAgent === "opencode";
    const session = new AcpSession(
      opts,
      acpCommand(opts, builtin),
      builtin?.capabilities,
      isOpenCode,
      isOpenCode,
      isOpenCode,
    );
    await session.initialize();
    return session;
  };
  return {
    name: builtin?.name ?? "acp",
    capabilities: builtin?.capabilities ?? ACP_CAPABILITIES,
    profileCapabilities: { model: true, toolAllowlist: false },
    preflight: async (opts = {}) => {
      const commands = loadConfig().agent_loop.acp_commands ?? {};
      const selected = opts.acpAgent ?? opts.acpxAgent ?? builtin?.name;
      const configured = selected ? commands[selected] : undefined;
      if (configured) {
        if (await hostBinary(sessionExecHost(opts), configured.command)) return { ok: true };
      } else if (builtin && selected === builtin.name) {
        const binary = opts.providerExecutable ?? builtin.command[0];
        if (await hostBinary(sessionExecHost(opts), binary)) return { ok: true };
        return { ok: false, error: builtin.missing };
      } else if (!selected) {
        for (const entry of Object.values(commands))
          if (await hostBinary(sessionExecHost(opts), entry.command)) return { ok: true };
      }
      return {
        ok: false,
        error:
          "Configure an installed ACP executable in agent_loop.acp_commands on the selected execution host.",
      };
    },
    describe: () =>
      builtin
        ? { kind: "cli", requires: builtin.requires, source: "builtin" }
        : {
            kind: "cli",
            requires: "an installed, authenticated ACP command in agent_loop.acp_commands",
            source: "config",
          },
    startSession: open,
    resumeSession: (id, opts) => open({ ...opts, runtimeSessionId: id }),
    forkSession: (id, opts) => open({ ...opts, forkSourceRuntimeId: id }),
    stop: async () => {},
  };
}
registerBackend("acp", createAcpBackend);
registerBackend("opencode", () => createAcpBackend(OPENCODE_BUILTIN));
registerBackend("cursor", () => createAcpBackend(CURSOR_BUILTIN));
