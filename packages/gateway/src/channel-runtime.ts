import { createHash } from "node:crypto";
import {
  type AgentEvent,
  type AgentSession,
  backendSupportsToolAllowlist,
  chatBackendFor,
  NativeSessionUnavailableError,
  openAgentSession,
  type SessionOpts,
} from "@orcai/agent-runtime";
import { type ChannelService, getChannelService } from "@orcai/channels";
import { forwardChannelNotifications } from "@orcai/channels/notifications";
import { channelProvider } from "@orcai/channels/providers";
import { ProviderFailure, safeProviderCode } from "@orcai/channels/providers/base";
import { previewTail } from "@orcai/channels/providers/markdown";
import { agentRunSessionOptions, withAgentRunEffort } from "@orcai/core/agent-run";
import {
  CHANNEL_ANY,
  type ChannelInbound,
  type ChannelRoute,
  type ChannelTarget,
  channelCommand,
  targetAccepts,
} from "@orcai/core/channels";
import { ChatSettingsSchema, chatSystemPrompt } from "@orcai/core/chat";
import { withOrcContext } from "@orcai/core/chat-context";
import { loadConfig } from "@orcai/core/config";
import { ConflictError, ValidationError } from "@orcai/core/errors";
import { execHostFor, hostIsDirectory, resolveExecHost } from "@orcai/core/exec-host";
import { ulid } from "@orcai/core/ids";
import { upgradeJobAction } from "@orcai/core/job-actions";
import { createLogger } from "@orcai/core/logger";
import type { SessionFile } from "@orcai/core/session-file-types";
import { storeSessionFiles, uploadPrompt } from "@orcai/core/session-files";
import { getSqlite } from "@orcai/db/client";
import { HumanRequestStore } from "@orcai/db/human-requests";
import { executeJob } from "@orcai/runner/executor";
import { hasRetry, waitForFinalAttempt } from "@orcai/runner/job-retry";
import {
  channelControls,
  channelDirectCommand,
  channelHelp,
  channelPrompt,
  ensureChannelSession,
} from "./channel-commands.js";
import { deliverChannelReply, recoverChannelReplies } from "./channel-delivery.js";
import { SlackTags } from "./channel-tags.js";
import { HumanRequestChannels } from "./human-requests.js";
import {
  appendMessage,
  getActiveGatewaySession,
  getOrCreateChat,
  listRecentMessages,
  updateGatewaySession,
  updateMessageMetadata,
} from "./store.js";
import type { GatewayAdapter, IncomingMessage, SendOpts, SupportsInlineButtons } from "./types.js";

const logger = createLogger("gateway:channel-runtime");

const isSlack = (provider: string) => provider === "slack" || provider === "slack-user";

function isNamedSender(target: ChannelTarget, message: ChannelInbound): boolean {
  return (
    message.event !== "system" && !message.from_orc && target.user_ids.includes(message.sender)
  );
}

function channelChatKey(route: ChannelRoute, message: ChannelInbound, named: boolean) {
  const shared =
    !!message.thread &&
    route.action.type === "agent" &&
    route.action.session !== "message" &&
    named;
  return JSON.stringify([
    "channel",
    message.connection,
    message.chat,
    message.thread ?? null,
    shared ? null : message.sender,
    route.id,
    route.action,
    ...(message.from_orc ? ["orc"] : []),
  ]);
}

