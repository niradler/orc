import type {
  ChannelConnection,
  ChannelHistory,
  ChannelInbound,
  ChannelMessage,
  ChannelProviderInfo,
  ChannelRead,
  ChannelReadingInfo,
} from "@orcai/core/channels";
import { OrcError, ValidationError } from "@orcai/core/errors";
import { UPLOAD_MAX_BYTES, type UploadFile } from "@orcai/core/session-file-types";

export type NativePayload = Record<string, unknown>;
export type ProviderIdentity = { id: string; name: string };
export type ChannelAttachment = NonNullable<ChannelInbound["attachments"]>[number];
export type ChannelButton = { label: string; value: string };
export type RenderedMessage = { payloads: NativePayload[]; warnings: string[] };
export type SlackContextOptions = {
  authors?: readonly string[] | undefined;
  after?: string | undefined;
  bootstrap?: boolean | undefined;
  parentOnly?: boolean | undefined;
  seen?: ReadonlySet<string> | undefined;
};
export type SlackContext = {
  destination?: string | undefined;
  parent?: string | undefined;
  history?: string | undefined;
  through?: string | undefined;
};
export type ChannelConversation = {
  chat_id: string;
  thread_id?: string | undefined;
  /** First message wanted inside the thread, when a link names one. */
  from_id?: string | undefined;
};
export type ChannelPage = Pick<ChannelRead, "limit" | "cursor">;
export type ReadingSource = {
  connection: ChannelConnection;
  credentials: Record<string, string>;
  /** Milliseconds the next request may take. Throws once the whole call is out of time. */
  timeout(): number;
};
type ReadingOperation<Input> =
  | {
      help: string;
      /** Each message's chat_id must name where the provider says it came from. */
      run(source: ReadingSource, input: Input & ChannelPage): Promise<ChannelHistory>;
    }
  | { unavailable: string };
export type ChannelReading = {
  chat: { label: string; placeholder: string; help: string; everything: string };
  /** The canonical ID, or null when this connection can never read that conversation. */
  normalizeChat(chat: string, connection: ChannelConnection): string | null;
  fromLink(link: string, connection: ChannelConnection): ChannelConversation | null;
  read: ReadingOperation<ChannelConversation>;
  /** With `chat`, results and next_cursor must depend on that conversation only. Fail instead of returning a short page. */
  search: ReadingOperation<{ query: string; chat?: string | undefined }>;
  failureMessage?(code: string): string | undefined;
};
export type ChannelTransport = {
  readSlackContext?(message: ChannelInbound, options: SlackContextOptions): Promise<SlackContext>;
  downloadFile?(file: ChannelAttachment): Promise<UploadFile>;
  identity(): Promise<ProviderIdentity>;
  send(payload: NativePayload): Promise<string>;
  edit(id: string, payload: NativePayload): Promise<void>;
  react?(chat: string, ts: string, name: string, on: boolean): Promise<void>;
  start(receive: (message: ChannelInbound) => void, failed: (code: string) => void): Promise<void>;
  stop(): Promise<void>;
};
export type TransportState = { loadCursor(): string | undefined; saveCursor(cursor: string): void };
export type TransportFactory = (
  connection: ChannelConnection,
  credentials: Record<string, string>,
  state?: TransportState,
) => ChannelTransport;

export type ChannelProvider = {
  info: Omit<ChannelProviderInfo, "reading">;
  reading: ChannelReading;
  accountKey: string;
  replyControls: boolean;
  manifest?: Record<string, unknown>;
  transport: TransportFactory;
  render(message: ChannelMessage): RenderedMessage;
  sign?(payload: NativePayload): NativePayload;
  destination(chat: string, thread?: string): NativePayload;
  controls(text: string, format: ChannelMessage["format"], rows: ChannelButton[][]): NativePayload;
  pairing(identity: ProviderIdentity, token: string): { url: string; message: string };
};

export function readingInfo({ chat, read, search }: ChannelReading): ChannelReadingInfo {
  const support = (operation: { help: string } | { unavailable: string }) =>
    "unavailable" in operation
      ? { available: false, note: operation.unavailable }
      : { available: true, note: operation.help };
  return {
    chat_label: chat.label,
    chat_placeholder: chat.placeholder,
    chat_help: chat.help,
    everything: chat.everything,
    read: support(read),
    search: support(search),
  };
}

