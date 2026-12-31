import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type {
  ChatBackgroundTask,
  ChatLostBackgroundWorkItem,
  ChatQuestion,
  ChatSubagentPayload,
  CompactionContext,
} from "@orcai/core/chat";
import type { ChatAgentOptions } from "@orcai/core/chat-options";
import type { AgentCapabilities } from "@orcai/core/types";
import type { OrcMcpMode } from "./orc-mcp.js";
import type { RuleGap, SessionRuleGuard } from "./rules.js";

export class NativeSessionUnavailableError extends Error {}

export type AgentBackendName = "claude" | "acpx" | "a2a" | (string & {});

export type SessionOpts = {
  /** Frozen workflow assignments cannot silently change providers on a preflight error. */
  requireSelectedBackend?: boolean | undefined;
  providerId?: string | undefined;
  contextCompactionTokens?: number | undefined;
  providerExecutable?: string | undefined;
  providerTextRedactor?:
    | (() => { push: (text: string) => string; flush: () => string })
    | undefined;
  chatAgentOptions?: ChatAgentOptions | undefined;
  interactive?: boolean | undefined;
  attentionContext?: { chatThreadId: string; sessionTitle: string } | undefined;
  humanRequestContext?:
    | {
        projectId: string;
        notify: ("telegram" | "slack" | "slack-user")[];
        webBaseUrl?: string | undefined;
        channel?: {
          connection: string;
          target: string;
          chat_id: string;
          thread_id?: string;
          sender_id: string;
        };
      }
    | undefined;
  ruleBuiltinActions?: boolean;
  /** Undefined follows the currently selected host; null explicitly means local. */
  executionHost?: string | null | undefined;
  ruleGuard?: SessionRuleGuard;
  isolation?: "team" | undefined;
  /** Set when a protected workspace cannot be enforced by this backend. */
  ruleGap?: RuleGap;
  env?: Record<string, string> | undefined;
  redactOutput?: ((text: string) => string) | undefined;
  cwd: string;
  model?: string | undefined;
  runtimeSessionId?: string | undefined;
  /**
   * Fork this native session instead of starting or resuming one. The backend
   * returns a session whose first turn continues the source conversation under
   * a new native identity; the identity may only be known after that turn.
   */
  forkSourceRuntimeId?: string | undefined;
  autoApprove?: boolean | undefined;
  acpxAgent?: string | undefined;
  acpAgent?: string | undefined;
  /**
   * Grace period before a pending OpenCode `question` tool call that no ACP
   * elicitation joined fails the turn instead of waiting forever (#512).
   * Production uses the 30s default; tests inject a short window.
   */
  acpQuestionSurfaceMs?: number | undefined;
  acpxNativeSessionId?: string | undefined;
  a2aUrl?: string | undefined;
  agentApiUrl?: string | undefined;
  permissionMode?: LivePermissionMode | undefined;
  systemPromptAppend?: string | undefined;
  /**
   * True when a previous turn confirmed the agent received the append in a
   * prompt-riding session's history. Those sessions skip it; system-slot
   * sessions ignore the flag and re-apply the append on every turn.
   */
  systemPromptDelivered?: boolean | undefined;
  agentProfile?: string | undefined;
  startupProjectId?: string | undefined;
  toolAllowlist?: string[] | undefined;
  /** Claude normally pre-approves profile tools. Restrict only availability for user-selected chat tools. */
  toolAllowlistPolicy?: "restrict" | "preapprove" | undefined;
  /**
   * The caller accepts a session without its tool whitelist when the backend cannot enforce
   * one: the whitelist is dropped instead of refusing the session. A KB digest sets this —
   * any backend is a valid choice and the caller warns that the run had no whitelist.
   */
  toolAllowlistOptional?: boolean | undefined;
  mcpAlwaysLoad?: boolean | undefined;
  /** Explicit ORC connection for chat. Undefined preserves the backend default. */
  orcMcp?: boolean | undefined;
  isolatedTools?: SdkMcpToolDefinition[] | undefined;
  /** Readable project selected for this conversation's injected ORC connection. */
  orcMcpProject?: string | undefined;
  /** Trusted ORC conversation/live-session ID; binds preview discovery and invocation. */
  orcPreviewSessionId?: string | undefined;
  /** Tool surface of that connection; `meta` serves three search/describe/invoke tools. */
  orcMcpMode?: OrcMcpMode | undefined;
  /** Keep the underlying streaming session process alive across turns when supported. */
  resident?: boolean | undefined;
};