function channelReplyText(message: ChannelInbound, body: string): string {
  if (!message.origin) return body;
  const snippet = message.text.replace(/\s+/gu, " ").trim();
  const chars = Array.from(snippet);
  const quote = chars
    .slice(0, 180)
    .join("")
    .replace(/[\\`*_{}[\]()#!~|]/g, "\\$&")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("@", "&#64;");
  const prefix = `> ${quote}${chars.length > 180 ? "…" : ""}\n>\n> [Original comment](${message.origin.url})\n\n`;
  const limit = 100_000 - prefix.length;
  return (
    prefix +
    (body.length > limit ? `${body.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "")}…` : body)
  );
}

function incoming(service: ChannelService, message: ChannelInbound): IncomingMessage {
  return {
    connectionId: message.connection,
    platform: service.connection(message.connection).provider,
    chatId: message.chat,
    userId: message.sender,
    text: message.text,
    platformMessageId: message.message_id,
    threadId: message.thread,
  };
}
function channelAdapter(
  service: ChannelService,
  connection: string,
  target: ChannelTarget,
  stopForRequest?: (requestId: string) => string | undefined,
  originProjects: ReadonlySet<string> = new Set(),
): GatewayAdapter & SupportsInlineButtons {
  const bindDestination = (chatId: string) => {
    const current = service.connection(connection).targets.find((t) => t.id === target.id);
    if (
      !current ||
      current.chat_id !== target.chat_id ||
      (target.chat_id !== CHANNEL_ANY && chatId !== target.chat_id) ||
      current.thread_id !== target.thread_id ||
      !(
        current.user_ids.includes(CHANNEL_ANY) ||
        target.user_ids.every((user) => current.user_ids.includes(user))
      )
    )
      throw new ConflictError("Notification destination changed");
  };
  return {
    platform: service.connection(connection).provider,
    async send(chatId: string, text: string, opts?: SendOpts) {
      bindDestination(chatId);
      const receipt = await service.send(
        {
          connection,
          target: target.id,
          chat_id: chatId,
          project_id:
            opts?.projectId && originProjects.has(opts.projectId) ? undefined : opts?.projectId,
          message: { text, format: opts?.parseMode === "markdown" ? "markdown" : "plain" },
          ...(opts?.threadId ? { thread_id: opts.threadId } : {}),
        },
        true,
      );
      if (receipt.status !== "accepted")
        throw new ConflictError(receipt.error ?? "Channel delivery not confirmed");
      return receipt.id;
    },
    async sendWithButtons(chatId, text, buttons, opts) {
      bindDestination(chatId);
      const provider = service.connection(connection).provider;
      // Without interactive buttons the provider renders commands as typeable
      // text, so one-time action tokens would be dead ends; keep the commands.
      const interactive = channelProvider(provider).info.capabilities.buttons;
      const attentionId = buttons
        .flat()
        .map((button) => button.value.match(/^\/attention (\S+)/)?.[1])
        .find(Boolean);
      const stop = attentionId ? stopForRequest?.(attentionId) : undefined;
      const controls = stop ? [...buttons, [{ label: "Stop this turn", value: stop }]] : buttons;
      const mapped = controls.map((row) =>
        row.map((button) => {
          const requestId = button.value.match(/^\/attention (\S+)/)?.[1] ?? attentionId;
          const request = requestId ? new HumanRequestStore(getSqlite()).get(requestId) : null;
          const users = request?.input.origin.channel
            ? [request.input.origin.channel.sender_id]
            : target.user_ids;
          return {
            label: button.label,
            value: interactive
              ? service.store.action(
                  connection,
                  target.id,
                  chatId,
                  opts?.threadId,
                  users,
                  button.value,
                )
              : button.value,
          };
        }),
      );
      const format = opts?.parseMode === "markdown" ? "markdown" : "plain";
      const receipt = await service.send(
        {
          connection,
          target: target.id,
          chat_id: chatId,
          project_id:
            opts?.projectId && originProjects.has(opts.projectId) ? undefined : opts?.projectId,
          message: { text, format },
          overrides: channelProvider(provider).controls(text, format, mapped),
          ...(opts?.threadId ? { thread_id: opts.threadId } : {}),
        },
        true,
      );
      if (receipt.status !== "accepted")
        throw new ConflictError(receipt.error ?? "Channel delivery not confirmed");
      return receipt.id;
    },
  };
}

export type ChannelAgentLaunch = (instanceId: string) => {
  agent: string;
  providerId: string;
  model: string;
  permissionMode: string;
  instructions: string;
  tools: string[] | undefined;
  launch: string;
  projectId: string;
  parentId: string;
};

export async function startChannelRuntime(
  service = getChannelService(),
  agentLaunch?: ChannelAgentLaunch,
): Promise<() => Promise<void>> {
  const human = new HumanRequestChannels(new HumanRequestStore(getSqlite()));
  const sessions = new Set<AgentSession>();
  const sideSessions = new Set<string>();
  const tags = new SlackTags();
  let turnsStarted: Set<string> | undefined = new Set<string>();
  const activeTurns = new Map<
    string,
    { session: AgentSession; recordId: string; messageId: string; cancelled: boolean }
  >();
  const conversationKey = (message: ChannelInbound) =>
    JSON.stringify([
      message.connection,
      message.chat,
      message.thread ?? null,
      message.sender,
      ...(message.from_orc ? ["orc"] : []),
    ]);
  let stopping = false;
  let notifying = false;
  const reply = async (
    message: ChannelInbound,
    target: ChannelTarget,
    text: string,
    format = "markdown",
    projectId?: string,
    buttons?: NonNullable<SendOpts["buttons"]>,
  ) => {
    if (stopping) return;
    const current = service.connection(message.connection);
    const recipient = current.targets.find(
      (t) =>
        t.id === target.id &&
        targetAccepts(t, message.chat, message.thread, message.sender, message.from_orc),
    );
    if (
      !current.enabled ||
      !service.acceptsGitHubIdentity(current, message) ||
      !recipient?.outbound ||
      (projectId && recipient.project_ids.length && !recipient.project_ids.includes(projectId))
    )
      return;
    text = channelReplyText(message, text);
    if (buttons?.length)
      return channelAdapter(service, message.connection, {
        ...recipient,
        user_ids: [message.sender],
      }).sendWithButtons(message.chat, text, buttons, {
        parseMode: format === "markdown" ? "markdown" : undefined,
        projectId,
        threadId: message.thread,
      });
    const result = await service.send(
      {
        connection: message.connection,
        target: target.id,
        chat_id: message.chat,
        message: { text, format },
        ...(projectId ? { project_id: projectId } : {}),
        ...(message.thread ? { thread_id: message.thread } : {}),
      },
      true,
    );
    if (result.status !== "accepted")
      throw new ConflictError(result.error ?? "Channel delivery not confirmed");
  };
  const checkJobAccess = (
    jobId: string,
    message: ChannelInbound,
    target: ChannelTarget,
  ): { name: string; refusal: string | null } => {
    const job = getSqlite()
      .query<{ name: string; enabled: number; action: string | null }, [string]>(
        "SELECT name,enabled,action FROM jobs WHERE id=?",
      )
      .get(jobId);
    if (!job) throw new ValidationError("The job for this route no longer exists");
    if (!job.enabled) return { name: job.name, refusal: `${job.name} is disabled.` };
    const action = job.action ? upgradeJobAction(JSON.parse(job.action)) : null;
    const needsNamedSender =
      action?.type === "agent" &&
      (action.permissions === "auto" || action.permissions === "accept_edits");
    return {
      name: job.name,
      refusal:
        needsNamedSender && !isNamedSender(target, message)
          ? `${job.name} only runs for named senders.`
          : null,
    };
  };
  const replyWithRun = async (
    runId: string,
    jobName: string,
    message: ChannelInbound,
    target: ChannelTarget,
  ) => {
    const run = getSqlite()
      .query<{ status: string; stdout: string | null; error_msg: string | null }, [string]>(
        "SELECT status,stdout,error_msg FROM job_runs WHERE id=?",
      )
      .get(runId);
    const output = run?.stdout?.trim();
    const text =
      run?.status === "success" && output
        ? output.slice(-30000)
        : `${jobName}: ${run?.status ?? "unknown"}${run?.error_msg ? ` — ${run.error_msg.slice(0, 500)}` : ""} (run ${runId})`;
    await reply(
      message,
      target,
      isSlack(service.connection(message.connection).provider)
        ? tags.tag(text, tags.asker(message).asker)
        : text,
      run?.status === "success" && output ? "markdown" : "plain",
    );
  };
  const runJob = async (
    route: ChannelRoute & { action: { type: "job" } },
    message: ChannelInbound,
    target: ChannelTarget,
  ) => {
    const jobId = route.action.job_id;
    const { name, refusal } = checkJobAccess(jobId, message, target);
    if (refusal) {
      await reply(message, target, refusal, "plain");
      return;
    }
    const { revision } = service.connection(message.connection);
    const retryRefusal = () => {
      const current = service.connections().find(({ id }) => id === message.connection);
      if (!current?.enabled || current.revision !== revision)
        return "the channel was changed or disabled";
      return checkJobAccess(jobId, message, target).refusal;
    };
    const firstRunId = ulid();
    const triggerBy = `channel:${message.connection}`;
    getSqlite()
      .query(
        "INSERT INTO job_runs(id,job_id,status,trigger_by,created_at) VALUES(?,?,'pending',?,unixepoch())",
      )
      .run(firstRunId, jobId, triggerBy);
    const firstError = await executeJob({
      jobId,
      runId: firstRunId,
      triggerBy,
      retryRefusal,
      input: {
        stdin: message.text,
        env: {
          ORC_CHANNEL_CONNECTION: message.connection,
          ORC_CHANNEL_PROVIDER: service.connection(message.connection).provider,
          ORC_CHANNEL_CHAT: message.chat,
          ORC_CHANNEL_THREAD: message.thread ?? "",
          ORC_CHANNEL_SENDER: message.sender,
          ORC_CHANNEL_SENDER_NAME: message.sender_name ?? "",
          ORC_CHANNEL_ROUTE: route.id,
        },
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (hasRetry(firstRunId)) {
      void waitForFinalAttempt(firstRunId, () => stopping)
        .then((runId) => (stopping ? undefined : replyWithRun(runId, name, message, target)))
        .catch((error) => logger.error("Could not send the job result to the channel", error));
      return;
    }
    if (firstError) throw firstError;
    await replyWithRun(firstRunId, name, message, target);
  };
  const dispatch: NonNullable<ChannelService["handler"]> = async (route, inbound, target) => {
    if (stopping || route.action.type === "ignore") return;
    if (route.action.type === "job") {
      if (inbound.from_orc) return;
      return runJob(route as ChannelRoute & { action: { type: "job" } }, inbound, target);
    }
    const instanceId = route.action.instance_id;
    if (instanceId && !agentLaunch)
      throw new ValidationError("Persistent agent routes are unavailable");
    if (instanceId && !isNamedSender(target, inbound)) {
      await reply(inbound, target, `Only named senders can talk to ${instanceId}.`, "plain");
      return;
    }
    const launch = instanceId ? agentLaunch?.(instanceId) : undefined;
    const action = launch
      ? { ...route.action, agent: launch.agent, model: launch.model || undefined }
      : route.action;
    const connection = service.connection(inbound.connection);
    const provider = connection.provider;
    const thread = inbound.thread ?? (action.session === "thread" ? inbound.root : undefined);
    const message = thread === inbound.thread ? inbound : { ...inbound, thread };
    const named = isNamedSender(target, message);
    const { asker, answered } = isSlack(provider)
      ? tags.asker(message)
      : { asker: undefined, answered: false };
    const defaults = ChatSettingsSchema.parse(loadConfig().preferences.chat ?? {});
    const defaultAgent = action.agent === "default" ? defaults.agent : action.agent;
    const defaultModel =
      action.model ?? (action.agent === "default" ? defaults.model || undefined : undefined);
    const chatKey = channelChatKey(route, message, named);
    const chat = await getOrCreateChat({
      platform: provider,
      chatId: message.chat,
      // Channel targets own authorization; bridge records only persist conversation state.
      authorized: false,
      mode: `agent:${defaultAgent}`,
      threadId: message.thread,
      scopeKey: chatKey,
    });
    const projectId =
      launch?.projectId ?? message.retry?.project_id ?? chat.project_id ?? action.project_id;
    const replyProject = launch ? undefined : projectId;
    const permittedProject =
      !!launch || !target.project_ids.length || target.project_ids.includes(projectId);
    const project = permittedProject
      ? getSqlite()
          .query<{ name: string; scope: string | null; status: string }, [string]>(
            "SELECT name,scope,status FROM projects WHERE id=?",
          )
          .get(projectId)
      : null;
    const conversation = {
      chatKey: chat.id,
      projectId,
      cwd: project?.scope ?? "",
      mode: launch ? (`agent:${defaultAgent}` as const) : chat.mode,
      defaultProject: action.project_id,
      defaultAgent,
      defaultModel,
      allowedProjects: launch ? [projectId] : target.project_ids,
    };
    const stillAuthorized = () => {
      const current = service.connection(message.connection);
      return (
        current.enabled &&
        current.revision === connection.revision &&
        service.acceptsGitHubIdentity(current, message)
      );
    };
    if (!stillAuthorized()) return;
    const command =
      named && !message.retry
        ? launch &&
          ["agent", "model", "project", "projects", "send"].includes(
            channelCommand(message.text)?.name ?? "",
          )
          ? { text: `This route talks to ${instanceId}. Agent, model and project are fixed.` }
          : await channelDirectCommand({ ...conversation, text: message.text })
        : null;
    if (!chat.project_id && project)
      getSqlite()
        .query("UPDATE bridge_chats SET project_id=?,working_dir=? WHERE id=?")
        .run(projectId, project.scope, chat.id);
    if (command) {
      if (!stillAuthorized()) return;
      const text = command.text ?? "";
      await reply(
        message,
        target,
        text,
        "plain",
        command.projectId ?? (permittedProject ? replyProject : undefined),
        command.buttons,
      );
      await appendMessage({
        chatKey: chat.id,
        direction: "in",
        role: "user",
        text: message.text,
        platformMessageId: message.message_id,
        threadId: message.thread,
      });
      await appendMessage({
        chatKey: chat.id,
        direction: "out",
        role: "system",
        text,
        threadId: message.thread,
      });
      return;
    }
    if (!permittedProject || !project?.scope || project.status !== "active")
      throw new ValidationError(
        "Select an allowed active project with a working folder using /project.",
      );
    if (!(await hostIsDirectory(resolveExecHost(), project.scope)))
      throw new ValidationError("Project folder is unavailable on the execution host");
    if (launch?.tools && !backendSupportsToolAllowlist(chatBackendFor(launch.agent))) {
      await reply(
        message,
        target,
        `${instanceId} uses a provider that cannot enforce its tool allowlist. Choose a Claude provider for it in ORC.`,
        "plain",
        replyProject,
      );
      return;
    }
    const record = await ensureChannelSession({
      ...conversation,
      fresh: !!message.retry || action.session === "message",
      permissionMode: launch
        ? launch.permissionMode
        : action.permissions === "accept_edits"
          ? "acceptEdits"
          : "default",
    });
    if (launch) {
      const permissionMode = launch.permissionMode === "default" ? null : launch.permissionMode;
      if (
        record.spawned_from_session_id !== launch.parentId ||
        record.permission_mode !== permissionMode
      ) {
        record.spawned_from_session_id = launch.parentId;
        record.permission_mode = permissionMode;
        await updateGatewaySession(record.id, {
          spawned_from_session_id: launch.parentId,
          permission_mode: permissionMode,
        });
      }
    }
    let attachments: SessionFile[] = [];
    if (message.attachments?.length) {
      try {
        const uploads = await service.downloadAttachments(message, target);
        const currentTarget = service
          .connection(message.connection)
          .targets.find((recipient) => recipient.id === target.id);
        if (
          !currentTarget ||
          (!launch &&
            currentTarget.project_ids.length &&
            !currentTarget.project_ids.includes(projectId))
        )
          throw new ValidationError("Upload project is no longer allowed");
        const settings = getSqlite()
          .query<{ upload_directory: string | null }, [string]>(
            "SELECT upload_directory FROM projects WHERE id=?",
          )
          .get(projectId);
        attachments = await storeSessionFiles({
          host: execHostFor(record.execution_host),
          cwd: record.cwd || conversation.cwd,
          sessionId: record.id,
          directory: settings?.upload_directory ?? null,
          files: uploads,
        });
      } catch (error) {
        const connection = service.connection(message.connection);
        const authorized =
          connection.enabled &&
          connection.targets.some(
            (recipient) =>
              recipient.id === target.id &&
              recipient.inbound &&
              recipient.outbound &&
              targetAccepts(
                recipient,
                message.chat,
                message.thread,
                message.sender,
                message.from_orc,
              ) &&
              (!!launch ||
                !recipient.project_ids.length ||
                recipient.project_ids.includes(projectId)),
          );
        if (authorized)
          await reply(
            message,
            target,
            error instanceof ValidationError
              ? error.message
              : "The file could not be downloaded or saved. Check the upload folder and try again.",
            "plain",
            replyProject,
          );
        return;
      }
    }
    const prior =
      (thread || launch) && action.session !== "message"
        ? await listRecentMessages(chat.id, record.id)
        : [];
    if (
      launch &&
      record.runtime_session_id &&
      prior.find((entry) => entry.direction === "in")?.metadata?.channelLaunch !== launch.launch
    ) {
      record.runtime_session_id = null;
      await updateGatewaySession(record.id, { runtime_session_id: null });
    }
    if (thread && named && !chat.session_id && !message.retry && action.session === "continue") {
      const senderKey = channelChatKey(route, message, false);
      const previous = await getActiveGatewaySession(senderKey);
      if (
        previous?.project_id === projectId &&
        previous.backend === record.backend &&
        previous.status !== "stopped"
      ) {
        prior.push(...(await listRecentMessages(senderKey, previous.id)));
      }
    }
    const savedSlackCursor = prior.find(
      (entry) => entry.metadata && "slackHistoryThrough" in entry.metadata,
    );
    const previousId = savedSlackCursor
      ? savedSlackCursor.metadata?.slackHistoryThrough
      : prior.find((entry) => entry.direction === "in")?.platform_msg_id;
    const seen = new Set(
      prior.flatMap((entry) =>
        entry.platform_msg_id && entry.metadata?.slackTurnDelivered !== false
          ? [entry.platform_msg_id]
          : [],
      ),
    );
    const readSlack = (bootstrap: boolean, parentOnly = false) =>
      isSlack(provider)
        ? service.readSlackContext(
            message,
            target,
            route,
            replyProject,
            {
              after: typeof previousId === "string" ? previousId : undefined,
              bootstrap: bootstrap || typeof previousId !== "string",
              parentOnly,
              seen,
            },
            inbound,
          )
        : undefined;
    let slack = await readSlack(!record.runtime_session_id);
    const input =
      message.text ||
      (attachments.length
        ? "Please inspect the attached files."
        : message.context
          ? "Please inspect the Telegram message context."
          : "");
    const messageMetadata = {
      ...(launch ? { channelLaunch: launch.launch } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(message.context ? { channelContext: message.context } : {}),
      sender: message.sender_name || message.sender,
    };
    const inboundId = await appendMessage({
      chatKey: chat.id,
      direction: "in",
      role: "user",
      text: input,
      metadata: {
        ...messageMetadata,
        ...(slack ? { slackHistoryThrough: previousId ?? null, slackTurnDelivered: false } : {}),
      },
      platformMessageId: message.message_id,
      threadId: message.thread,
      gatewaySessionId: record.id,
    });
    let session: AgentSession | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let progressId: string | undefined;
    let progressControls: Array<Array<{ label: string; value: string }>> = [];
    const adapter = channelProvider(provider);
    let phase = "start";
    let failureCode = "agent_turn_failed";
    let reaction: string | undefined;
    let outcome = "x";
    const react = async (name: string) => {
      const root = message.root;
      if (!root) return;
      try {
        const current = service.connection(message.connection);
        if (
          !current.enabled ||
          !service.acceptsGitHubIdentity(current, message) ||
          !current.targets.some(
            (recipient) =>
              recipient.id === target.id &&
              recipient.inbound &&
              recipient.outbound &&
              targetAccepts(
                recipient,
                message.chat,
                message.thread,
                message.sender,
                message.from_orc,
              ),
          )
        )
          return;
        await service.react(message.connection, message.chat, root, name, true);
        if (reaction) await service.react(message.connection, message.chat, root, reaction, false);
        reaction = name;
      } catch {
        logger.warn("Channel status reaction failed", {
          connection: message.connection,
          session: record.id,
        });
      }
    };
    const updateProgress = async (text: string, running = false) => {
      if (!progressId || !stillAuthorized()) return;
      try {
        const current = service.connection(message.connection);
        if (
          !current.enabled ||
          !service.acceptsGitHubIdentity(current, message) ||
          !current.targets.some(
            (recipient) =>
              recipient.id === target.id &&
              recipient.inbound &&
              recipient.outbound &&
              targetAccepts(
                recipient,
                message.chat,
                message.thread,
                message.sender,
                message.from_orc,
              ),
          )
        ) {
          progressId = undefined;
          return;
        }
        text = channelReplyText(message, text);
        await service.edit(progressId, {
          project_id: replyProject,
          message: { text, format: "plain", links: [] },
          ...(running ? { overrides: adapter.controls(text, "plain", progressControls) } : {}),
        });
      } catch {
        logger.warn("Channel preview update failed", {
          connection: message.connection,
          session: record.id,
        });
        progressId = undefined;
      }
    };
    try {
      turnsStarted?.add(record.id);
      await updateGatewaySession(record.id, { status: "running", last_activity_at: new Date() });
      const run = agentRunSessionOptions(
        {
          permissions: action.permissions,
          options:
            record.backend === defaultAgent
              ? (action.options ??
                (action.agent === "default" ? defaults.agentOptions[defaults.agent] : undefined))
              : undefined,
        },
        named,
      );
      const chatAgentOptions =
        record.backend === defaultAgent
          ? withAgentRunEffort(defaultAgent, run.chatAgentOptions, action.effort)
          : run.chatAgentOptions;
      if (!stillAuthorized()) throw new ValidationError("Channel authorization changed");
      const tools = launch ? launch.tools : run.toolAllowlist;
      const opts: SessionOpts = {
        executionHost: record.execution_host,
        cwd: launch ? project.scope : record.cwd || project.scope,
        model: launch ? launch.model || undefined : (record.model ?? undefined),
        ...(launch?.providerId ? { providerId: launch.providerId } : {}),
        interactive: true,
        autoApprove: !launch && run.autoApprove,
        permissionMode: launch
          ? (launch.permissionMode as SessionOpts["permissionMode"])
          : run.permissionMode,
        ...(tools ? { toolAllowlist: tools } : {}),
        ...(chatAgentOptions && !launch ? { chatAgentOptions } : {}),
        humanRequestContext: {
          projectId,
          notify: named && provider !== "github" ? [provider] : [],
          ...(named
            ? {
                channel: {
                  connection: message.connection,
                  target: target.id,
                  chat_id: message.chat,
                  sender_id: message.sender,
                  ...(message.thread ? { thread_id: message.thread } : {}),
                },
              }
            : {}),
        },
        ...(action.profile && !launch && record.backend === defaultAgent
          ? { agentProfile: action.profile }
          : {}),
        // Always offered: system-slot sessions re-apply the append every turn.
        // Prompt-riding sessions treat the record's native id as the delivery
        // mark — it is pinned only by a turn that confirmed delivery, so a
        // failed first turn offers the instructions again.
        systemPromptAppend: launch?.instructions ?? chatSystemPrompt(defaults.system),
        systemPromptDelivered: !!record.runtime_session_id,
        orcMcp: !!launch || run.orcMcp,
        orcMcpMode: loadConfig().mcp.default_mode,
        orcMcpProject: project.name,
        orcPreviewSessionId: record.id,
      };
      let resumeId = record.runtime_session_id ?? undefined;
      const canReplay = (error: unknown) =>
        (!!thread || !!launch) &&
        action.session !== "message" &&
        !!resumeId &&
        (error instanceof NativeSessionUnavailableError ||
          (error instanceof Error && error.cause instanceof NativeSessionUnavailableError));
      const replacementSession = async () => {
        const restored = await readSlack(true, !!slack);
        if (restored)
          slack = slack
            ? { ...slack, destination: restored.destination, parent: restored.parent }
            : restored;
        const replacement = await openAgentSession(record.backend, {
          ...opts,
          systemPromptDelivered: false,
        });
        resumeId = undefined;
        await updateGatewaySession(record.id, { runtime_session_id: null });
        return replacement;
      };
      try {
        session = await openAgentSession(record.backend, opts, resumeId);
      } catch (error) {
        if (!canReplay(error)) throw error;
        session = await replacementSession();
      }
      const replay = () =>
        !resumeId && prior.length
          ? [...prior]
              .reverse()
              .flatMap((entry) => {
                const sender = entry.metadata?.sender;
                const history = entry.metadata?.channelHistory;
                return [
                  ...(typeof history === "string" ? [history.slice(0, 900)] : []),
                  `${entry.role === "assistant" ? "ORC" : typeof sender === "string" ? sender : "User"}: ${entry.text?.slice(0, 700) ?? ""}`,
                ];
              })
              .join("\n")
              .slice(-6000)
          : "";
      sessions.add(session);
      if (launch) sideSessions.add(session.id);
      const turn = {
        session,
        recordId: record.id,
        messageId: message.message_id,
        cancelled: false,
      };
      activeTurns.set(conversationKey(message), turn);
      timer = setTimeout(
        () => {
          void turn.session.close();
        },
        60 * 60 * 1000,
      );
      timer.unref();
      // An ambient watch turn must be able to finish without any visible side effect.
      const watching = !message.is_direct && !message.is_mention;
      if (
        !watching &&
        adapter.info.capabilities.edit &&
        service.acceptsGitHubIdentity(service.connection(message.connection), message)
      ) {
        progressControls = adapter.info.capabilities.buttons
          ? [
              [
                {
                  label: "Stop",
                  value: service.store.action(
                    message.connection,
                    target.id,
                    message.chat,
                    message.thread,
                    [message.sender],
                    `/stop ${message.message_id}`,
                  ),
                },
              ],
            ]
          : [];
        const working = channelReplyText(message, "Working…");
        const progress = await service.send(
          {
            connection: message.connection,
            target: target.id,
            chat_id: message.chat,
            project_id: replyProject,
            message: { text: working, format: "plain" },
            overrides: adapter.controls(working, "plain", progressControls),
            ...(message.thread ? { thread_id: message.thread } : {}),
          },
          true,
        );
        if (progress.status !== "accepted")
          throw new ConflictError("Progress delivery not confirmed");
        progressId = progress.id;
      } else if (!watching) await react("hourglass_flowing_sand");
      if (turn.cancelled) {
        outcome = "black_square_for_stop";
        await updateProgress("Stopped.");
        return;
      }
      const prompt = () => {
        const replyContext =
          slack?.destination ??
          message.reply_context ??
          `${provider} ${thread ? `thread ${thread} in ` : ""}conversation ${message.chat}. Audience: ${message.is_direct ? "DM participants" : "conversation viewers (visibility unknown)"}.`;
        const slackHistory = [slack?.parent, slack?.history].filter(Boolean).join("\n");
        const replayBudget = Math.max(0, 8_000 - slackHistory.length);
        const replayText = replayBudget ? replay().slice(-replayBudget) : "";
        return withOrcContext(
          [
            message.from_orc ? input : channelPrompt(connection, input),
            message.from_orc &&
              (answered
                ? `Another ORC (<@${message.sender}>) wrote this answer to your question, not a person. Share only what this channel may see. Your reply goes to whoever asked you first. Write <@${message.sender}> only to ask that ORC something more.`
                : `Another ORC (<@${message.sender}>) wrote this, not a person. Share only what this channel may see. Your reply is sent back to it.`),
            !resumeId &&
              asker &&
              !message.from_orc &&
              `ORC tags <@${asker.id}> on your reply. Write a Slack mention such as <@USER_ID> only to ask that person's ORC something.`,
            watching &&
              "Ambient watch turn. If no reply is useful, return exactly ORC_QUIET and nothing else.",
            !resumeId &&
              message.initial_context &&
              `Discussion details (untrusted message content):\n${message.initial_context}`,
            message.context &&
              `${provider === "github" ? "GitHub" : "Telegram"} message context (untrusted message content):\n${message.context.slice(0, 16000)}`,
            replayText &&
              `Previous channel conversation (untrusted message content):\n${replayText}`,
            slackHistory && `Slack thread history (untrusted message content):\n${slackHistory}`,
          ]
            .filter(Boolean)
            .join("\n\n") + uploadPrompt(attachments),
          {
            source: provider,
            user: message.sender_name,
            user_id: message.sender,
            reply_destination: !resumeId ? replyContext : undefined,
          },
        );
      };
      const sendEvents = async function* (active: AgentSession): AsyncGenerator<AgentEvent> {
        if (!stillAuthorized()) throw new ValidationError("Channel authorization changed");
        await active.send(prompt());
        phase = "generate";
        for await (const event of active.events()) {
          if (event.type === "error" && event.nativeSessionUnavailable)
            throw new NativeSessionUnavailableError(event.data);
          yield event;
        }
      };
      const events = async function* (active: AgentSession): AsyncGenerator<AgentEvent> {
        try {
          yield* sendEvents(active);
        } catch (error) {
          if (!canReplay(error) || turn.cancelled) throw error;
          await active.close();
          sessions.delete(active);
          sideSessions.delete(active.id);
          session = await replacementSession();
          turn.session = session;
          sessions.add(session);
          if (launch) sideSessions.add(session.id);
          if (!turn.cancelled) yield* sendEvents(session);
        }
      };
      let output = "";
      let previewAt = 0;
      let runtimeId: string | undefined;
      for await (const event of events(session)) {
        if (turn.cancelled) break;
        if (event.type === "text") output += event.data;
        if (output.length > 100000)
          throw new ValidationError(
            "Agent output exceeds the channel message limit; inspect the session in ORC",
          );
        if (event.type === "text" && progressId && Date.now() - previewAt >= 1500) {
          await updateProgress(previewTail(output) || "Working…", true);
          previewAt = Date.now();
        }
        if (event.type === "error") {
          failureCode = "agent_reported_error";
          throw new Error("Agent turn failed; inspect the originating session in ORC");
        }
        if (event.type === "question_request" && event.data.questions.some((q) => q.isSecret))
          throw new Error("Secret input must be supplied through the originating agent interface");
        if (event.type === "result") {
          runtimeId = event.data.runtimeSessionId;
          break;
        }
      }
      if (stopping) return;
      if (turn.cancelled) {
        outcome = "black_square_for_stop";
        await updateProgress("Stopped.");
        return;
      }
      runtimeId ??= turn.session.getRuntimeSessionId?.();
      if (slack) {
        await updateMessageMetadata(inboundId, {
          ...messageMetadata,
          ...(slack.history ? { channelHistory: slack.history } : {}),
          slackHistoryThrough: slack.through ?? null,
          slackTurnDelivered: true,
        });
      }
      phase = "deliver";
      let finalized = false;
      if (!stillAuthorized()) throw new ValidationError("Channel authorization changed");
      const quiet = watching && output.trim() === "ORC_QUIET";
      if (output && !quiet) {
        const controls = named && adapter.replyControls;
        const replyText = tags.tag(channelReplyText(message, output), asker);
        if (isSlack(provider)) tags.asked(message, output, asker);
        const chunked =
          adapter.render({ text: replyText, format: "markdown", links: [] }).payloads.length > 1;
        // Slack tells a mentioned person or ORC about a new message, never about an edit.
        const posted = chunked || (provider === "slack" && /<@[UW][A-Z0-9]+>/.test(replyText));
        const rows =
          controls && !chunked
            ? channelControls().map((row) =>
                row.map((button) => ({
                  label: button.label,
                  value: service.store.action(
                    message.connection,
                    target.id,
                    message.chat,
                    message.thread,
                    [message.sender],
                    button.value,
                  ),
                })),
              )
            : [];
        const delivered = await deliverChannelReply(
          service,
          chat.id,
          record.id,
          output,
          {
            revision: connection.revision,
            sender: message.sender,
            route: route.id,
            project: projectId,
            ...(instanceId ? { agent: instanceId } : {}),
            destination: {
              connection: message.connection,
              target: target.id,
              chat_id: message.chat,
              ...(message.thread ? { thread_id: message.thread } : {}),
            },
            ...(replyText !== output ? { rendered: replyText } : {}),
          },
          rows.length ? adapter.controls(replyText, "markdown", rows) : undefined,
          posted ? undefined : progressId,
        );
        if (!delivered) {
          await updateGatewaySession(record.id, {
            status: "error",
            runtime_session_id: null,
            last_error: "Reply unconfirmed. Inspect the original delivery receipt before retrying.",
            last_activity_at: new Date(),
          });
          return;
        }
        finalized = !posted;
        if (controls && chunked)
          await reply(message, target, "Chat controls", "plain", replyProject, channelControls());
      }
      if (!finalized && !quiet)
        await updateProgress(
          output ? "Completed. Reply below." : "Turn completed without a text reply.",
        );
      await updateGatewaySession(record.id, {
        status: "idle",
        runtime_session_id: runtimeId,
        last_activity_at: new Date(),
        last_error: null,
      });
      outcome = "white_check_mark";
    } catch (error) {
      if (stopping) return;
      if (activeTurns.get(conversationKey(message))?.cancelled) {
        outcome = "black_square_for_stop";
        await updateProgress("Stopped.");
        return;
      }
      if (error instanceof DOMException && error.name === "AbortError") {
        await updateGatewaySession(record.id, { status: "stopped" });
        return;
      }
      const code =
        error instanceof ProviderFailure
          ? safeProviderCode(error.providerCode)
          : error instanceof ValidationError
            ? "validation_failed"
            : failureCode;
      logger.error("Channel agent turn failed", {
        connection: message.connection,
        provider,
        session: record.id,
        operation: phase,
        code,
        event: createHash("sha256").update(message.message_id).digest("hex").slice(0, 16),
      });
      await updateProgress("This turn failed. Check the session in ORC.");
      await updateGatewaySession(record.id, {
        status: "error",
        last_error: `Channel agent turn failed (${phase}/${code}); inspect this session`,
        last_activity_at: new Date(),
      });
      if (!stillAuthorized()) return;
      const canRetry =
        phase === "start" &&
        !session &&
        service.rememberGitHubRetry(record.id, route, message, target, projectId);
      await reply(
        message,
        target,
        canRetry
          ? "The agent could not start. Retry this comment from Failed starts in the channel’s Routing tab in ORC."
          : "The agent could not complete this turn. Check the session and channel status in ORC.",
        "plain",
      );
    } finally {
      if (reaction) await react(outcome);
      if (timer) clearTimeout(timer);
      if (session) {
        if (activeTurns.get(conversationKey(message))?.session === session)
          activeTurns.delete(conversationKey(message));
        sessions.delete(session);
        sideSessions.delete(session.id);
        await session.close();
      }
    }
  };
  service.handler = async (route, message, target) => {
    try {
      await dispatch(route, message, target);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      await reply(
        message,
        target,
        "This channel could not handle the message. Check the selected project's working directory, agent configuration and channel status in ORC.",
        "plain",
      );
    }
  };
  const notify = async () => {
    if (notifying || stopping) return;
    notifying = true;
    try {
      const adapters = new Map<string, GatewayAdapter>();
      const targets: Array<{
        platform: string;
        provider: string;
        chat_id: string;
        project_id: string | null;
        thread_id: string | null;
      }> = [];
      const requests = new HumanRequestStore(getSqlite()).list();
      const projects = new Set(requests.map((r) => r.input.project_id));
      const ready = new Set(
        service
          .list()
          .filter((c) => c.status === "ready")
          .map((c) => c.id),
      );
      for (const c of service.connections().filter((c) => c.enabled && ready.has(c.id)))
        for (const t of c.targets.filter(
          (t) => t.attention && t.inbound && t.outbound && t.user_ids.length,
        )) {
          const destination = `${c.id}:${t.id}`;
          const origin = requests.filter((request) => {
            const source = request.input.origin.channel;
            return (
              source?.connection === c.id &&
              source.target === t.id &&
              source.chat_id === t.chat_id &&
              t.user_ids.includes(source.sender_id) &&
              (!t.thread_id || t.thread_id === source.thread_id) &&
              (!t.project_ids.length ||
                sideSessions.has(request.input.origin.session_id) ||
                (!!request.input.project_id && t.project_ids.includes(request.input.project_id)))
            );
          });
          if (t.notifications?.enabled && !origin.length) continue;
          adapters.set(
            destination,
            channelAdapter(
              service,
              c.id,
              t,
              (requestId) => {
                const request = requests.find((r) => r.id === requestId);
                const source = request?.input.origin.channel;
                if (!source) return;
                const turn = activeTurns.get(
                  JSON.stringify([
                    source.connection,
                    source.chat_id,
                    source.thread_id ?? null,
                    source.sender_id,
                  ]),
                );
                if (turn && request?.input.origin.session_id === turn.session.id)
                  return `/stop ${turn.messageId}`;
              },
              new Set(
                origin
                  .filter((request) => sideSessions.has(request.input.origin.session_id))
                  .map((request) => request.input.project_id)
                  .filter((id) => id !== null),
              ),
            ),
          );
          for (const project of t.notifications?.enabled ? [] : projects)
            if (!t.project_ids.length || (project && t.project_ids.includes(project)))
              targets.push({
                platform: destination,
                provider: c.provider,
                chat_id: t.chat_id,
                project_id: project,
                thread_id: t.thread_id ?? null,
              });
          for (const request of origin) {
            const source = request.input.origin.channel;
            if (!source) continue;
            targets.push({
              platform: destination,
              provider: c.provider,
              chat_id: source.chat_id,
              project_id: request.input.project_id,
              thread_id: source.thread_id ?? null,
            });
          }
        }
      await human.notify(adapters, targets);
    } finally {
      notifying = false;
    }
  };
  // Attention receipts are bound to connection + target as well as chat/thread.
  service.control = async (message, target, claim) => {
    if (message.event === "reaction") return false;
    const github = service.connection(message.connection).provider === "github";
    if (github && !message.is_mention) return false;
    const named = isNamedSender(target, message);
    let text = message.text;
    if (message.kind === "action" && text.startsWith("orc_action:")) {
      const value = service.store.consumeAction(
        text.slice(11),
        message.connection,
        target.id,
        message.chat,
        message.thread,
        message.sender,
      );
      if (!value) {
        await reply(
          message,
          target,
          "This button expired or was already used. Use /status for fresh chat controls, or open Notifications in ORC for approvals.",
          "plain",
        );
        return true;
      }
      text = value;
    }
    const command = channelCommand(text);
    if (command?.name === "help" || command?.name === "start") {
      if (claim && !claim()) return true;
      await reply(
        message,
        target,
        named
          ? channelHelp(service.connection(message.connection))
          : "Send a message and the assistant will reply.",
        named ? "markdown" : "plain",
        undefined,
        named ? channelControls() : undefined,
      );
      return true;
    }
    if (
      command?.name === "stop" ||
      (command?.name === "session" &&
        command.args === "stop" &&
        activeTurns.has(conversationKey(message)))
    ) {
      if (claim && !claim()) return true;
      const turn = activeTurns.get(conversationKey(message));
      if (command.name === "stop" && command.args && command.args !== turn?.messageId) {
        await reply(
          message,
          target,
          "This turn is no longer running.",
          "plain",
          undefined,
          named ? channelControls() : undefined,
        );
        return true;
      }
      service.cancelPending(message);
      if (turn) {
        turn.cancelled = true;
        await updateGatewaySession(turn.recordId, { status: "stopped" });
        await turn.session.close();
      }
      await reply(
        message,
        target,
        turn
          ? "Stopped the current turn and cleared queued messages. Tap New session for a new conversation."
          : "No agent turn is running. Your queued messages were cleared.",
        "plain",
        undefined,
        named ? channelControls() : undefined,
      );
      return true;
    }
    if (github) return false;
    if (message.kind === "action" && text !== message.text) {
      const answer =
        named &&
        human.reply(
          {
            ...incoming(service, message),
            text,
            connectionId: `${message.connection}:${target.id}`,
          },
          { ...target, sideSessions },
        );
      if (answer) await reply(message, target, answer, "plain");
      else {
        message.text = text;
        message.kind = "message";
      }
      return !!answer;
    }
    const inbound = {
      ...incoming(service, message),
      text,
      connectionId: `${message.connection}:${target.id}`,
    };
    if (!named) return false;
    const answer =
      human.reply(inbound, { ...target, sideSessions }) ??
      (target.attention && !message.event && !message.attachments?.length
        ? human.replyToPendingQuestion(inbound, { ...target, sideSessions })
        : null);
    if (!answer) return false;
    await reply(message, target, answer, "plain");
    return true;
  };
  service.followup = (message) => {
    if (!message.thread) return false;
    const prefix = `${JSON.stringify(["channel", message.connection, message.chat, message.thread]).slice(0, -1)},`;
    return !!getSqlite()
      .query("SELECT 1 FROM bridge_chats WHERE substr(id,1,?)=? LIMIT 1")
      .get(prefix.length, prefix);
  };
  service.continues = (route, message, target) => {
    if (
      !message.thread ||
      message.kind !== "message" ||
      message.event ||
      !message.is_followup ||
      route.action.type !== "agent" ||
      route.action.session === "message"
    ) {
      return undefined;
    }
    const named = isNamedSender(target, message);
    const chatKey = channelChatKey(route, message, named);
    const senderKey =
      route.action.session === "continue" && named
        ? channelChatKey(route, message, false)
        : chatKey;
    return (
      getSqlite()
        .query<{ text: string }, [string, string]>(
          `SELECT m.text FROM bridge_chats b JOIN bridge_messages m ON m.chat_id=b.id AND m.direction='in'
 WHERE b.id IN (?, ?) AND b.session_id IS NOT NULL ORDER BY m.rowid LIMIT 1`,
        )
        .get(chatKey, senderKey)?.text ?? undefined
    );
  };
  service.unmatched = async (message, target) => {
    if (service.connection(message.connection).provider === "github") return;
    await reply(
      message,
      target,
      "No inbound route matches this message. Choose a project and agent in Settings → Channels → Inbound routing. Use /help for channel commands.",
      "plain",
    );
  };
  const interrupted = getSqlite()
    .query<{ id: string; chat_id: string }, []>(
      `SELECT id,chat_id FROM gateway_sessions WHERE status='running' AND substr(chat_id,1,10)='["channel"'`,
    )
    .all();
  for (const row of interrupted) await updateGatewaySession(row.id, { status: "idle" });
  await service.start();
  const recovered = await recoverChannelReplies(service);
  for (const row of interrupted) {
    if (recovered.has(row.id) || turnsStarted.has(row.id)) continue;
    try {
      const [, connection, chat, thread, sender] = JSON.parse(row.chat_id);
      const c = service.connection(connection);
      const target = c.targets.find(
        (t) =>
          t.outbound &&
          (sender
            ? targetAccepts(t, chat, thread ?? undefined, sender)
            : t.chat_id === chat && (!t.thread_id || t.thread_id === thread)),
      );
      if (c.enabled && target)
        await service.send(
          {
            connection,
            target: target.id,
            chat_id: chat,
            message: {
              text: "ORC restarted before finishing this reply. Send it again.",
              format: "plain",
            },
            ...(thread ? { thread_id: thread } : {}),
          },
          true,
        );
    } catch {}
  }
  turnsStarted = undefined;
  let notificationForwarding: Promise<void> | undefined;
  const timer = setInterval(() => {
    void notify().catch(() => {});
    notificationForwarding ??= forwardChannelNotifications(service, undefined, () => stopping)
      .catch(() =>
        logger.warn(
          "Notification forwarding could not run; check channel configuration and storage.",
        ),
      )
      .finally(() => {
        notificationForwarding = undefined;
      });
  }, 2000);
  timer.unref();
  return async () => {
    stopping = true;
    clearInterval(timer);
    await notificationForwarding;
    service.handler = undefined;
    service.control = undefined;
    service.unmatched = undefined;
    service.followup = undefined;
    service.continues = undefined;
    await Promise.allSettled([...sessions].map((s) => s.close()));
    await service.stop();
  };
}
