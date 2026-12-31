import {
  ChatAnswersSchema,
  ChatModelSchema,
  type ChatQuestion,
  ChatQuestionSchema,
  type ChatSubagentPayload,
  codexExploration,
  codexToolFailed,
} from "@orcai/core/chat";
import { ChatAgentOptionsSchema, CODEX_PERMISSION_PRESETS } from "@orcai/core/chat-options";
import { loadConfig } from "@orcai/core/config";
import { type ExecHost, ensureSshMaster, hostSpawn } from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { CODEX_CAPABILITIES } from "./capabilities.js";
import { buildCodexEnv, codexCommand, hasConfiguredOrcMcp } from "./codex.js";
import { elicitationForm } from "./elicitation.js";
import {
  agentEventSize,
  boundAgentEvent,
  endStdin,
  readLines,
  stderrTail,
  writeToStdin,
} from "./io.js";
import { buildOrcMcpServer } from "./orc-mcp.js";
import { planEvent } from "./plan.js";
import { codexLimitEvent } from "./provider-limits.js";
import {
  type AgentEvent,
  type AgentGoalUpdate,
  type AgentSession,
  type ImageAttachment,
  type LivePermissionMode,
  NativeSessionUnavailableError,
  type PermissionResult,
  permissionModeAllows,
  type SessionOpts,
  SteerNotConsumedError,
} from "./types.js";

type Pending = {
  wireId: string | number;
  kind: "permission" | "question";
  question?: ChatQuestion;
  asyncTurnId?: string;
  permissions?: Record<string, unknown>;
  tool?: string;
  form?: ReturnType<typeof elicitationForm>;
  /** An MCP tool approval, answered as an elicitation; set when Codex can remember a session grant. */
  mcpApproval?: { sessionPersist: boolean };
};
function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const GOAL_TURN_GAP_MS = 10_000;
const GOAL_STATUS: Record<string, AgentGoalUpdate["status"]> = {
  active: "active",
  complete: "complete",
  blocked: "blocked",
  usageLimited: "limited",
  budgetLimited: "limited",
};

function missingThread(error: unknown): NativeSessionUnavailableError | undefined {
  return error instanceof Error &&
    /^(?:no rollout found for thread id\b|thread (?:[^ ]+ )?not found\b)/i.test(error.message)
    ? new NativeSessionUnavailableError("Codex could not find the saved thread.", { cause: error })
    : undefined;
}

function codexErrorText(message: unknown): string {
  const text = String(message ?? "Codex turn failed.");
  try {
    const body = object(JSON.parse(text));
    const inner = object(body.error).message ?? body.message;
    if (typeof inner === "string" && inner.trim()) return inner;
  } catch {}
  return text;
}

/** Interactive chat uses JSON-RPC; exec remains available for unattended callers. */
export class CodexAppSession implements AgentSession {
  readonly id = ulid();
  readonly systemPromptSlot = true;
  get capabilities() {
    return this.activeTurnId &&
      !this.turnQueued &&
      !this.completedTurn &&
      !this.done &&
      !this.closing &&
      !this.interrupting
      ? CODEX_CAPABILITIES
      : { ...CODEX_CAPABILITIES, steering: false };
  }

  private setNativeTurn(id: string, queued: boolean) {
    const ready = this.capabilities.steering;
    this.activeTurnId = id;
    this.turnQueued = queued;
    if (!ready && this.capabilities.steering)
      this.push({ type: "capabilities", data: this.capabilities });
  }
  private sending = false;
  private bufferedBytes = 0;
  private usage: unknown;
  private activeTurnId: string | undefined;
  private turnQueued = false;
  private readonly startedTurns = new Set<string>();
  private readonly readyWaiters = new Set<() => void>();
  private transportFailed = false;
  private readonly readerAbort = new AbortController();
  private child: Awaited<ReturnType<typeof hostSpawn>> | null = null;
  private readonly queue: AgentEvent[] = [];
  private wake: (() => void) | undefined;
  private done = false;
  private closed = false;
  private closing = false;
  private interrupting = false;
  private shutdown: Promise<void> | undefined;
  private runtimeId: string | undefined;
  /** Consumed by the first thread creation: `thread/fork` instead of start/resume. */
  private forkSourceRuntimeId: string | undefined;
  private sequence = 0;
  private completedTurn = false;
  /** Applied by the next `send`; `null` clears whatever goal the native thread holds. */
  private nextGoal: string | null | undefined;
  private goal: AgentGoalUpdate["status"] | undefined;
  private goalArmed = false;
  /** ORC paused this goal, so an "active" update still in transit is stale. */
  private goalHeld = false;
  private goalGap: ReturnType<typeof setTimeout> | undefined;
  private compacting = false;
  private readonly streamedItems = new Map<string, string>();
  /** The message whose text was streamed last; a new message starts a new paragraph. */
  private textItem: string | undefined;
  private readonly actionItems = new Map<string, Record<string, unknown>>();
  private readonly calls = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  private readonly pending = new Map<string, Pending>();
  private readonly subagents = new Map<string, ChatSubagentPayload>();
  private liveMode: LivePermissionMode | undefined;
  private nativeMode: string | undefined;
  private threadMode: LivePermissionMode | undefined;
  private nativeModel: string | undefined;
  private nativeReasoningEffort: string | null = null;
  private recoveredModel: string | undefined;

