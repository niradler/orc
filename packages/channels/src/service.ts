import { createHash, randomUUID } from "node:crypto";
import { resolveAssistantSettings } from "@orcai/core/assistant-runtime";
import { changes } from "@orcai/core/changes";
import {
  CHANNEL_ANY,
  type ChannelConnection,
  ChannelConnectionSchema,
  type ChannelHistory,
  type ChannelInbound,
  type ChannelRead,
  ChannelReadSchema,
  type ChannelReceipt,
  type ChannelRetryView,
  type ChannelRoute,
  type ChannelSend,
  ChannelSendSchema,
  type ChannelTarget,
  type ChannelView,
  channelReadChats,
  GitHubChannelRepositorySchema,
  targetAccepts,
} from "@orcai/core/channels";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@orcai/core/errors";
import { createLogger } from "@orcai/core/logger";
import { decryptSecret, encryptSecret, isEncryptedSecret } from "@orcai/core/secrets";
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_MAX_FILES,
  type UploadFile,
} from "@orcai/core/session-file-types";
import { ChannelStore } from "@orcai/db/channels";
import { getSqlite } from "@orcai/db/client";
import { NotificationDeliveryStore } from "@orcai/db/notification-deliveries";
import {
  type ChannelPage,
  type ChannelTransport,
  ProviderFailure,
  type ProviderIdentity,
  providerFailureMessage,
  type SlackContextOptions,
  safeProviderCode,
  type TransportFactory,
} from "./providers/base.js";
import {
  githubChannelComment,
  githubWebhookEvents,
  githubWebhookSignature,
} from "./providers/github.js";
import { channelProvider, createChannelTransport } from "./providers/registry.js";
import { checkReadChats, type ReadingTime, readingTime, searchChosen } from "./reading.js";
import { routeMessage } from "./routing.js";

const logger = createLogger("channels");
const ORC_STREAK_MAX = 5;

export type ChannelHandler = (
  route: ChannelRoute,
  message: ChannelInbound,
  target: ChannelTarget,
) => Promise<void>;
type Live = {
  transport: ChannelTransport;
  fingerprint: string;
  resource: string;
  identity: ProviderIdentity;
  error: string | null;
};
const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const forbiddenKeys = new Set([
  "token",
  "access_token",
  "authorization",
  "__proto__",
  "prototype",
  "constructor",
]);

function destinationChat(target: ChannelTarget, chat: string | undefined): string {
  if (target.chat_id === CHANNEL_ANY) {
    if (!chat || chat === CHANNEL_ANY)
      throw new ValidationError("This destination accepts any chat; supply chat_id");
    return chat;
  }
  if (chat && chat !== target.chat_id)
    throw new ForbiddenError("Chat is outside the configured destination");
  return target.chat_id;
}

function inboundSenderKey(message: ChannelInbound) {
  return JSON.stringify([
    message.connection,
    message.chat,
    message.thread,
    message.sender,
    message.from_orc === true,
  ]);
}

const orcStreakKey = (message: ChannelInbound) =>
  JSON.stringify([message.connection, message.chat]);

export class ChannelService {
  async readSlackContext(
    message: ChannelInbound,
    target: ChannelTarget,
    route: ChannelRoute,
    projectId: string | undefined,
    options: SlackContextOptions,
    routedMessage: ChannelInbound,
  ) {
    const live = this.live.get(message.connection);
    if (!live?.transport.readSlackContext) return undefined;
    const senderKey = inboundSenderKey(message);
    const originalSenderKey = inboundSenderKey(routedMessage);
    const epoch = this.turnEpoch.get(senderKey);
    const originalEpoch = this.turnEpoch.get(originalSenderKey);
    const authorized = () => {
      const connection = this.connection(message.connection);
      const recipient = connection.targets.find(
        (candidate) =>
          candidate.inbound &&
          targetAccepts(
            candidate,
            routedMessage.chat,
            routedMessage.thread,
            routedMessage.sender,
            routedMessage.from_orc,
          ),
      );
      if (
        !connection.enabled ||
        (connection.provider !== "slack" && connection.provider !== "slack-user") ||
        this.live.get(message.connection) !== live ||
        recipient?.id !== target.id ||
        recipient.user_ids.includes(message.sender) !== target.user_ids.includes(message.sender) ||
        (projectId !== undefined &&
          recipient.project_ids.length &&
          !recipient.project_ids.includes(projectId)) ||
        !targetAccepts(recipient, message.chat, message.thread, message.sender, message.from_orc)
      )
        return false;
      const selected = routeMessage(connection.routes, routedMessage, new Date(), (candidate) =>
        this.continues?.(candidate, routedMessage, recipient),
      );
      return !!selected && fingerprint(selected) === fingerprint(route);
    };
    if (!authorized()) throw new ForbiddenError("Thread context is no longer authorized");
    const context = await live.transport.readSlackContext(message, options);
    if (
      this.turnEpoch.get(senderKey) !== epoch ||
      this.turnEpoch.get(originalSenderKey) !== originalEpoch
    )
      throw new DOMException("Channel turn stopped", "AbortError");
    if (!authorized()) throw new ForbiddenError("Thread context is no longer authorized");
    return context;
  }