export type ImageAttachment = {
  data: Uint8Array;
  mimeType: string;
};

export type PermissionResult = "approved" | "denied" | "session";

export type AgentPlanStatus = "pending" | "in_progress" | "completed" | "failed";
export type AgentPlanEntry = { id: string; status: AgentPlanStatus; content: string };

export type PromptCacheObservation = {
  readTokens: number;
  writtenTokens: number;
  inputTokens: number;
  cacheableTokens: number;
  expiresNoEarlierThan?: number;
};

export type AgentGoalUpdate = {
  status: "active" | "complete" | "blocked" | "limited" | "paused" | "unavailable";
  reason?: string;
};

export type AgentEvent =
  | { type: "capabilities"; data: AgentCapabilities }
  | { type: "question_request"; data: ChatQuestion }
  | { type: "request_resolved"; data: { requestId: string } }
  | { type: "text"; data: string }
  | { type: "thinking"; data: string }
  | { type: "plan"; data: { id: string; title?: string; entries: AgentPlanEntry[] } }
  | { type: "subagent"; data: ChatSubagentPayload }
  | { type: "background_task"; data: ChatBackgroundTask }
  | { type: "goal"; data: AgentGoalUpdate }
  | { type: "model"; data: string }
  | { type: "tool_use"; data: { id: string; name: string; input: string } }
  | {
      type: "tool_result";
      data: { toolUseId: string; content: string; isError: boolean };
    }
  | {
      type: "permission_request";
      data: {
        requestId: string;
        tool: string;
        command: string;
        input?: Record<string, unknown>;
        cwd?: string;
        allowSession?: boolean;
        grant?: string;
      };
    }
  | {
      type: "result";
      data: {
        runtimeSessionId?: string | undefined;
        /**
         * False when the backend deliberately left no resumable native session
         * (e.g. Pi only persists a session once its transcript has a message).
         * The turn still completed; the next send starts a fresh native session.
         */
        resumable?: boolean | undefined;
        /** The folder the backend actually resumed in, when it differs from the request. */
        cwd?: string | undefined;
        model?: string | undefined;
        usage?: unknown;
        promptCache?: PromptCacheObservation;
        compacted?: boolean;
        compactionContext?: CompactionContext;
        compactionCacheReadTokens?: number;
        contextWindow?: number | undefined;
        durationMs?: number | undefined;
        outcome?: "completed" | "stopped" | "failed" | "interrupted" | undefined;
      };
    }
  | { type: "error"; data: string; nativeSessionUnavailable?: true }
  | { type: "system_status"; data: string };

export type AgentUnexpectedExit = {
  code: number | null;
  signal: string | null;
  stderr: string;
  lostBackgroundWork: ChatLostBackgroundWorkItem[];
};

export type LivePermissionMode = "default" | "plan" | "acceptEdits" | "auto" | "bypassPermissions";

/** Approval prompts for file edits that `acceptEdits` answers itself. */
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "file changes"]);

export const isSpeakTool = (tool: string) =>
  /^(mcp__)?orc(_runtime_[\w-]+)?_{1,2}speak$/.test(tool);

export function permissionModeAllows(mode: LivePermissionMode | undefined, tool: string): boolean {
  return (
    isSpeakTool(tool) ||
    mode === "bypassPermissions" ||
    (mode === "acceptEdits" && EDIT_TOOLS.has(tool))
  );
}