export type FailureDetail = {
  retryAfter?: number | undefined;
  scope?: string | undefined;
  chat?: string | undefined;
};

export class ProviderFailure extends OrcError {
  constructor(
    readonly providerCode: string,
    readonly ambiguous = false,
    message = `Channel provider: ${providerCode}`,
    readonly detail: FailureDetail = {},
  ) {
    super(message, "CHANNEL_PROVIDER_ERROR", 502);
  }
}

const knownCodes = new Set([
  "rate_limited",
  "invalid_response",
  "network_or_timeout",
  "webhook_already_owned",
  "invalid_socket_url",
  "socket_connect_timeout",
  "socket_connect_failed",
  "socket_disconnected",
  "socket_error",
  "socket_reconnect_failed",
  "invalid_socket_event",
  "polling_failed",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "account_inactive",
  "missing_scope",
  "channel_not_found",
  "not_in_channel",
  "restricted_action",
  "session_expired",
  "workspace_mismatch",
  "read_failed",
  "conversation_moved",
  "reading_unfinished",
  "thread_not_found",
  "invalid_cursor",
  "invalid_file_path",
  "file_download_failed",
]);
export function safeProviderCode(value: string): string {
  const raw = value.replace(/^Channel provider: /, "");
  const code = raw.split(":")[0] ?? raw;
  if (/^http_[1-5][0-9]{2}_code_[0-9]{1,3}$/.test(code)) return code;
  return knownCodes.has(code) ? code : "provider_failure";
}

const providerLabels: Record<string, string> = {
  telegram: "Telegram",
  slack: "Slack",
  "slack-user": "Slack",
  github: "GitHub",
};