  async downloadAttachments(message: ChannelInbound, target: ChannelTarget): Promise<UploadFile[]> {
    const attachments = message.attachments ?? [];
    if (attachments.length > UPLOAD_MAX_FILES) throw new ValidationError("Attach at most 10 files");
    const authorize = () => {
      const connection = this.connection(message.connection);
      if (
        !connection.enabled ||
        !connection.targets.some(
          (recipient) =>
            recipient.id === target.id &&
            recipient.inbound &&
            targetAccepts(
              recipient,
              message.chat,
              message.thread,
              message.sender,
              message.from_orc,
            ),
        )
      )
        throw new ForbiddenError("Upload sender is no longer authorized");
    };
    const files: UploadFile[] = [];
    let size = 0;
    for (const attachment of attachments) {
      authorize();
      const transport = this.live.get(message.connection)?.transport;
      if (!transport?.downloadFile)
        throw new ValidationError("File downloads are unavailable for this connection");
      const file = await transport.downloadFile(attachment);
      authorize();
      size += file.data.length;
      if (size > UPLOAD_MAX_BYTES)
        throw new ValidationError("Attachments must total at most 20 MB");
      files.push(file);
    }
    return files;
  }
  private readonly owner = randomUUID();
  private readonly live = new Map<string, Live>();
  private readonly errors = new Map<string, string>();
  private status = "";
  private readonly conflicts = new Set<string>();
  private readonly transportFailures = new Map<
    string,
    { code: string; since: number; count: number }
  >();
  private readonly connectionFailures = new Map<string, string>();
  private readonly restarts = new Map<string, { attempts: number; until: number }>();
  private readonly forced = new Set<string>();
  private readonly webhookDrains = new Set<string>();
  private readonly turns = new Map<string, Promise<void>>();
  private readonly orcStreak = new Map<string, number>();
  private readonly turnEpoch = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private readonly pendingThreadRoutes = new Map<string, { count: number; text: string }>();
  private readonly quotas = new Map<string, { until: number; count: number }>();
  private pendingTotal = 0;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private reconciling: Promise<void> | undefined;
  handler: ChannelHandler | undefined;
  control:
    | ((message: ChannelInbound, target: ChannelTarget, claim?: () => boolean) => Promise<boolean>)
    | undefined;
  unmatched: ((message: ChannelInbound, target: ChannelTarget) => Promise<void>) | undefined;
  followup: ((message: ChannelInbound) => boolean) | undefined;
  continues:
    | ((route: ChannelRoute, message: ChannelInbound, target: ChannelTarget) => string | undefined)
    | undefined;

  constructor(
    readonly store: ChannelStore,
    private readonly factory: TransportFactory = createChannelTransport,
    private readonly now = Date.now,
  ) {}