export interface AgentSession {
  readonly id: string;
  readonly capabilities?: AgentCapabilities | undefined;
  /**
   * True when this session has no system slot and delivers `systemPromptAppend`
   * in the first prompt that reaches the agent, which keeps it in its history.
   * Callers track delivery for these sessions and stop offering the append once
   * a turn confirms it; system-slot sessions re-apply it on every turn.
   */
  readonly systemPromptOnce?: boolean | undefined;
  /**
   * True when this session re-applies `systemPromptAppend` in a system slot on
   * every turn (it never enters the conversation history). Callers keep offering
   * it each turn. Mutually exclusive with `systemPromptOnce`; a session declaring
   * neither ignores the append, so the caller must deliver it in the prompt.
   */
  readonly systemPromptSlot?: boolean | undefined;
  interrupt?(): Promise<void>;
  steer?(prompt: string): Promise<void>;
  /** Applies the provider's own goal from the next `send`; `null` clears it. */
  setGoal?(objective: string | null): void;
  /** Native identity may be known before a turn completes, including on cancellation. */
  getRuntimeSessionId?(): string | undefined;
  send(prompt: string, images?: ImageAttachment[]): Promise<void>;
  respondPermission(requestId: string, result: PermissionResult, feedback?: string): void;
  respondQuestion?(requestId: string, answers: Record<string, string[]>): void | Promise<void>;
  /**
   * Loosen approvals for the rest of a running turn: prompts the new mode would not ask
   * for, including ones already pending, are approved. Tightening takes effect next turn.
   */
  setPermissionMode?(mode: LivePermissionMode): void;
  setModel?(model: string): Promise<void>;
  readonly reusable?: boolean | undefined;
  processIds?(): number[];
  canStopRuntime?(): boolean;
  runningBackgroundTasks?(): ChatBackgroundTask[];
  /** A resident provider started a turn or updated background work between prompts. */
  onResidentEvent?(listener: (event: "turn" | "tasks") => void): () => void;
  onUnexpectedExit?(listener: (info: AgentUnexpectedExit) => void): () => void;
  events(): AsyncIterable<AgentEvent>;
  alive(): boolean;
  waitingForHuman?(): boolean;
  close(): Promise<void>;
}

/**
 * How a backend reaches its agent, which is what decides whether a user has to
 * install anything: `in-process` runs inside orc, `cli` shells out to a binary
 * that must exist, `http` talks to a service that must be up.
 */
export type BackendKind = "in-process" | "cli" | "http";

/** Extra detail for `orc doctor` and `GET /backends`, beyond ok/not-ok. */
export type BackendDescription = {
  kind: BackendKind;
  /** What the backend needs, in one line, whether or not it is satisfied. */
  requires: string;
  /** Resolved binary or endpoint, when there is one. */
  target?: string | null;
  /** Where the target came from - PATH, a bundled install, config. */
  source?: string | null;
  version?: string | null;
};

export interface AgentBackend {
  readonly name: AgentBackendName;
  /** Optional tool-free, non-persistent naming request for a new local chat. */
  suggestTitle?(
    opening: string,
    providerId: string | undefined,
    cwd: string,
  ): Promise<string | null>;
  /** Enforcement belongs to the live backend, never to a saved chat's capabilities. */
  readonly isolation?: readonly NonNullable<SessionOpts["isolation"]>[];
  readonly capabilities?: AgentCapabilities | undefined;
  readonly profileCapabilities?: { model: boolean; toolAllowlist: boolean };
  startSession(opts: SessionOpts): Promise<AgentSession>;
  resumeSession(runtimeSessionId: string, opts: SessionOpts): Promise<AgentSession>;
  /**
   * Optional native conversation fork. The returned session is a fresh native
   * identity that carries the source conversation; the new identity is
   * available from `getRuntimeSessionId()` or the first turn's result event.
   * Backends that cannot fork leave this undefined so ORC falls back to a
   * portable context replay.
   */
  forkSession?(sourceRuntimeId: string, opts: SessionOpts): Promise<AgentSession>;
  preflight(
    opts?: Pick<
      SessionOpts,
      | "executionHost"
      | "acpAgent"
      | "acpxAgent"
      | "providerId"
      | "env"
      | "providerExecutable"
      | "redactOutput"
    >,
  ): Promise<{ ok: boolean; error?: string }>;
  stop(): Promise<void>;
  /**
   * Optional: describe what this backend needs and what it resolved to.
   * Backends that do not implement it are still reported, just with less detail.
   */
  describe?(): Promise<BackendDescription> | BackendDescription;
}

/** Only for a confirmed refusal or a steer that never left the adapter. */
export class SteerNotConsumedError extends Error {
  constructor(message = "The agent did not consume the steering message.") {
    super(message);
    this.name = "SteerNotConsumedError";
  }
}