export function retryAfterSeconds(headers: Headers): number | undefined {
  const seconds = Number(headers.get("retry-after") || Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined;
}

export function providerFailureMessage(
  provider: string,
  value: string,
  detail: FailureDetail = {},
): string {
  const code = safeProviderCode(value);
  const label = providerLabels[provider] ?? "The provider";
  if (code === "rate_limited")
    return `${label} is rate limiting requests. Try again ${detail.retryAfter === undefined ? "shortly" : `in ${detail.retryAfter} seconds`}.`;
  if (code === "missing_scope" && detail.scope)
    return `${label} needs a permission this connection does not have: ${detail.scope}. Add it, then save the connection again.`;
  if (code === "network_or_timeout")
    return `Could not reach ${label}. Check the network and try again.`;
  if (code === "reading_unfinished")
    return `ORC stopped before ${label} finished, so nothing was returned. Narrow the search with more words or dates, or ask for fewer messages.`;
  if (code === "invalid_response")
    return `${label} returned an unexpected response. Try again or check the credentials.`;
  if (provider === "telegram") {
    if (code === "http_401_code_401" || code === "http_404_code_404")
      return "Telegram rejected the bot token. Check the token from @BotFather and save the connection again.";
    if (code === "http_409_code_409")
      return "Another Telegram poller owns this bot. Stop that listener, then save the connection to retry.";
    if (code === "webhook_already_owned")
      return "Telegram already has a webhook for this bot. Remove the webhook, then save the connection to retry.";
    if (code === "polling_failed") return "Telegram polling failed. ORC will retry automatically.";
    return "Telegram rejected the request. Check the bot token and try again.";
  }
  if (provider === "github") {
    if (code === "http_401_code_0")
      return "GitHub rejected the token. Check that it is valid and has not expired.";
    if (code === "http_403_code_0")
      return "GitHub denied the request. Check that the token can manage webhooks and comments for this repository.";
    if (code === "http_404_code_0")
      return "GitHub could not find the repository with this token. Check the repository name and token access.";
    if (code === "http_422_code_0")
      return "GitHub rejected the webhook setup. Check the repository and token permissions.";
    if (code === "invalid_socket_url" || code.startsWith("socket_"))
      return "The GitHub relay connection failed. Check the connection settings, then save to retry.";
    return "GitHub rejected the request. Check the token and repository permissions.";
  }
  if (provider === "slack-user") {
    if (
      [
        "invalid_auth",
        "not_authed",
        "token_revoked",
        "account_inactive",
        "session_expired",
      ].includes(code)
    )
      return "Slack rejected this user session. Paste a fresh token and cookie, then save the connection.";
    if (code === "missing_scope") return "This Slack user session lacks the required permissions.";
    if (code === "channel_not_found")
      return "Slack could not find that channel. Check the destination and try again.";
    if (code === "not_in_channel")
      return "The Slack user session is not in that channel. Check the destination and try again.";
    if (code === "restricted_action") return "Slack blocked this action for this user session.";
    if (code === "read_failed")
      return "Slack could not read the conversation history. Check the session token and cookie.";
    if (code === "thread_not_found") return "Slack could not find that thread.";
    if (code === "invalid_cursor") return "That page has expired. Start reading again without it.";
    if (code === "invalid_socket_url" || code.startsWith("socket_"))
      return "Slack Socket Mode disconnected. Check the session and settings; ORC will retry.";
    return "Slack rejected this user session. Paste a fresh token and cookie, then save the connection.";
  }
  if (["invalid_auth", "not_authed", "token_revoked", "account_inactive"].includes(code))
    return "Slack rejected the bot token. Check the bot token and save the connection again.";
  if (code === "missing_scope")
    return "Slack rejected the app permissions. Update the app scopes and reinstall the app.";
  if (code === "channel_not_found")
    return "Slack could not find that channel. Check the destination and try again.";
  if (code === "not_in_channel")
    return "The ORC app is not in that Slack channel. Add it, then try again.";
  if (code === "restricted_action") return "Slack blocked this action for the ORC app.";
  if (code === "workspace_mismatch")
    return "The Slack bot and app tokens belong to different workspaces. Use tokens from the same workspace.";
  if (code === "read_failed")
    return "Slack could not read the conversation history. Check the app permissions.";
  if (code === "thread_not_found") return "Slack could not find that thread.";
  if (code === "invalid_cursor") return "That page has expired. Start reading again without it.";
  if (code === "invalid_socket_url" || code.startsWith("socket_"))
    return "Slack Socket Mode could not connect. Check the app token and Socket Mode settings, then save the connection to retry.";
  return "Slack rejected the request. Check the bot and app tokens and the app permissions.";
}

export async function postJson(
  url: string,
  headers: Record<string, string>,
  payload: NativePayload,
  signal?: AbortSignal,
  retry = 0,
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(payload),
      signal: signal ?? AbortSignal.timeout(15000),
      redirect: "error",
    });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (response.status === 429 || Number(body.error_code) === 429) {
      const parameters = body.parameters as { retry_after?: number } | undefined;
      const seconds = Number(response.headers.get("retry-after") ?? parameters?.retry_after ?? 1);
      if (retry < 2 && Number.isFinite(seconds) && seconds >= 0 && seconds <= 30) {
        await Bun.sleep(Math.max(250, seconds * 1000));
        return postJson(url, headers, payload, signal, retry + 1);
      }
      throw new ProviderFailure("rate_limited");
    }
    if (response.ok && !Object.hasOwn(body, "ok"))
      throw new ProviderFailure("invalid_response", true);
    return { status: response.status, body };
  } catch (error) {
    if (error instanceof ProviderFailure) throw error;
    throw new ProviderFailure("network_or_timeout", true);
  }
}

export async function downloadBounded(
  url: string,
  headers: Record<string, string>,
  file: ChannelAttachment,
  label: string,
): Promise<UploadFile> {
  const tooLarge = () => new ValidationError(`${label} files must be at most 20 MB`);
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(60_000),
      redirect: "error",
    });
    if (!response.ok || !response.body) throw new ProviderFailure("file_download_failed");
    if (Number(response.headers.get("content-length")) > UPLOAD_MAX_BYTES) throw tooLarge();
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > UPLOAD_MAX_BYTES) throw tooLarge();
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const data = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.length;
    }
    return {
      name: file.name,
      mimeType: file.mimeType,
      data,
      ...(file.description ? { description: file.description } : {}),
    };
  } catch (error) {
    if (error instanceof ValidationError || error instanceof ProviderFailure) throw error;
    throw new ProviderFailure("file_download_failed");
  }
}