  connections(): ChannelConnection[] {
    return this.store.connections();
  }
  connection(id: string) {
    const c = this.connections().find((v) => v.id === id);
    if (!c) throw new NotFoundError("Channel connection", id);
    return c;
  }
  credentials(connection: ChannelConnection): Record<string, string> {
    return Object.fromEntries(
      Object.entries(connection.credentials).map(([k, v]) => [
        k,
        v.startsWith("env:") ? (process.env[v.slice(4)] ?? "") : decryptSecret(v),
      ]),
    );
  }
  list(project?: string | null): ChannelView[] {
    return this.connections().map((c) => {
      const live = this.live.get(c.id);
      const credentials = Object.fromEntries(
        channelProvider(c.provider).info.credentials.map((field) => {
          const value = c.credentials[field.key];
          return [
            field.key,
            {
              configured: !!value && (!value.startsWith("env:") || !!process.env[value.slice(4)]),
              source: !value ? "missing" : value.startsWith("env:") ? "environment" : "stored",
            },
          ];
        }),
      );
      const error = this.errors.get(c.id) ?? live?.error ?? null;
      return {
        id: c.id,
        name: c.name,
        provider: c.provider,
        enabled: c.enabled,
        revision: c.revision,
        config:
          project === undefined
            ? c.config
            : c.config.read_chats
              ? { read_chats: c.config.read_chats }
              : {},
        credentials,
        identity: live?.identity ?? null,
        status: error ? "error" : !c.enabled ? "disabled" : live ? "ready" : "setup",
        error,
        targets: c.targets.filter(
          (t) =>
            project === undefined ||
            !t.project_ids.length ||
            (!!project && t.project_ids.includes(project)),
        ),
        routes:
          project === undefined
            ? c.routes
            : c.routes.filter((r) => r.action.type === "agent" && r.action.project_id === project),
      } as ChannelView;
    });
  }
  async save(input: unknown): Promise<ChannelView> {
    const parsed = ChannelConnectionSchema.parse(input);
    if (parsed.provider === "github" && parsed.config.repository)
      parsed.config.repository = GitHubChannelRepositorySchema.parse(parsed.config.repository);
    const previous = this.connections().find((c) => c.id === parsed.id);
    if (previous && previous.provider !== parsed.provider)
      throw new ValidationError("A connection's provider cannot change");
    if (parsed.config.read_chats !== undefined)
      parsed.config.read_chats = checkReadChats(
        channelProvider(parsed.provider).reading,
        parsed,
        previous,
      );
    const fields = channelProvider(parsed.provider).info.credentials;
    const keys = fields.map((c) => c.key);
    for (const k of Object.keys(parsed.credentials))
      if (!keys.includes(k)) throw new ValidationError(`Unknown credential field: ${k}`);
    parsed.credentials = {
      ...previous?.credentials,
      ...Object.fromEntries(
        Object.entries(parsed.credentials)
          .filter(([, v]) => v !== "")
          .map(([k, v]) => {
            if (v.startsWith("env:") && !/^env:ORC_[A-Z0-9_]+$/.test(v))
              throw new ValidationError("Use an ORC environment variable reference");
            if (v.startsWith("env:") && !fields.some((f) => f.key === k && `env:${f.env}` === v))
              throw new ValidationError(
                "Use the documented channel credential environment variable",
              );
            return [k, v.startsWith("env:") ? v : encryptSecret(v)];
          }),
      ),
    };
    parsed.credentials = Object.fromEntries(
      Object.entries(parsed.credentials).map(([key, value]) => [
        key,
        value.startsWith("env:") || isEncryptedSecret(value) ? value : encryptSecret(value),
      ]),
    );
    for (const route of parsed.routes)
      if (
        route.action.type === "agent" &&
        !this.store.db.query("SELECT id FROM projects WHERE id=?").get(route.action.project_id)
      )
        throw new ValidationError("Route project does not exist");
      else if (route.action.type === "agent" && route.action.instance_id)
        resolveAssistantSettings(route.action.instance_id);
      else if (
        route.action.type === "job" &&
        !this.store.db.query("SELECT id FROM jobs WHERE id=?").get(route.action.job_id)
      )
        throw new ValidationError("Route job does not exist");
    for (const target of parsed.targets)
      for (const id of target.project_ids)
        if (!this.store.db.query("SELECT id FROM projects WHERE id=?").get(id))
          throw new ValidationError("Target project does not exist");
    this.store.db
      .transaction(() => {
        this.store.saveConnection(parsed);
        new NotificationDeliveryStore(this.store.db).syncDestinations(this.connections());
      })
      .immediate();
    const live = this.live.get(parsed.id);
    if (
      live &&
      (live.error || this.conflicts.has(parsed.id) || this.transportFailures.has(parsed.id))
    )
      this.forced.add(parsed.id);
    this.conflicts.delete(parsed.id);
    this.transportFailures.delete(parsed.id);
    this.restarts.delete(parsed.id);
    this.errors.delete(parsed.id);
    await this.reconcile();
    return this.list().find((c) => c.id === parsed.id) as ChannelView;
  }
  async remove(id: string): Promise<void> {
    this.connection(id);
    this.store.db
      .transaction(() => {
        this.store.deleteConnection(id);
        new NotificationDeliveryStore(this.store.db).removeConnection(id);
      })
      .immediate();
    await this.stopConnection(id);
    this.errors.delete(id);
    this.conflicts.delete(id);
    this.transportFailures.delete(id);
    this.connectionFailures.delete(id);
    this.restarts.delete(id);
    this.forced.delete(id);
    const prefix = `${JSON.stringify([id]).slice(0, -1)},`;
    for (const key of this.quotas.keys()) if (key.startsWith(prefix)) this.quotas.delete(key);
    for (const key of this.turnEpoch.keys()) if (key.startsWith(prefix)) this.turnEpoch.delete(key);
    changes.publish("channels");
    await this.reconcile();
  }
  async verify(id: string) {
    const c = this.connection(id);
    const transport = this.factory(c, this.credentials(c));
    try {
      return await transport.identity();
    } catch (error) {
      if (error instanceof ProviderFailure)
        throw new ProviderFailure(
          error.providerCode,
          error.ambiguous,
          providerFailureMessage(c.provider, error.providerCode),
        );
      throw error;
    }
  }
  async start() {
    this.stopped = false;
    this.timer ??= setInterval(() => {
      for (const [id, live] of this.live) {
        if (!this.store.lease(live.resource, this.owner)) {
          this.conflicts.add(id);
          this.errors.set(
            id,
            "Provider ownership changed. Save the connection after resolving the other owner.",
          );
          void this.stopConnection(id).catch(() => {});
        }
      }
      void this.reconcile().catch(() => {});
    }, 15000);
    this.timer.unref();
    await this.reconcile();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.live.keys()].map((id) => this.stopConnection(id)));
    await this.reconciling;
  }
  private async stopConnection(id: string) {
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    try {
      await live.transport.stop();
    } finally {
      this.store.release(live.resource, this.owner);
    }
  }
  async reconcile(): Promise<void> {
    if (this.reconciling) {
      await this.reconciling;
      return this.reconcile();
    }
    this.reconciling = this.refresh();
    try {
      await this.reconciling;
    } finally {
      this.reconciling = undefined;
    }
    this.publishStatus();
    for (const connection of this.live.keys()) this.drainGitHubInbox(connection);
  }
  private publishStatus() {
    const status = JSON.stringify(this.list().map((c) => [c.id, c.status, c.error, c.identity]));
    if (status === this.status) return;
    this.status = status;
    changes.publish("channels");
  }
  private async refresh() {
    if (this.stopped) return;
    this.store.prune();
    for (const [key, quota] of this.quotas) if (quota.until <= this.now()) this.quotas.delete(key);
    const connections = this.connections();
    for (const [id, live] of this.live) {
      if (this.forced.delete(id)) {
        await this.stopConnection(id);
        continue;
      }
      const failure = this.transportFailures.get(id);
      const restart = this.restarts.get(id);
      if (
        failure &&
        (failure.count >= 5 || this.now() - failure.since >= 60_000) &&
        (!restart || this.now() >= restart.until)
      ) {
        logger.warn("Channel transport restarting", {
          connection: id,
          operation: "listen",
          code: failure.code,
          failures: failure.count,
          attempt: this.backoff(id),
        });
        await this.stopConnection(id);
        continue;
      }
      if (!failure && restart && this.now() >= restart.until) this.restarts.delete(id);
      const current = connections.find((c) => c.id === id);
      let unchanged = false;
      if (current) {
        try {
          unchanged =
            fingerprint([
              current.id,
              current.provider,
              this.credentials(current),
              current.config,
            ]) === live.fingerprint;
        } catch {
          unchanged = false;
        }
      }
      if (
        !current?.enabled ||
        this.conflicts.has(id) ||
        !unchanged ||
        !this.store.lease(live.resource, this.owner)
      )
        await this.stopConnection(id);
    }
    for (const c of connections.filter((c) => c.enabled)) {
      if (this.stopped) return;
      if (this.live.has(c.id) || this.conflicts.has(c.id)) continue;
      const restart = this.restarts.get(c.id);
      if (restart && this.connectionFailures.has(c.id) && this.now() < restart.until) continue;
      try {
        const credentials = this.credentials(c);
        const resource = fingerprint([
          c.provider,
          c.provider === "github"
            ? c.config.repository
            : credentials[channelProvider(c.provider).accountKey],
        ]);
        if ([...this.live.values()].some((live) => live.resource === resource))
          throw new ConflictError("This provider account is already connected");
        if (!this.store.lease(resource, this.owner))
          throw new ConflictError("Another ORC process owns this provider account");
        try {
          const transport = this.factory(c, credentials, {
            loadCursor: () => this.store.cursor(c.id, resource),
            saveCursor: (cursor) => this.store.saveCursor(c.id, resource, cursor),
          });
          const identity = await transport.identity();
          if (this.stopped) {
            await transport.stop();
            this.store.release(resource, this.owner);
            continue;
          }
          this.live.set(c.id, {
            transport,
            fingerprint: fingerprint([c.id, c.provider, credentials, c.config]),
            resource,
            identity,
            error: null,
          });
          await transport.start(
            (message) => {
              void this.receive(message).catch(() => {
                logger.error("Channel inbound processing failed", {
                  connection: c.id,
                  provider: c.provider,
                  operation: "receive",
                  code: "inbound_processing_failed",
                  event: fingerprint(message.message_id).slice(0, 16),
                });
                this.errors.set(
                  c.id,
                  "Inbound processing failed; inspect the originating session.",
                );
              });
            },
            (code) => {
              const live = this.live.get(c.id);
              const previous = this.transportFailures.get(c.id);
              if (code) {
                const safe = safeProviderCode(code);
                if (previous?.code === safe) previous.count++;
                else {
                  this.transportFailures.set(c.id, { code: safe, since: this.now(), count: 1 });
                  logger.warn("Channel transport failed", {
                    connection: c.id,
                    provider: c.provider,
                    operation: "listen",
                    code: safe,
                  });
                }
              } else if (previous) {
                logger.info("Channel transport recovered", {
                  connection: c.id,
                  provider: c.provider,
                  operation: "listen",
                  code: previous.code,
                  failures: previous.count,
                  duration_ms: this.now() - previous.since,
                });
                this.transportFailures.delete(c.id);
              }
              if (live) live.error = code ? providerFailureMessage(c.provider, code) : null;
              if (code.includes("409")) {
                this.conflicts.add(c.id);
                this.errors.set(
                  c.id,
                  "Another Telegram poller owns this bot. Stop that listener, then save the connection to retry.",
                );
              }
              this.publishStatus();
            },
          );
          const previousFailure = this.connectionFailures.get(c.id);
          if (previousFailure) {
            logger.info("Channel connection recovered", {
              connection: c.id,
              provider: c.provider,
              operation: "connect",
              code: previousFailure,
            });
            this.connectionFailures.delete(c.id);
          }
          if (!this.conflicts.has(c.id)) this.errors.delete(c.id);
        } catch (error) {
          await this.stopConnection(c.id);
          this.store.release(resource, this.owner);
          throw error;
        }
      } catch (error) {
        const code =
          error instanceof ProviderFailure
            ? safeProviderCode(error.providerCode)
            : error instanceof ConflictError
              ? "connection_conflict"
              : error instanceof ValidationError
                ? "configuration_invalid"
                : "connection_failed";
        if (this.connectionFailures.get(c.id) !== code)
          logger.warn("Channel connection failed", {
            connection: c.id,
            provider: c.provider,
            operation: "connect",
            code,
          });
        this.connectionFailures.set(c.id, code);
        const pause = this.restarts.get(c.id);
        if (!pause || this.now() >= pause.until) this.backoff(c.id);
        this.errors.set(
          c.id,
          error instanceof ProviderFailure
            ? providerFailureMessage(c.provider, error.providerCode)
            : error instanceof ConflictError || error instanceof ValidationError
              ? error.message
              : "Unable to connect; verify credentials and permissions.",
        );
      }
    }
  }
  private backoff(id: string) {
    const attempts = (this.restarts.get(id)?.attempts ?? 0) + 1;
    this.restarts.set(id, {
      attempts,
      until: this.now() + Math.min(60_000 * 2 ** (attempts - 1), 15 * 60_000),
    });
    return attempts;
  }
  private authorizedTarget(c: ChannelConnection, id: string, project?: string | null) {
    const target = c.targets.find((t) => t.id === id);
    if (
      !target ||
      (project !== undefined &&
        target.project_ids.length &&
        (!project || !target.project_ids.includes(project)))
    )
      throw new ForbiddenError("Channel destination is not allowed in this project");
    return target;
  }
  private payloads(
    c: ChannelConnection,
    target: ChannelTarget,
    chat: string,
    input: Pick<ChannelSend, "message" | "overrides" | "thread_id">,
  ) {
    if (target.thread_id && input.thread_id && target.thread_id !== input.thread_id)
      throw new ForbiddenError("Thread is outside the configured destination");
    const thread = input.thread_id ?? target.thread_id;
    const provider = channelProvider(c.provider);
    const rendered = provider.render(input.message);
    const routing = provider.destination(chat, thread);
    const defaults = c.config.message_defaults;
    if (
      defaults !== undefined &&
      (!defaults || typeof defaults !== "object" || Array.isArray(defaults))
    )
      throw new ValidationError("config.message_defaults must be a native provider JSON object");
    const overrides = { ...((defaults ?? {}) as Record<string, unknown>), ...input.overrides };
    for (const k of Object.keys(overrides))
      if (
        forbiddenKeys.has(k) ||
        k in routing ||
        ["chat_id", "channel", "message_thread_id", "thread_ts", "message_id", "ts"].includes(k)
      )
        throw new ValidationError(`ORC owns credential/routing field: ${k}`);
    // Native content stays intact; delivery options alone preserve common rendering/chunking.
    const nativeContent = ["text", "blocks", "attachments"].some((key) =>
      Object.hasOwn(overrides, key),
    );
    return {
      payloads: (nativeContent
        ? [rendered.payloads.length === 1 ? rendered.payloads[0] : { text: input.message.text }]
        : rendered.payloads
      ).map((p) => {
        const payload = { ...p, ...overrides, ...routing };
        return provider.sign?.(payload) ?? payload;
      }),
      warnings: nativeContent ? [] : rendered.warnings,
    };
  }
  routeProject(route: ChannelRoute): string | undefined {
    if (route.action.type === "agent")
      return route.action.instance_id ? undefined : route.action.project_id;
    if (route.action.type !== "job") return undefined;
    return (
      this.store.db
        .query<{ project_id: string | null }, [string]>("SELECT project_id FROM jobs WHERE id=?")
        .get(route.action.job_id)?.project_id ?? undefined
    );
  }
  async send(
    raw: unknown,
    reply = false,
    stillAllowed?: () => boolean,
  ): Promise<ChannelReceipt & { warnings: string[] }> {
    if (this.stopped) throw new ConflictError("Channel runtime is stopping");
    const input = ChannelSendSchema.parse(raw);
    const c = this.connection(input.connection);
    const target = this.authorizedTarget(c, input.target, input.project_id);
    if (!c.enabled || !target.outbound) throw new ForbiddenError("Outbound messaging is disabled");
    if (target.chat_id === CHANNEL_ANY && !reply)
      throw new ForbiddenError("A destination for any chat only carries replies to its senders");
    const chat = destinationChat(target, input.chat_id);
    const { payloads, warnings } = this.payloads(c, target, chat, input);
    const { receipt, fresh } = this.store.reserve(
      c.id,
      target.id,
      input.project_id ?? null,
      input,
      input.idempotency_key,
      {
        chat_id: chat,
        ...((input.thread_id ?? target.thread_id)
          ? { thread_id: input.thread_id ?? target.thread_id }
          : {}),
      },
    );
    if (!fresh) return { ...receipt, warnings };
    try {
      const transport = this.live.get(c.id)?.transport ?? this.factory(c, this.credentials(c));
      for (const payload of payloads) {
        if (this.stopped) throw new ConflictError("Channel runtime is stopping");
        if (stillAllowed && !stillAllowed())
          throw new ForbiddenError("Channel reply authorization changed");
        const current = this.connection(c.id);
        const permitted = this.authorizedTarget(current, target.id, input.project_id);
        if (
          !current.enabled ||
          !permitted.outbound ||
          permitted.chat_id !== target.chat_id ||
          permitted.thread_id !== target.thread_id
        )
          throw new ForbiddenError("Channel destination or permissions changed during delivery");
        receipt.provider_ids.push(await transport.send(payload));
        this.store.save(receipt);
      }
      receipt.status = "accepted";
    } catch (error) {
      receipt.status = receipt.provider_ids.length
        ? "partial"
        : error instanceof ProviderFailure && !error.ambiguous
          ? "failed"
          : "unknown";
      receipt.error =
        error instanceof ProviderFailure
          ? providerFailureMessage(c.provider, error.providerCode)
          : "Delivery failed; inspect provider status before retrying.";
    }
    this.store.save(receipt);
    return { ...receipt, warnings };
  }
  get(id: string, project?: string | null) {
    const receipt = this.store.get(id);
    this.authorizedTarget(this.connection(receipt.connection), receipt.target, project);
    if (project !== undefined && receipt.project_id !== project)
      throw new ForbiddenError("Receipt belongs to another project");
    return receipt;
  }
  private readingAccess(id: string) {
    const c = this.connection(id);
    if (!c.enabled) throw new ForbiddenError("This channel connection is disabled");
    const saved = channelReadChats(c.config);
    if (!saved.length)
      throw new ForbiddenError(
        `Reading is off for ${c.name}. Turn on Agent reading in Settings > Channels.`,
      );
    const { reading } = channelProvider(c.provider);
    const normalize = (chat: string) => reading.normalizeChat(chat, c);
    const everything = saved.includes(CHANNEL_ANY);
    const chats = [...new Set(saved.flatMap((chat) => normalize(chat) ?? []))];
    const allows = (chat: string) => everything || chats.includes(chat);
    return { everything, chats, normalize, allows };
  }
  async read(id: string, raw: unknown): Promise<ChannelHistory> {
    if (this.stopped) throw new ConflictError("Channel runtime is stopping");
    const input = ChannelReadSchema.parse(raw);
    const c = this.connection(id);
    const time = readingTime();
    try {
      return await (input.query
        ? this.searchMessages(c, input.query, input, time)
        : this.readConversation(c, input, time));
    } catch (error) {
      if (!(error instanceof ProviderFailure)) throw error;
      const { detail } = error;
      const cutOff = error.providerCode === "network_or_timeout" && time.expired();
      const providerCode = cutOff ? "reading_unfinished" : error.providerCode;
      const message =
        channelProvider(c.provider).reading.failureMessage?.(providerCode) ??
        providerFailureMessage(c.provider, providerCode, detail);
      throw new ProviderFailure(
        providerCode,
        false,
        detail.chat ? `${message} Conversation: ${detail.chat}.` : message,
        detail,
      );
    }
  }
  private async searchMessages(
    c: ChannelConnection,
    query: string,
    page: ChannelPage,
    time: ReadingTime,
  ) {
    const { info, reading } = channelProvider(c.provider);
    const { search } = reading;
    if ("unavailable" in search)
      throw new ValidationError(
        `${info.name} connections cannot search messages. ${search.unavailable}`,
      );
    const { everything, chats } = this.readingAccess(c.id);
    const source = { connection: c, credentials: this.credentials(c), timeout: time.timeout };
    const { limit, cursor } = page;
    if (everything)
      return this.onlyReadable(c.id, await search.run(source, { query, limit, cursor }));
    return searchChosen(chats, page, time, async (chat, scoped) => {
      try {
        const found = await search.run(source, { query, chat, ...scoped });
        return this.onlyReadable(c.id, found, chat);
      } catch (error) {
        if (!(error instanceof ProviderFailure)) throw error;
        if (["channel_not_found", "not_in_channel"].includes(error.providerCode)) {
          const reason = providerFailureMessage(c.provider, error.providerCode);
          return { messages: [], next_cursor: null, skipped: [{ chat_id: chat, reason }] };
        }
        error.detail.chat = chat;
        throw error;
      }
    });
  }
  private async readConversation(c: ChannelConnection, input: ChannelRead, time: ReadingTime) {
    const { info, reading } = channelProvider(c.provider);
    const { read } = reading;
    if ("unavailable" in read)
      throw new ValidationError(
        `${info.name} connections cannot read messages. ${read.unavailable}`,
      );
    const access = this.readingAccess(c.id);
    const { link, chat_id = "", thread_id, limit, cursor } = input;
    const wanted = link ? reading.fromLink(link, c) : { chat_id, thread_id };
    if (!wanted) throw new ValidationError(`That link does not work here. ${read.help}`);
    const chat = access.normalize(wanted.chat_id);
    if (!chat)
      throw new ValidationError(
        `This connection cannot read ${wanted.chat_id}. ${reading.chat.help}`,
      );
    if (!access.allows(chat))
      throw new ForbiddenError(
        `Agents may not read ${chat}. Add it to Agent reading in Settings > Channels.`,
      );
    const source = { connection: c, credentials: this.credentials(c), timeout: time.timeout };
    const history = await read.run(source, { ...wanted, chat_id: chat, limit, cursor });
    return this.onlyReadable(c.id, history, chat);
  }
  /** Access is checked again here because settings may change while the provider answers. */
  private onlyReadable(id: string, history: ChannelHistory, only?: string): ChannelHistory {
    const { normalize, allows } = this.readingAccess(id);
    const messages = history.messages.flatMap((message) => {
      const chat = normalize(message.chat_id);
      return chat && allows(chat) && (!only || chat === only)
        ? [{ ...message, chat_id: chat }]
        : [];
    });
    const complete = messages.length === history.messages.length;
    return { messages, next_cursor: complete ? history.next_cursor : null };
  }
  async react(connection: string, chat: string, ts: string, name: string, on: boolean) {
    const c = this.connection(connection);
    const transport = this.live.get(c.id)?.transport;
    if (!c.enabled || !transport?.react) return;
    await transport.react(chat, ts, name, on);
  }

  async edit(
    id: string,
    input: Pick<ChannelSend, "message" | "overrides" | "project_id" | "thread_id">,
  ) {
    const receipt = this.get(id, input.project_id);
    const c = this.connection(receipt.connection);
    const target = this.authorizedTarget(c, receipt.target, input.project_id);
    if (!c.enabled || !target.outbound || receipt.status !== "accepted")
      throw new ConflictError("Message cannot be edited in its current state");
    const destination = receipt.destination;
    if (
      !destination ||
      (target.chat_id !== CHANNEL_ANY && destination.chat_id !== target.chat_id) ||
      (target.thread_id && target.thread_id !== destination.thread_id) ||
      (input.thread_id && input.thread_id !== destination.thread_id)
    )
      throw new ConflictError(
        "Message destination changed; this receipt cannot edit another destination",
      );
    const { payloads } = this.payloads(c, target, destination.chat_id, {
      ...input,
      ...(destination.thread_id ? { thread_id: destination.thread_id } : {}),
    });
    if (payloads.length !== receipt.provider_ids.length)
      throw new ValidationError("Editing must preserve the number of provider message chunks");
    const transport = this.live.get(c.id)?.transport ?? this.factory(c, this.credentials(c));
    let edited = 0;
    try {
      for (const [index, payload] of payloads.entries()) {
        if (this.stopped) throw new ConflictError("Channel runtime is stopping");
        const current = this.connection(c.id);
        const permitted = this.authorizedTarget(current, target.id, input.project_id);
        if (
          !current.enabled ||
          !permitted.outbound ||
          permitted.chat_id !== target.chat_id ||
          permitted.thread_id !== target.thread_id
        )
          throw new ForbiddenError("Channel destination or permissions changed during editing");
        await transport.edit(receipt.provider_ids[index] as string, payload);
        edited++;
      }
    } catch (error) {
      receipt.status = edited
        ? "partial"
        : error instanceof ProviderFailure && !error.ambiguous
          ? "failed"
          : "unknown";
      receipt.error =
        error instanceof ProviderFailure
          ? providerFailureMessage(c.provider, error.providerCode)
          : "Editing interrupted; inspect the provider message before retrying.";
      this.store.save(receipt);
    }
    return receipt;
  }
  async beginPairing(id: string) {
    const c = this.connection(id);
    if (c.provider === "github")
      throw new ValidationError("Add the GitHub account ID as an approved sender instead");
    if (!c.enabled) throw new ValidationError("Enable this connection before pairing");
    const identity = await this.verify(id);
    const pairing = this.store.createPairing(id, c.revision);
    return {
      id: pairing.id,
      expires_at: pairing.expires_at,
      ...channelProvider(c.provider).pairing(identity, pairing.token),
    };
  }
  async confirmPairing(id: string) {
    const pairing = this.store.pairing(id);
    if (!pairing.candidate || pairing.confirmed)
      throw new ConflictError("Pairing is not ready or already confirmed");
    const c = this.connection(pairing.connection);
    if (!c.enabled || c.revision !== pairing.revision)
      throw new ConflictError("Connection changed; start a new pairing");
    const target = {
      id: "me",
      name: pairing.candidate.name,
      chat_id: pairing.candidate.chat_id,
      user_ids: [pairing.candidate.user_id],
      project_ids: [],
      inbound: false,
      outbound: true,
      attention: false,
    };
    this.store.db.transaction(() => {
      this.store.confirm(id);
      this.store.saveConnection({
        ...c,
        targets: [...c.targets.filter((t) => t.id !== "me"), target],
      });
    })();
    await this.reconcile();
    return target;
  }
  receiveGitHubWebhook(
    id: string,
    event: string,
    signature: string | undefined,
    body: Uint8Array,
  ): { status: 202 | 400 | 401 | 404 | 503; accepted: boolean } {
    const connection = this.connections().find((channel) => channel.id === id);
    if (
      !connection?.enabled ||
      connection.provider !== "github" ||
      connection.config.transport !== "webhook"
    )
      return { status: 404, accepted: false };
    const secret = this.credentials(connection).webhook_secret;
    if (!secret || !githubWebhookSignature(body, signature, secret))
      return { status: 401, accepted: false };
    if (!githubWebhookEvents.includes(event)) return { status: 202, accepted: false };
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return { status: 400, accepted: false };
    }
    const live = this.live.get(id);
    if (this.stopped || !this.handler || !live || live.error)
      return { status: 503, accepted: false };
    const message = githubChannelComment(
      event,
      payload,
      id,
      String(connection.config.repository),
      live.identity,
    );
    if (
      !message ||
      !connection.targets.some(
        (target) =>
          target.inbound && targetAccepts(target, message.chat, message.thread, message.sender),
      )
    )
      return { status: 202, accepted: false };
    const queued = this.store.queueWebhookComment(message);
    if (queued === "full") return { status: 503, accepted: false };
    this.drainGitHubInbox(id);
    return { status: 202, accepted: queued === "queued" };
  }

  acceptsGitHubIdentity(connection: ChannelConnection, message: ChannelInbound): boolean {
    return (
      connection.provider !== "github" ||
      (connection.config.repository === message.chat &&
        this.live.get(connection.id)?.identity.id === message.sender)
    );
  }

  rememberGitHubRetry(
    id: string,
    route: ChannelRoute,
    message: ChannelInbound,
    target: ChannelTarget,
    projectId: string,
  ): boolean {
    if (
      !message.origin ||
      route.action.type !== "agent" ||
      route.action.project_id !== projectId ||
      !target.user_ids.includes(message.sender) ||
      this.connection(message.connection).provider !== "github"
    )
      return false;
    this.store.rememberRetry(id, {
      ...message,
      retry: {
        route_id: route.id,
        target_id: target.id,
        project_id: projectId,
        revision: this.connection(message.connection).revision,
      },
    });
    changes.publish("channels");
    return true;
  }

  githubRetries(connectionId: string): ChannelRetryView[] {
    if (this.connection(connectionId).provider !== "github") return [];
    return this.store.retries(connectionId).flatMap(({ id, message, created_at }) =>
      message.origin
        ? [
            {
              id,
              comment_url: message.origin.url,
              preview: message.text.slice(0, 180),
              created_at,
            },
          ]
        : [],
    );
  }

  retryGitHubComment(connectionId: string, id: string): void {
    const connection = this.connection(connectionId);
    const saved = this.store.retries(connectionId, id)[0];
    if (!saved) throw new NotFoundError("Retry", id);
    const live = this.live.get(connectionId);
    if (
      this.stopped ||
      !this.handler ||
      !connection.enabled ||
      connection.provider !== "github" ||
      !live ||
      live.error
    )
      throw new ConflictError("GitHub must be connected before retrying");
    const { message } = saved;
    const validated = { ...message, is_followup: this.followup?.(message) ?? false };
    const target = connection.targets.find(
      (t) => t.inbound && targetAccepts(t, message.chat, message.thread, message.sender),
    );
    if (
      live.identity.id !== message.sender ||
      connection.config.repository !== message.chat ||
      !target ||
      !this.validRetry(validated, target, routeMessage(connection.routes, validated))
    )
      throw new ForbiddenError("The original GitHub recipient or rule is no longer allowed");
    const queued = this.store.queueRetry(connectionId, id);
    if (queued === "missing")
      throw new ConflictError("This comment has already been queued for retry");
    if (queued === "full")
      throw new ConflictError("GitHub inbox is full. Try again after pending comments finish.");
    this.drainGitHubInbox(connectionId);
    changes.publish("channels");
  }

  private validRetry(
    message: ChannelInbound,
    target: ChannelTarget,
    route: ChannelRoute | undefined,
  ): boolean {
    const retry = message.retry;
    return (
      !!retry &&
      retry.revision === this.connection(message.connection).revision &&
      target.id === retry.target_id &&
      target.outbound &&
      target.user_ids.includes(message.sender) &&
      route?.id === retry.route_id &&
      route.action.type === "agent" &&
      route.action.project_id === retry.project_id &&
      (!target.project_ids.length || target.project_ids.includes(retry.project_id))
    );
  }

  private drainGitHubInbox(id: string): void {
    if (this.stopped || !this.handler) return;
    const connection = this.connections().find((channel) => channel.id === id);
    const live = this.live.get(id);
    if (!connection?.enabled || connection.provider !== "github" || !live || live.error) return;
    for (const message of this.store.pendingWebhookComments(id)) {
      const key = JSON.stringify([id, message.message_id]);
      if (this.webhookDrains.has(key)) continue;
      this.webhookDrains.add(key);
      setTimeout(() => {
        if (this.stopped || this.live.get(id) !== live) {
          this.webhookDrains.delete(key);
          return;
        }
        const dispatch =
          (message.retry || connection.config.transport === "webhook") &&
          message.chat === connection.config.repository &&
          message.sender === live.identity.id;
        void (dispatch ? this.receive(message, true) : Promise.resolve())
          .then((result) => {
            if (result !== "busy") {
              this.store.claim(id, message.message_id);
              this.store.finishWebhookComment(id, message.message_id);
            }
          })
          .catch(() => {
            logger.error("GitHub webhook comment failed", {
              connection: id,
              event: message.message_id,
            });
          })
          .finally(() => this.webhookDrains.delete(key));
      }, 0).unref();
    }
  }

  /** ORCs answer each other only by name, and only a few times until a person writes again. */
  private admitsTurn(message: ChannelInbound): boolean {
    const key = orcStreakKey(message);
    if (!message.from_orc) {
      if (message.kind === "message") this.orcStreak.delete(key);
      return true;
    }
    if (message.is_direct || !message.is_mention) return false;
    if ((this.orcStreak.get(key) ?? 0) >= ORC_STREAK_MAX) {
      logger.info("Stopped answering other ORCs until a person writes", {
        connection: message.connection,
        chat: message.chat,
      });
      return false;
    }
    return true;
  }

  async receive(message: ChannelInbound, durable = false): Promise<undefined | "busy"> {
    const c = this.connection(message.connection);
    if (!c.enabled || !this.acceptsGitHubIdentity(c, message)) return;
    const system = message.event === "system";
    const pairing =
      !system &&
      !message.from_orc &&
      message.kind === "message" &&
      message.is_direct &&
      message.text.match(/^(?:\/start(?:@\w+)? orc_|orc-pair )([A-Za-z0-9_-]{32})$/);
    if (pairing) {
      this.store.offerPairing(c.id, pairing[1] as string, {
        chat_id: message.chat,
        user_id: message.sender,
        name: message.sender,
      });
      return;
    }
    const target = c.targets.find(
      (t) =>
        t.inbound &&
        targetAccepts(t, message.chat, message.thread, message.sender, message.from_orc),
    );
    if (!target || !message.message_id) return;
    const claim = () => this.store.claim(c.id, message.message_id);
    if (durable ? this.store.claimed(c.id, message.message_id) : !claim()) return;
    if (!system && !this.admitsTurn(message)) return;
    message.is_followup = !system && !message.from_orc && !!this.followup?.(message);
    const conversation = inboundSenderKey(message);
    const epoch = this.turnEpoch.get(conversation) ?? 0;
    if (
      !system &&
      !message.from_orc &&
      !message.retry &&
      (await this.control?.(message, target, durable ? claim : undefined))
    )
      return;
    if (epoch !== (this.turnEpoch.get(conversation) ?? 0)) return;
    const routedAt = new Date();
    const shared = message.thread ?? message.root;
    const threadKey = shared && JSON.stringify([c.id, message.chat, shared]);
    const pendingRouteKey = (candidate: ChannelRoute, recipient: ChannelTarget) =>
      JSON.stringify([
        threadKey,
        fingerprint(candidate),
        !message.from_orc && recipient.user_ids.includes(message.sender) ? null : message.sender,
      ]);
    const selectRoute = (connection: ChannelConnection, recipient: ChannelTarget, queued = false) =>
      routeMessage(
        connection.routes,
        message,
        routedAt,
        (candidate) =>
          this.continues?.(candidate, message, recipient) ??
          (queued &&
          message.thread &&
          message.kind === "message" &&
          !message.event &&
          !message.retry
            ? this.pendingThreadRoutes.get(pendingRouteKey(candidate, recipient))?.text
            : undefined),
      );
    if (!system && !message.from_orc && message.thread && threadKey && this.turns.has(threadKey))
      message.is_followup = true;
    const route = selectRoute(c, target, true);
    if (message.retry && !this.validRetry(message, target, route)) return;
    if (!route) {
      const called = message.is_direct || message.is_mention || message.is_followup;
      if (called && !system && !message.from_orc && message.kind === "message")
        await this.unmatched?.(message, target);
      return;
    }
    const project = this.routeProject(route);
    if (
      route.action.type === "ignore" ||
      (project && target.project_ids.length && !target.project_ids.includes(project))
    )
      return;
    const threadTurn =
      route.action.type === "agent" &&
      route.action.session !== "message" &&
      (message.thread || route.action.session === "thread") &&
      threadKey;
    const key = threadTurn || conversation;
    const quotaKey = JSON.stringify([c.id, message.chat, message.sender]);
    let quota = this.quotas.get(quotaKey);
    const now = this.now();
    if (!quota || quota.until <= now) {
      quota = { until: now + 60000, count: 0 };
      this.quotas.set(quotaKey, quota);
    }
    if (
      quota.count >= 30 ||
      (this.pending.get(key) ?? 0) >= 10 ||
      this.pendingTotal >= 50 ||
      message.text.length > 100000
    ) {
      if (durable) return "busy";
      this.errors.set(
        c.id,
        "Inbound rate or queue limit reached. Wait before sending more messages.",
      );
      return;
    }
    quota.count++;
    if (message.from_orc) {
      const streakKey = orcStreakKey(message);
      this.orcStreak.set(streakKey, (this.orcStreak.get(streakKey) ?? 0) + 1);
    }
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    const affinity = threadTurn && pendingRouteKey(route, target);
    if (affinity) {
      const pending = this.pendingThreadRoutes.get(affinity);
      this.pendingThreadRoutes.set(affinity, {
        count: (pending?.count ?? 0) + 1,
        text: pending?.text ?? message.text,
      });
    }
    this.pendingTotal++;
    const previous = this.turns.get(key) ?? Promise.resolve();
    let deferred = false;
    const next = previous
      .catch(() => {})
      .then(async () => {
        if (durable && (this.stopped || !this.handler)) {
          deferred = true;
          return;
        }
        const current = this.connections().find((channel) => channel.id === c.id);
        if (!current) return;
        const recipient = current.targets.find(
          (t) =>
            t.inbound &&
            targetAccepts(t, message.chat, message.thread, message.sender, message.from_orc),
        );
        message.is_followup = !system && !message.from_orc && !!this.followup?.(message);
        const selected = recipient && selectRoute(current, recipient);
        const selectedProject = selected && this.routeProject(selected);
        if (
          this.stopped ||
          epoch !== (this.turnEpoch.get(conversation) ?? 0) ||
          !current.enabled ||
          !this.acceptsGitHubIdentity(current, message) ||
          recipient?.id !== target.id ||
          current.revision !== c.revision ||
          !selected?.enabled ||
          fingerprint(selected) !== fingerprint(route) ||
          (message.retry && !this.validRetry(message, recipient, selected)) ||
          (selectedProject &&
            recipient.project_ids.length &&
            !recipient.project_ids.includes(selectedProject))
        )
          return;
        if (durable && !claim()) return;
        await this.handler?.(selected, message, recipient);
      });
    this.turns.set(key, next);
    try {
      await next;
    } finally {
      this.pendingTotal--;
      const count = (this.pending.get(key) ?? 1) - 1;
      if (count) this.pending.set(key, count);
      else this.pending.delete(key);
      if (affinity) {
        const pending = this.pendingThreadRoutes.get(affinity);
        if (pending && pending.count > 1) pending.count--;
        else this.pendingThreadRoutes.delete(affinity);
      }
      if (this.turns.get(key) === next) this.turns.delete(key);
    }
    if (deferred) return "busy";
  }
  cancelPending(message: ChannelInbound): void {
    const key = inboundSenderKey(message);
    this.turnEpoch.set(key, (this.turnEpoch.get(key) ?? 0) + 1);
  }
}

let service: ChannelService | undefined;
export function getChannelService() {
  service ??= new ChannelService(new ChannelStore(getSqlite()));
  return service;
}
