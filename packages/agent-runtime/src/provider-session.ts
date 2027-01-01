import type { ChatBackgroundTask } from "@orcai/core/chat";
import {
  providerExecutable,
  providerForAgent,
  resolveProviderEnvironment,
} from "@orcai/core/provider-service";
import { sessionExecHost } from "./execution-host.js";
import { openCodeCompactionConfig } from "./opencode-config.js";
import {
  type AgentEvent,
  type AgentSession,
  NativeSessionUnavailableError,
  type SessionOpts,
} from "./types.js";

export function redactedProviderError(error: unknown, redact: (text: string) => string) {
  const message = redact(error instanceof Error ? error.message : String(error));
  return error instanceof NativeSessionUnavailableError
    ? new NativeSessionUnavailableError(message)
    : new Error(message);
}

export function providerSessionOptions<T extends Partial<SessionOpts>>(
  backend: string,
  opts: T,
  resuming = false,
): T {
  const agent =
    backend === "codex-cli"
      ? "codex"
      : backend === "claude-cli"
        ? "claude"
        : backend === "acpx"
          ? (opts.acpxAgent ?? "claude")
          : backend === "acp"
            ? (opts.acpAgent ?? "acp")
            : backend;
  const profile = providerForAgent(agent, opts.providerId, resuming || !opts.providerId);
  if (!profile) return opts;
  const resolved = resolveProviderEnvironment(profile);
  const executable = providerExecutable(profile);
  const env = { ...resolved.env, ...opts.env };
  const tokens = profile.context_compaction_tokens;
  if (tokens !== undefined && backend === "claude") {
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(tokens);
  }
  if (tokens !== undefined && backend === "opencode") {
    const inline =
      env.OPENCODE_CONFIG_CONTENT ??
      (sessionExecHost(opts).kind === "local" ? process.env.OPENCODE_CONFIG_CONTENT : undefined);
    env.OPENCODE_CONFIG_CONTENT = openCodeCompactionConfig(inline, tokens);
  }
  return {
    ...opts,
    providerId: profile.id,
    env,
    ...(tokens !== undefined && backend === "codex-cli" ? { contextCompactionTokens: tokens } : {}),
    redactOutput: (text) => opts.redactOutput?.(resolved.redact(text)) ?? resolved.redact(text),
    providerTextRedactor: resolved.stream,
    ...(opts.model === undefined && profile.model ? { model: profile.model } : {}),
    ...(opts.chatAgentOptions === undefined && profile.options
      ? { chatAgentOptions: profile.options }
      : {}),
    // An empty profile executable means "default installation": keep an explicitly requested one.
    ...(opts.executionHost ? {} : { providerExecutable: executable ?? opts.providerExecutable }),
  };
}
function redactTree(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactTree(item, redact));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redact(key), redactTree(item, redact)]),
    );
  return value;
}
function redactBackgroundTask(
  task: ChatBackgroundTask,
  redact: (text: string) => string,
): ChatBackgroundTask {
  return {
    ...task,
    description: redact(task.description),
    ...(task.command ? { command: redact(task.command) } : {}),
    ...(task.summary ? { summary: redact(task.summary) } : {}),
  };
}

export function redactToolInput(input: string, redact: (text: string) => string): string {
  try {
    return JSON.stringify(redactTree(JSON.parse(input), redact));
  } catch {
    return redact(input);
  }
}