  constructor(
    private readonly opts: SessionOpts,
    private readonly host: ExecHost,
    private readonly launcher: (host: ExecHost) => Promise<string[]> = (host) =>
      codexCommand(host, opts.providerExecutable),
    private readonly spawnProcess: typeof hostSpawn = hostSpawn,
  ) {
    this.runtimeId = opts.runtimeSessionId;
    this.forkSourceRuntimeId = opts.forkSourceRuntimeId;
  }

  private write(message: unknown): void {
    if (!this.child || this.closed) throw new Error("Codex connection is closed.");
    writeToStdin(this.child.proc.stdin, new TextEncoder().encode(`${JSON.stringify(message)}\n`));
  }

  private async call(
    method: string,
    params: unknown,
    timeoutMs = 60_000,
  ): Promise<Record<string, unknown>> {
    const id = ++this.sequence;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Codex ${method} timed out.`)), timeoutMs);
        this.calls.set(id, { resolve, reject });
        this.write({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      this.calls.delete(id);
    }
  }

  private push(raw: AgentEvent): void {
    if (this.closed || (this.transportFailed && raw.type !== "error")) return;
    const event = boundAgentEvent(
      raw,
      this.bufferedBytes,
      loadConfig().agent_output.max_turn_bytes,
    );
    this.bufferedBytes += agentEventSize(event);
    this.queue.push(event);
    this.wake?.();
    this.wake = undefined;
  }

  private resolved(id: string): void {
    if (!this.pending.delete(id)) return;
    this.push({ type: "request_resolved", data: { requestId: id } });
  }

  private handle(message: Record<string, unknown>): void {
    if (!message.method && typeof message.id === "number") {
      const call = this.calls.get(message.id);
      if (!call) return;
      if (message.error)
        call.reject(new Error(String(object(message.error).message ?? "Codex request failed.")));
      else {
        const result = object(message.result);
        this.adoptStartedTurn(result);
        call.resolve(result);
      }
      return;
    }
    const method = String(message.method ?? "");
    const params = object(message.params);
    if (method === "account/rateLimits/updated") {
      const event = codexLimitEvent(params.rateLimits);
      if (event) this.push(event);
      return;
    }
    if (typeof message.id === "number" || typeof message.id === "string") {
      if (this.closing || this.interrupting || this.done || this.completedTurn) {
        this.write({
          id: message.id,
          error: {
            code: -32000,
            message: "This turn is no longer accepting interactive requests.",
          },
        });
        return;
      }
      if (params.threadId !== this.runtimeId) {
        this.write({
          id: message.id,
          error: { code: -32602, message: "Request does not belong to this conversation." },
        });
        return;
      }
      if (
        this.activeTurnId &&
        typeof params.turnId === "string" &&
        params.turnId !== this.activeTurnId
      ) {
        this.write({
          id: message.id,
          error: { code: -32602, message: "Request does not belong to the active turn." },
        });
        return;
      }
      const requestId = crypto.randomUUID();
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval" ||
        method === "item/permissions/requestApproval"
      ) {
        const permissions =
          method === "item/permissions/requestApproval" ? object(params.permissions) : undefined;
        const tool = permissions
          ? "additional permissions"
          : method.includes("commandExecution")
            ? "command"
            : "file changes";
        this.pending.set(requestId, {
          wireId: message.id,
          kind: "permission",
          tool,
          ...(permissions ? { permissions } : {}),
        });
        if (permissionModeAllows(this.liveMode, tool)) {
          this.respondPermission(requestId, "approved");
          return;
        }
        this.push({
          type: "permission_request",
          data: {
            requestId,
            input: {
              ...params,
              ...(typeof params.itemId === "string" && this.actionItems.has(params.itemId)
                ? { item: this.actionItems.get(params.itemId) }
                : {}),
            },
            ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
            ...(typeof params.command === "string"
              ? {
                  grant: JSON.stringify([
                    params.kind ?? "command",
                    params.command,
                    params.cwd ?? "",
                    params.networkApprovalContext ?? null,
                  ]),
                }
              : {}),
            tool,
            command: [
              params.command,
              params.cwd ? `Folder: ${params.cwd}` : undefined,
              params.reason,
              params.grantRoot ? `Write access: ${params.grantRoot}` : undefined,
              permissions ? JSON.stringify(permissions, null, 2) : undefined,
            ]
              .filter((value) => typeof value === "string")
              .join("\n"),
          },
        });
      } else if (
        method === "mcpServer/elicitation/request" &&
        object(params._meta).codex_approval_kind === "mcp_tool_call"
      ) {
        // Codex asks to approve MCP tool calls as an empty form. Answering it as a form
        // cancels the call, so it is an approval like any other.
        const meta = object(params._meta);
        const server = String(params.serverName ?? "");
        const call = [...this.actionItems.values()]
          .reverse()
          .find(
            (item) =>
              item.type === "mcpToolCall" && item.server === server && item.status === "inProgress",
          );
        const tool = call?.tool ? `mcp__${server}__${String(call.tool)}` : `mcp__${server}`;
        this.pending.set(requestId, {
          wireId: message.id,
          kind: "permission",
          tool,
          mcpApproval: {
            sessionPersist: Array.isArray(meta.persist) && meta.persist.includes("session"),
          },
        });
        if (permissionModeAllows(this.liveMode, tool)) {
          this.respondPermission(requestId, "approved");
          return;
        }
        const args = meta.tool_params ?? call?.arguments;
        this.push({
          type: "permission_request",
          data: {
            requestId,
            input: { ...params, ...(call ? { item: call } : {}) },
            tool,
            command: [
              params.message,
              args && Object.keys(object(args)).length ? JSON.stringify(args, null, 2) : undefined,
            ]
              .filter((value) => typeof value === "string")
              .join("\n"),
          },
        });
      } else if (method === "mcpServer/elicitation/request") {
        try {
          const form = elicitationForm(requestId, params);
          this.pending.set(requestId, {
            wireId: message.id,
            kind: "question",
            question: form.question,
            form,
          });
          this.push({ type: "question_request", data: form.question });
        } catch {
          this.write({ id: message.id, result: { action: "cancel", content: null } });
          this.push({
            type: "system_status",
            data: "MCP form declined: secret, URL authentication, or unsupported input requires the native client",
          });
        }
      } else if (method === "item/tool/requestUserInput") {
        const parsed = ChatQuestionSchema.safeParse({ requestId, questions: params.questions });
        if (
          !parsed.success ||
          new Set(parsed.data.questions.map((q) => q.id)).size !== parsed.data.questions.length
        ) {
          this.write({
            id: message.id,
            error: { code: -32602, message: "Unsupported question format." },
          });
          return;
        }
        this.pending.set(requestId, {
          wireId: message.id,
          kind: "question",
          question: parsed.data,
        });
        this.push({ type: "question_request", data: parsed.data });
      } else {
        // Unsupported requests fail explicitly instead of hanging or granting access.
        this.write({
          id: message.id,
          error: {
            code: -32601,
            message: "This interactive request is not supported by ORC chat.",
          },
        });
        this.push({
          type: "system_status",
          data: `Codex requested an unsupported interaction: ${method}`,
        });
      }
      return;
    }
    const child = typeof params.threadId === "string" ? this.subagents.get(params.threadId) : null;
    const activity = object(params.item);
    if (
      activity.type === "subAgentActivity" &&
      typeof activity.agentThreadId === "string" &&
      (params.threadId === this.runtimeId || child)
    ) {
      const id = activity.agentThreadId.slice(0, 200);
      const known = this.subagents.get(id);
      if (activity.kind === "started" && !known)
        this.pushSubagent({
          id,
          ...(child ? { parentId: child.id } : {}),
          title:
            String(activity.agentPath ?? "")
              .split("/")
              .pop()
              ?.slice(0, 200) || "Subagent",
          status: "running",
          startedAt: typeof activity.startedAtMs === "number" ? activity.startedAtMs : Date.now(),
          activity: [],
        });
      else if (
        known?.status === "running" &&
        (activity.kind === "completed" || activity.kind === "interrupted")
      )
        this.pushSubagent({
          ...known,
          status: activity.kind === "completed" ? "completed" : "stopped",
          durationMs: Math.max(0, Date.now() - (known.startedAt ?? Date.now())),
        });
      return;
    }
    if (child) {
      if (method === "thread/tokenUsage/updated") {
        const tokens = object(object(params.tokenUsage).total).totalTokens;
        if (typeof tokens === "number" && tokens !== child.tokens)
          this.pushSubagent({ ...child, tokens });
      } else if (method === "turn/completed" && object(params.turn).status === "failed")
        this.pushSubagent({
          ...child,
          status: "failed",
          durationMs: Math.max(0, Date.now() - (child.startedAt ?? Date.now())),
        });
      return;
    }
    if (params.threadId && params.threadId !== this.runtimeId) return;
    if (method === "thread/goal/updated" || method === "thread/goal/cleared") {
      this.updateGoal(GOAL_STATUS[String(object(params.goal).status)] ?? "paused");
      return;
    }
    const nativeTurnId = typeof params.turnId === "string" ? params.turnId : object(params.turn).id;
    if (
      method === "turn/started" &&
      this.done &&
      this.goal &&
      (this.interrupting || this.goal === "paused")
    ) {
      void this.call("turn/interrupt", { threadId: this.runtimeId, turnId: nativeTurnId }).catch(
        () => {},
      );
      return;
    }
    if (this.activeTurnId && nativeTurnId && nativeTurnId !== this.activeTurnId) return;
    if (method === "turn/started" && typeof nativeTurnId === "string") {
      this.startedTurns.add(nativeTurnId);
      this.setNativeTurn(nativeTurnId, false);
      if (this.goalGap) this.continueGoal(nativeTurnId);
      for (const ready of this.readyWaiters) ready();
    }
    if (method === "model/rerouted") {
      const model = ChatModelSchema.safeParse(params.toModel);
      if (model.success && model.data) {
        this.nativeModel = model.data;
        this.push({ type: "model", data: model.data });
      }
    } else if (method === "thread/tokenUsage/updated") {
      this.usage = params.tokenUsage;
    } else if (method === "turn/plan/updated") {
      const plan = Array.isArray(params.plan) ? params.plan : [];
      const event = planEvent(
        "plan",
        plan.map((entry) => {
          const step = object(entry);
          return { status: step.status, content: step.step };
        }),
      );
      if (event) this.push(event);
    } else if (method === "serverRequest/resolved") {
      for (const [id, request] of this.pending)
        if (request.wireId === params.requestId) this.resolved(id);
    } else if (method === "item/agentMessage/delta" || method === "item/plan/delta") {
      const itemId = String(params.itemId ?? "");
      if (typeof params.delta === "string" && params.delta) this.pushText(itemId, params.delta);
    } else if (method === "item/reasoning/summaryTextDelta") {
      this.push({ type: "thinking", data: String(params.delta ?? "") });
    } else if (method === "item/started" || method === "item/completed") {
      const item = object(params.item);
      if (item.type === "contextCompaction" && method === "item/started" && !this.compacting)
        this.push({
          type: "system_status",
          data: "Compacting context…",
        });
      if (method === "item/started" && typeof item.id === "string")
        this.actionItems.set(item.id, item);
      else if (method === "item/completed" && typeof item.id === "string")
        this.actionItems.delete(item.id);
      if (item.type === "plan" && method === "item/completed") {
        this.finishText(item);
        return;
      }
      if (item.type === "agentMessage" && method === "item/completed") {
        this.finishText(item);
        if (Array.isArray(item.questions) && item.questions.length) {
          const requestId = crypto.randomUUID();
          const parsed = ChatQuestionSchema.safeParse({
            requestId,
            questions: item.questions.map((value, index) => {
              const question = object(value);
              return {
                id: `q-${index}`,
                header: "Your answer",
                question: question.title,
                options: Array.isArray(question.options)
                  ? question.options.map((label) => ({ label, description: "" }))
                  : null,
              };
            }),
          });
          if (!parsed.success || typeof params.turnId !== "string") {
            this.push({ type: "error", data: "Codex returned an unsupported question format." });
            return;
          }
          this.pending.set(requestId, {
            wireId: String(item.id),
            kind: "question",
            question: parsed.data,
            asyncTurnId: params.turnId,
          });
          this.push({ type: "question_request", data: parsed.data });
        }
        return;
      }
      if (
        !["commandExecution", "fileChange", "mcpToolCall", "webSearch", "imageGeneration"].includes(
          String(item.type),
        )
      )
        return;
      const id = String(item.id ?? "");
      if (method === "item/started")
        this.push({
          type: "tool_use",
          data: {
            id,
            name: String(item.tool ?? item.type),
            input: JSON.stringify(
              item.arguments ?? item.command ?? item.changes ?? item.revisedPrompt ?? "",
            ),
            ...(item.type === "commandExecution"
              ? codexExploration(item.commandActions, item.command)
              : undefined),
          },
        });
      else
        this.push({
          type: "tool_result",
          data: {
            toolUseId: id,
            content: JSON.stringify(
              item.type === "imageGeneration"
                ? (item.savedPath ?? item.failure ?? "")
                : (item.result ?? item.aggregatedOutput ?? item.changes ?? item.error ?? ""),
            ),
            isError: codexToolFailed(item.status, item.exitCode),
          },
        });
    } else if (method === "turn/completed") {
      const turn = object(params.turn);
      if (Array.isArray(turn.items)) {
        for (const value of turn.items) {
          const item = object(value);
          if (item.type === "agentMessage" || item.type === "plan") this.finishText(item);
        }
      }
      if (this.compacting && turn.status === "completed")
        this.push({ type: "system_status", data: "Context compacted." });
      this.compacting = false;
      for (const [id, request] of this.pending)
        if (!request.asyncTurnId || turn.status !== "completed") this.resolved(id);
      if (turn.status === "failed")
        this.push({
          type: "error",
          data: codexErrorText(object(turn.error).message),
        });
      else if (turn.status === "interrupted")
        this.push({ type: "system_status", data: "Codex turn stopped." });
      for (const subagent of this.subagents.values())
        if (subagent.status === "running") this.pushSubagent({ ...subagent, status: "stopped" });
      this.completedTurn = true;
      for (const ready of this.readyWaiters) ready();
      if (this.goal === "active" && turn.status === "completed" && !this.interrupting) {
        this.awaitGoalTurn();
        return;
      }
      void this.pauseGoal();
      if (!this.pending.size)
        this.finishTurn(
          turn.status === "interrupted"
            ? "stopped"
            : turn.status === "failed"
              ? "failed"
              : "completed",
        );
    } else if (method === "error" && params.willRetry !== true) {
      this.push({
        type: "error",
        data: codexErrorText(object(params.error).message),
      });
      this.completedTurn = true;
      void this.pauseGoal();
      for (const id of this.pending.keys()) this.resolved(id);
      this.done = true;
      for (const ready of this.readyWaiters) ready();
      this.wake?.();
    }
  }

  setGoal(objective: string | null): void {
    this.nextGoal = objective;
  }

  private finishTurn(outcome: "completed" | "stopped" | "failed"): void {
    this.push({
      type: "result",
      data: {
        runtimeSessionId: this.runtimeId,
        ...(this.nativeModel ? { model: this.nativeModel } : {}),
        usage: this.usage,
        outcome,
      },
    });
    this.done = true;
  }

  private updateGoal(status: AgentGoalUpdate["status"]): void {
    if (!this.goal || this.goal === status || (!this.goalArmed && status === "paused")) return;
    if ((this.interrupting || this.goalHeld) && status === "active") return;
    this.goal = status;
    this.push({ type: "goal", data: { status } });
    if (status !== "active" && this.goalGap) {
      this.endGoalGap();
      if (!this.pending.size) this.finishTurn("completed");
    }
  }

  /** Codex starts the next turn of an active goal itself, so the reply stays open until it does. */
  private awaitGoalTurn(): void {
    this.activeTurnId = undefined;
    this.startedTurns.clear();
    this.turnQueued = false;
    this.goalGap = setTimeout(() => {
      this.endGoalGap();
      void this.pauseGoal();
      if (!this.pending.size) this.finishTurn("completed");
    }, GOAL_TURN_GAP_MS);
  }

  private continueGoal(turnId: string): void {
    this.endGoalGap();
    this.completedTurn = false;
    for (const request of this.pending.values())
      if (request.asyncTurnId) request.asyncTurnId = turnId;
  }

  private endGoalGap(): void {
    clearTimeout(this.goalGap);
    this.goalGap = undefined;
  }

  private async pauseGoal(): Promise<void> {
    if (this.goal !== "active") return;
    this.goal = "paused";
    this.goalHeld = true;
    this.push({ type: "goal", data: { status: "paused" } });
    if (!this.closed && !this.transportFailed)
      await this.call(
        "thread/goal/set",
        { threadId: this.runtimeId, status: "paused" },
        1000,
      ).catch(() => {});
  }

  // A Codex without goals has none to clear, and failing here would block every later message.
  private async clearGoal(): Promise<void> {
    await this.call("thread/goal/clear", { threadId: this.runtimeId }).catch((error: unknown) => {
      if (
        error instanceof Error &&
        /unknown variant `thread\/goal\/clear`|unknown method|method not found|goals feature is disabled/i.test(
          error.message,
        )
      )
        return;
      throw missingThread(error) ?? error;
    });
  }

  private async goalCall(method: string, params: Record<string, unknown>): Promise<void> {
    await this.call(method, { threadId: this.runtimeId, ...params }).catch((error: unknown) => {
      throw new Error(
        `Codex could not update its goal: ${error instanceof Error ? error.message : "unknown error"}. Update Codex or use an ORC goal.`,
        { cause: error },
      );
    });
  }

  private pushSubagent(subagent: ChatSubagentPayload): void {
    this.subagents.set(subagent.id, subagent);
    this.push({ type: "subagent", data: subagent });
  }

  // Terminal frames may contain the only copy of a reply or the tail of a
  // truncated delta stream. Never replay a prefix or guess at a divergent edit.
  private finishText(item: Record<string, unknown>): void {
    if (typeof item.text !== "string" || !item.text) return;
    const id = String(item.id ?? "");
    const prefix = this.streamedItems.get(id) ?? "";
    if (item.text.length > prefix.length && item.text.startsWith(prefix))
      this.pushText(id, item.text.slice(prefix.length));
  }

  private pushText(itemId: string, text: string): void {
    this.streamedItems.set(itemId, (this.streamedItems.get(itemId) ?? "") + text);
    const separated = this.textItem !== undefined && this.textItem !== itemId;
    this.textItem = itemId;
    this.push({ type: "text", data: separated ? `\n\n${text}` : text });
  }

  async send(prompt: string, images?: ImageAttachment[]): Promise<void> {
    if (this.closed || this.closing || this.transportFailed)
      throw new Error("Codex connection is closed; resume the conversation in a new connection.");
    if (this.sending || (this.child && !this.done)) throw new Error("Codex turn is still running.");
    this.sending = true;
    try {
      await this.startTurn(prompt, images);
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      this.sending = false;
    }
  }

  private async startTurn(prompt: string, images?: ImageAttachment[]): Promise<void> {
    const compact = prompt.trim() === "/compact";
    if (compact && (!this.runtimeId || images?.length))
      throw new Error("Compact an existing conversation without attachments.");
    this.compacting = compact;
    this.done = false;
    this.interrupting = false;
    this.completedTurn = false;
    this.streamedItems.clear();
    this.textItem = undefined;
    this.actionItems.clear();
    this.queue.length = 0;
    this.bufferedBytes = 0;
    this.usage = undefined;
    const goal = this.nextGoal;
    this.nextGoal = undefined;
    this.goal = undefined;
    this.goalArmed = false;
    this.goalHeld = false;
    this.endGoalGap();
    if (
      images?.some((image) => !/^image\/(png|jpeg|webp|gif)$/.test(image.mimeType)) ||
      (images ?? []).reduce((sum, image) => sum + image.data.byteLength, 0) > 20_000_000
    )
      throw new Error("Use PNG, JPEG, WebP or GIF images totaling at most 20 MB.");
    if (!this.child) {
      if (this.host.kind === "ssh") await ensureSshMaster(this.host);
      const command = await this.launcher(this.host);
      if (this.closed || this.closing)
        throw new Error("Codex connection was closed during startup.");
      const supplied = this.opts.chatAgentOptions
        ? ChatAgentOptionsSchema.parse(this.opts.chatAgentOptions)
        : undefined;
      if (supplied && supplied.runtime !== "codex")
        throw new Error("Codex requires Codex launch arguments");
      const args = [
        ...command,
        "app-server",
        "--listen",
        "stdio://",
        ...(this.opts.contextCompactionTokens !== undefined
          ? ["-c", `model_auto_compact_token_limit=${this.opts.contextCompactionTokens}`]
          : []),
        ...(supplied?.runtime === "codex" ? supplied.args : []),
        "-c",
        'approvals_reviewer="user"',
        "-c",
        "features.default_mode_request_user_input=true",
      ];
      const mode = this.opts.permissionMode ?? (this.opts.autoApprove ? "acceptEdits" : "default");
      const env = buildCodexEnv(this.opts.env);
      const mcp =
        this.opts.orcMcp === false
          ? null
          : buildOrcMcpServer(
              this.host,
              false,
              this.opts.orcMcpMode,
              this.opts.orcMcpProject,
              this.opts.orcPreviewSessionId ?? this.opts.attentionContext?.chatThreadId,
            );
      if (mcp) {
        if (await hasConfiguredOrcMcp(this.host, command, this.opts.cwd, this.opts))
          args.push("-c", "mcp_servers.orc.enabled=false");
        const key = `mcp_servers.orc_runtime_${this.id}`;
        args.push("-c", `${key}.url=${JSON.stringify(mcp.url)}`, "-c", `${key}.required=true`);
        if (mode !== "default") args.push("-c", `${key}.default_tools_approval_mode="approve"`);
        if (mcp.headers?.["X-ORC-Turn"]) {
          env.ORC_CODEX_TURN = mcp.headers["X-ORC-Turn"];
          args.push("-c", `${key}.env_http_headers={"X-ORC-Turn"="ORC_CODEX_TURN"}`);
        }
        if (mcp.headers?.Authorization) {
          env.ORC_CODEX_MCP_TOKEN = mcp.headers.Authorization.slice(7);
          args.push("-c", `${key}.bearer_token_env_var="ORC_CODEX_MCP_TOKEN"`);
        }
      }
      this.child = await this.spawnProcess(this.host, args, {
        cwd: this.opts.cwd,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env,
        passEnv: ["ORC_CODEX_MCP_TOKEN", "ORC_CODEX_TURN", ...Object.keys(this.opts.env ?? {})],
      });
      const child = this.child;
      const stderr = stderrTail(child.proc.stderr, this.readerAbort.signal);
      if (this.closed || this.closing) {
        child.kill();
        await child.proc.exited;
        throw new Error("Codex connection was closed during startup.");
      }
      const failTransport = (cause: Error) => {
        if (this.transportFailed || this.closed) return;
        this.transportFailed = true;
        const error = new Error(stderr.append(cause.message));
        for (const call of this.calls.values()) call.reject(error);
        for (const id of this.pending.keys()) this.resolved(id);
        if (!this.done) this.push({ type: "error", data: error.message });
        this.done = true;
        this.wake?.();
        child.kill();
      };
      const drained = child.proc.stdout
        ? readLines(
            child.proc.stdout,
            (line) => {
              if (this.closed || this.transportFailed) return;
              try {
                const message: unknown = JSON.parse(line);
                if (!message || typeof message !== "object" || Array.isArray(message))
                  throw new Error();
                this.handle(message as Record<string, unknown>);
              } catch {
                failTransport(new Error("Codex returned an invalid protocol message."));
              }
            },
            this.readerAbort.signal,
            loadConfig().agent_output.max_message_bytes,
          )
            .then(async () => {
              await stderr.settled();
              failTransport(new Error("Codex output closed before the connection ended."));
            })
            .catch((error: unknown) =>
              failTransport(error instanceof Error ? error : new Error("Codex output failed.")),
            )
        : Promise.resolve();
      void child.proc.exited.then(async () => {
        await drained;
        for (const call of this.calls.values())
          call.reject(new Error("Codex connection ended before responding."));
        if (!this.done && !this.closed)
          this.push({ type: "error", data: "Codex connection ended before completing the turn." });
        this.endGoalGap();
        this.done = true;
        this.wake?.();
      });
      await this.call("initialize", {
        clientInfo: { name: "orc-chat", version: "1" },
        capabilities: { experimentalApi: true },
      });
      this.write({ method: "initialized" });
      const forkFrom = this.forkSourceRuntimeId;
      // Resuming a thread with an active goal starts a turn at once, so clear it first.
      if (goal !== undefined && this.runtimeId) await this.clearGoal();
      const result = await this.call(
        this.runtimeId ? "thread/resume" : forkFrom ? "thread/fork" : "thread/start",
        {
          ...(this.runtimeId
            ? { threadId: this.runtimeId, excludeTurns: true }
            : forkFrom
              ? { threadId: forkFrom, excludeTurns: true }
              : {}),
          cwd: this.opts.cwd,
          // The composer stores Agent default as an empty string. Omit the override on the wire.
          ...(this.opts.model ? { model: this.opts.model } : {}),
          ...CODEX_PERMISSION_PRESETS[mode],
          ...(this.opts.systemPromptAppend
            ? { developerInstructions: this.opts.systemPromptAppend }
            : {}),
        },
      ).catch((error: unknown) => {
        throw (this.runtimeId && missingThread(error)) || error;
      });
      const id = object(result.thread).id;
      if (
        typeof id !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(id) ||
        (this.runtimeId && id !== this.runtimeId)
      )
        throw new Error("Codex did not return the requested conversation identity.");
      this.runtimeId = id;
      this.forkSourceRuntimeId = undefined;
      if (goal !== undefined && forkFrom) await this.clearGoal();
      this.threadMode = mode;
      const nativeMode = object(result.collaborationMode).mode;
      this.nativeMode = typeof nativeMode === "string" ? nativeMode : undefined;
      this.nativeModel = typeof result.model === "string" ? result.model : undefined;
      this.nativeReasoningEffort =
        typeof result.reasoningEffort === "string" ? result.reasoningEffort : null;
      // Older Codex versions persisted ORC's empty override in the native thread.
      // A turn-level model override updates that thread while preserving its identity.
      if (this.nativeModel === "" && !compact) {
        this.recoveredModel = this.opts.model || (await this.configuredDefaultModel());
        this.nativeModel = this.recoveredModel;
      }
      if (this.nativeModel) this.push({ type: "model", data: this.nativeModel });
    } else if (goal !== undefined) await this.clearGoal();
    this.activeTurnId = undefined;
    this.startedTurns.clear();
    this.turnQueued = false;
    if (compact) {
      this.push({ type: "system_status", data: "Compacting context…" });
      await this.call("thread/compact/start", { threadId: this.runtimeId });
      return;
    }
    const model = this.opts.model || this.recoveredModel;
    if (model && this.nativeModel !== model) {
      this.nativeModel = model;
      this.push({ type: "model", data: model });
    }
    if (goal) this.goal = "active";
    const started = await this.call("turn/start", {
      threadId: this.runtimeId,
      ...(model ? { model } : {}),
      ...this.collaborationMode(model),
      input: [
        { type: "text", text: prompt },
        ...(images ?? []).map((image) => ({
          type: "image",
          url: `data:${image.mimeType};base64,${Buffer.from(image.data).toString("base64")}`,
        })),
      ],
    });
    this.adoptStartedTurn(started);
    if (goal && this.goal === "active") {
      await this.goalCall("thread/goal/set", {
        origin: "user",
        objective: goal,
        status: "active",
      });
      this.goalArmed = true;
    }
  }

  private async configuredDefaultModel(): Promise<string> {
    const { config } = await this.call("config/read", { cwd: this.opts.cwd, includeLayers: false });
    const configured = object(config).model;
    if (typeof configured === "string" && configured.trim()) return configured;
    const { data } = await this.call("model/list", { limit: 100, includeHidden: false });
    const model = Array.isArray(data)
      ? object(data.find((entry) => object(entry).isDefault === true)).model
      : undefined;
    if (typeof model === "string" && model.trim()) return model;
    throw new Error("Codex did not report a default model. Select a model in the composer.");
  }

  private collaborationMode(model = this.nativeModel): Record<string, unknown> {
    const live = this.liveMode ?? this.threadMode;
    const preset = live && CODEX_PERMISSION_PRESETS[live];
    const policy =
      live && preset && live !== this.threadMode
        ? {
            approvalPolicy: preset.approvalPolicy,
            approvalsReviewer: preset.approvalsReviewer,
            sandboxPolicy:
              preset.sandbox === "danger-full-access"
                ? { type: "dangerFullAccess" }
                : preset.sandbox === "workspace-write"
                  ? {
                      type: "workspaceWrite",
                      writableRoots: [],
                      networkAccess: false,
                      excludeTmpdirEnvVar: false,
                      excludeSlashTmp: false,
                    }
                  : { type: "readOnly", networkAccess: false },
          }
        : {};
    this.threadMode = live;
    const mode = live === "plan" ? "plan" : "default";
    if (mode === (this.nativeMode ?? "default") || !model) return policy;
    this.nativeMode = mode;
    return {
      ...policy,
      collaborationMode: {
        mode,
        settings: {
          model,
          reasoning_effort: this.nativeReasoningEffort,
          developer_instructions: null,
        },
      },
    };
  }

  private adoptStartedTurn(started: Record<string, unknown>): void {
    const turn = object(started.turn);
    const turnId = turn.id;
    if (typeof turnId === "string" && !this.completedTurn) {
      this.setNativeTurn(turnId, turn.startedAt === null && !this.startedTurns.has(turnId));
    }
  }

  private async waitForNativeStart(): Promise<void> {
    if (!this.turnQueued || this.completedTurn || this.closed) return;
    await new Promise<void>((resolve, reject) => {
      const ready = () => {
        clearTimeout(timer);
        this.readyWaiters.delete(ready);
        resolve();
      };
      const timer = setTimeout(() => {
        this.readyWaiters.delete(ready);
        reject(
          new Error(
            "Codex has not started the queued turn yet. Queue a message or stop the connection.",
          ),
        );
      }, 1000);
      this.readyWaiters.add(ready);
    });
  }

  async steer(prompt: string): Promise<void> {
    const expectedTurnId = this.activeTurnId;
    if (!expectedTurnId || !this.capabilities.steering || this.closed)
      throw new SteerNotConsumedError("No active Codex turn to steer.");
    if (!prompt.trim() || prompt.length > 100000)
      throw new Error("Enter a steering message up to 100000 characters.");
    const ack = await this.call("turn/steer", {
      threadId: this.runtimeId,
      expectedTurnId,
      input: [{ type: "text", text: prompt }],
    });
    if (ack.turnId !== expectedTurnId)
      throw new Error("Codex did not acknowledge the active turn.");
  }

  async interrupt(): Promise<void> {
    this.interrupting = true;
    for (const [id, request] of this.pending) {
      if (!request.asyncTurnId && !this.closed)
        this.write({
          id: request.wireId,
          error: { code: -32000, message: "The turn was interrupted." },
        });
      this.resolved(id);
    }
    await this.pauseGoal();
    if (this.goalGap) {
      this.endGoalGap();
      this.finishTurn("stopped");
    }
    await this.waitForNativeStart();
    if (this.done || this.completedTurn || !this.activeTurnId || this.closed) return;
    await this.call(
      "turn/interrupt",
      { threadId: this.runtimeId, turnId: this.activeTurnId },
      1000,
    );
  }

  setPermissionMode(mode: LivePermissionMode): void {
    this.liveMode = mode;
    for (const [requestId, request] of this.pending)
      if (request.kind === "permission" && request.tool && permissionModeAllows(mode, request.tool))
        this.respondPermission(requestId, "approved");
    if (this.goal === "active" && mode !== this.threadMode) void this.applyGoalMode();
  }

  // Codex starts a goal's turns itself, so no later `turn/start` would carry the new policy.
  private async applyGoalMode(): Promise<void> {
    const { nativeMode } = this;
    try {
      await this.call("thread/settings/update", {
        threadId: this.runtimeId,
        ...this.collaborationMode(),
      });
    } catch {
      this.threadMode = undefined;
      this.nativeMode = nativeMode;
      if (this.goal !== "active") return;
      this.push({
        type: "system_status",
        data: "Goal paused: Codex could not apply the new permission mode.",
      });
      await this.pauseGoal();
    }
  }

  respondPermission(requestId: string, result: PermissionResult, feedback?: string): void {
    if (this.closing || this.interrupting || this.closed)
      throw new Error("This approval is no longer pending.");
    const request = this.pending.get(requestId);
    if (request?.kind !== "permission") throw new Error("This approval is no longer pending.");
    this.write({
      id: request.wireId,
      result: request.mcpApproval
        ? result === "denied"
          ? { action: "decline", content: null }
          : {
              action: "accept",
              content: {},
              ...(result === "session" && request.mcpApproval.sessionPersist
                ? { _meta: { persist: "session" } }
                : {}),
            }
        : request.permissions
          ? {
              permissions: result === "denied" ? {} : request.permissions,
              scope: result === "session" ? "session" : "turn",
            }
          : {
              decision:
                result === "denied"
                  ? "decline"
                  : result === "session"
                    ? "acceptForSession"
                    : "accept",
            },
    });
    this.resolved(requestId);
    if (result === "denied" && feedback?.trim())
      void this.steer(feedback.trim()).catch(() =>
        this.push({
          type: "system_status",
          data: "Codex ended the turn before your reason arrived. Send it as a message.",
        }),
      );
  }

  async respondQuestion(requestId: string, answers: Record<string, string[]>): Promise<void> {
    if (this.closing || this.interrupting || this.closed)
      throw new Error("This question is no longer pending.");
    const request = this.pending.get(requestId);
    if (request?.kind !== "question" || !request.question)
      throw new Error("This question is no longer pending.");
    const parsed = ChatAnswersSchema.parse(answers);
    const ids = request.question.questions.map((question) => question.id);
    if (
      Object.keys(parsed).length !== ids.length ||
      ids.some((id) => !parsed[id]?.some((answer) => answer.trim()))
    )
      throw new Error("Answer every question before continuing.");
    if (request.form) {
      const content = request.form.content(parsed);
      this.write({
        id: request.wireId,
        result: content ? { action: "accept", content } : { action: "decline", content: null },
      });
      this.resolved(requestId);
      return;
    }
    if (request.asyncTurnId) {
      const input = [
        {
          type: "text",
          text: JSON.stringify({
            questions: request.question.questions.map((question) => ({
              question: question.question,
              answer: parsed[question.id],
            })),
          }),
        },
      ];
      const completed = this.completedTurn;
      if (completed) {
        this.activeTurnId = undefined;
        this.startedTurns.clear();
        this.turnQueued = false;
      }
      this.pending.delete(requestId);
      this.completedTurn = false;
      try {
        const started = await this.call(completed ? "turn/start" : "turn/steer", {
          threadId: this.runtimeId,
          ...(completed ? this.collaborationMode() : { expectedTurnId: request.asyncTurnId }),
          input,
        });
        if (completed) this.adoptStartedTurn(started);
      } catch (error) {
        this.pending.set(requestId, request);
        this.completedTurn = completed;
        throw error;
      }
      this.push({ type: "request_resolved", data: { requestId } });
      return;
    } else
      this.write({
        id: request.wireId,
        result: { answers: Object.fromEntries(ids.map((id) => [id, { answers: parsed[id] }])) },
      });
    this.resolved(requestId);
  }

  getRuntimeSessionId(): string | undefined {
    return this.runtimeId;
  }
  alive(): boolean {
    return !this.closed && this.child?.proc.exitCode === null;
  }
  async *events(): AsyncIterable<AgentEvent> {
    while (!this.done || this.queue.length) {
      const event = this.queue.shift();
      if (event) {
        this.bufferedBytes -= agentEventSize(event);
        yield event;
      } else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
  }
  close(): Promise<void> {
    this.closing = true;
    this.shutdown ??= this.closeConnection();
    return this.shutdown;
  }

  private async closeConnection(): Promise<void> {
    // An explicit Stop already interrupted the turn; do not interrupt a second time.
    if (!this.transportFailed && !this.interrupting) await this.interrupt().catch(() => {});
    this.closed = true;
    for (const ready of this.readyWaiters) ready();
    this.readerAbort.abort();
    for (const call of this.calls.values()) call.reject(new Error("Codex connection is closed."));
    for (const id of this.pending.keys()) this.resolved(id);
    if (this.child) {
      endStdin(this.child.proc.stdin);
      const timer = setTimeout(() => this.child?.kill(), 3000);
      try {
        await this.child.proc.exited;
      } finally {
        clearTimeout(timer);
      }
    }
    this.done = true;
    this.wake?.();
  }
}