export function redactProviderEvent(
  event: AgentEvent,
  redact: (text: string) => string,
): AgentEvent {
  if (
    event.type === "text" ||
    event.type === "thinking" ||
    event.type === "error" ||
    event.type === "system_status"
  )
    return { ...event, data: redact(event.data) };
  if (event.type === "tool_result")
    return { ...event, data: { ...event.data, content: redact(event.data.content) } };
  if (event.type === "plan")
    return {
      ...event,
      data: {
        ...event.data,
        ...(event.data.title ? { title: redact(event.data.title) } : {}),
        entries: event.data.entries.map((entry) => ({
          ...entry,
          content: redact(entry.content),
        })),
      },
    };
  if (event.type === "result")
    return {
      ...event,
      data: {
        ...event.data,
        ...(event.data.usage !== undefined ? { usage: redactTree(event.data.usage, redact) } : {}),
      },
    };
  if (event.type === "tool_use")
    return { ...event, data: { ...event.data, input: redactToolInput(event.data.input, redact) } };
  if (event.type === "permission_request")
    return {
      ...event,
      data: {
        ...event.data,
        command: redact(event.data.command),
        ...(event.data.input
          ? { input: redactTree(event.data.input, redact) as Record<string, unknown> }
          : {}),
      },
    };
  if (event.type === "goal")
    return event.data.reason
      ? { ...event, data: { ...event.data, reason: redact(event.data.reason) } }
      : event;
  if (event.type === "background_task")
    return { ...event, data: redactBackgroundTask(event.data, redact) };
  if (event.type === "question_request")
    return {
      ...event,
      data: {
        ...event.data,
        questions: event.data.questions.map((question) => ({
          ...question,
          header: redact(question.header),
          question: redact(question.question),
          options: question.options?.map((option) => ({
            label: redact(option.label),
            description: redact(option.description),
          })),
        })),
      },
    };
  return event;
}
export function withProviderRedaction(session: AgentSession, opts: SessionOpts): AgentSession {
  if (!opts.redactOutput) return session;
  const redact = opts.redactOutput;
  const protect =
    <A extends unknown[], R>(method: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await method.apply(session, args);
      } catch (error) {
        throw redactedProviderError(error, redact);
      }
    };
  const wrapped: AgentSession = {
    id: session.id,
    systemPromptOnce: session.systemPromptOnce,
    systemPromptSlot: session.systemPromptSlot,
    reusable: session.reusable,
    get capabilities() {
      return session.capabilities;
    },
    send: protect(session.send),
    respondPermission: session.respondPermission.bind(session),
    alive: session.alive.bind(session),
    close: protect(session.close),
    ...(session.interrupt ? { interrupt: session.interrupt.bind(session) } : {}),
    ...(session.steer ? { steer: session.steer.bind(session) } : {}),
    ...(session.setGoal ? { setGoal: session.setGoal.bind(session) } : {}),
    ...(session.setPermissionMode
      ? { setPermissionMode: session.setPermissionMode.bind(session) }
      : {}),
    ...(session.setModel ? { setModel: protect(session.setModel) } : {}),
    ...(session.canStopRuntime ? { canStopRuntime: session.canStopRuntime.bind(session) } : {}),
    ...(session.runningBackgroundTasks
      ? {
          runningBackgroundTasks: () =>
            (session.runningBackgroundTasks?.() ?? []).map((task) =>
              redactBackgroundTask(task, redact),
            ),
        }
      : {}),
    ...(session.onResidentEvent ? { onResidentEvent: session.onResidentEvent.bind(session) } : {}),
    ...(session.onUnexpectedExit
      ? {
          onUnexpectedExit: (listener) =>
            session.onUnexpectedExit?.((info) =>
              listener({
                ...info,
                stderr: redact(info.stderr),
                lostBackgroundWork: info.lostBackgroundWork.map((item) => ({
                  ...item,
                  label: redact(item.label),
                })),
              }),
            ) ?? (() => {}),
        }
      : {}),
    ...(session.respondQuestion ? { respondQuestion: session.respondQuestion.bind(session) } : {}),
    ...(session.getRuntimeSessionId
      ? { getRuntimeSessionId: session.getRuntimeSessionId.bind(session) }
      : {}),
    ...(session.waitingForHuman ? { waitingForHuman: session.waitingForHuman.bind(session) } : {}),
    ...(session.processIds ? { processIds: session.processIds.bind(session) } : {}),
    async *events() {
      const text = opts.providerTextRedactor?.();
      const thinking = opts.providerTextRedactor?.();
      try {
        for await (const event of session.events()) {
          if (event.type === "result") {
            const tail = text?.flush();
            if (tail) yield { type: "text", data: tail };
            const tailThinking = thinking?.flush();
            if (tailThinking) yield { type: "thinking", data: tailThinking };
          }
          const stream =
            event.type === "text" ? text : event.type === "thinking" ? thinking : undefined;
          if (stream && (event.type === "text" || event.type === "thinking")) {
            const data = stream.push(event.data);
            if (data) yield { ...event, data: redact(data) };
          } else yield redactProviderEvent(event, redact);
        }
      } catch (error) {
        throw redactedProviderError(error, redact);
      }
      const tail = text?.flush();
      if (tail) yield { type: "text", data: tail };
      const thought = thinking?.flush();
      if (thought) yield { type: "thinking", data: thought };
    },
  };
  return wrapped;
}
