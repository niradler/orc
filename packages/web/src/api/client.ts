import type { AgentDefinition, AgentInventory } from "@orcai/core/agent-instances";
import type {
  ChannelConnection,
  ChannelPairingView,
  ChannelProviderInfo,
  ChannelReceipt,
  ChannelRetryView,
  ChannelSend,
  ChannelView,
} from "@orcai/core/channels";
import type {
  AssistantConversation,
  AssistantSelection,
  ChatHistoryPage,
  ChatMessage,
  ChatModels,
  ChatThread,
} from "@orcai/core/chat";
import type { ChatAnalytics } from "@orcai/core/chat-analytics";
import type { TerminalLaunchOptions } from "@orcai/core/chat-options";
import type { ChatUiActionReport } from "@orcai/core/chat-ui";
import type { PreviewFile, PreviewRequest } from "@orcai/core/desktop-preview";
import type { FactoryDraft, FactoryFlow, FactoryRun, FactoryTrace } from "@orcai/core/factory";
import type { GithubSyncState } from "@orcai/core/github-sync";
import type {
  HumanRequest,
  HumanRequestSnoozeInput,
  HumanRespondPayload,
} from "@orcai/core/human-requests";
import type {
  KbBulkAction,
  KbBulkResult,
  KbComment,
  KbCommentClose,
  KbCommentCounts,
  KbCommentCreate,
  KbCommentStatus,
  KbCreate,
  KbDigest,
  KbDigestRun,
  KbDigestSet,
  KbDoclingState,
  KbDocument,
  KbDocumentCreate,
  KbDocumentListing,
  KbDocumentUpdate,
  KbDocumentWithContent,
  KbLabelManage,
  KbMaintenanceQueue,
  KbParserInfo,
  KbRevision,
  KbScope,
  KbSearchRequest,
  KbSearchResult,
  KbSettings,
  KbSettingsPatch,
  KbSource,
  KbSourceScan,
  KbStatus,
  KbTrashItem,
  KbUpdate,
  KbUsageStats,
  KnowledgeBase,
} from "@orcai/core/kb";
import type { McpServerSettings } from "@orcai/core/mcp-prompts";
import type { Monitor } from "@orcai/core/monitors";
import type {
  NotificationDelivery,
  NotificationFilter,
  NotificationForwardingPolicy,
  NotificationPage,
  NotificationUpdate,
  OrcNotification,
} from "@orcai/core/notifications";
import type {
  Move,
  MoveAccept,
  MovePreview,
  Peer,
  PeerActivity,
  PeerCode,
  PeerConnect,
  PeerList,
  PeerStatus,
  PeerUpdate,
  SendItem,
} from "@orcai/core/peers";
import type { PortForward, PortForwardInput, PortForwardPage } from "@orcai/core/port-proxy";
import type { PackageDiscovery } from "@orcai/core/primitive-types";
import type {
  ProjectSecretCheck,
  ProjectSecretCheckResult,
  ProjectSecretMetadata,
  ProjectSecretRotate,
  ProjectSecretUpsert,
} from "@orcai/core/project-secrets";
import type { PushConfig, PushDevice, PushSubscriptionInput, PushTopic } from "@orcai/core/push";
import type { RuleEventCapability } from "@orcai/core/rule-events";
import type { Scratchpad, ScratchpadKind, ScratchpadListItem } from "@orcai/core/scratchpad";
import type {
  ArchiveSearchResult,
  ArchiveSession,
  ArchiveUpload,
} from "@orcai/core/session-archive";
import type { SessionHandoff } from "@orcai/core/session-handoff";
import type { SessionAssociation } from "@orcai/core/session-messages";
import type { SessionSend, SessionSendInput, SessionSendPreview } from "@orcai/core/session-send";
import type { TeamChange, TeamSettings } from "@orcai/core/team";
import type { SessionCacheUsage, UsageHistory, UsageQuota, UsageReport } from "@orcai/core/usage";
import type {
  GithubIssueComment,
  GithubIssueCreate,
  GithubIssueCreated,
  GithubIssueDiscussion,
  GithubIssueEdit,
  GithubIssueOptions,
  GithubIssueRelated,
  GithubIssueRepositories,
  GithubIssueSearch,
  LinkedPullStatus,
  SessionArtifacts,
} from "@orcai/sdk/types";
import type { ChatCursor } from "@/lib/chat-cursor";
import type { ChatTool } from "@/lib/chat-tools";
import { API_ACCESS_CHANGED, type WorkspacePreferences } from "../lib/api-credentials";
import { activeApiHeaders, readApiUrl } from "../lib/api-hosts";

export type RemoteHost = {
  id: string;
  label: string;
  url: string;
  has_token: boolean;
  header_names: string[];
};
export type RemoteHostDraft = {
  id?: string;
  label: string;
  url: string;
  token?: string;
  clear_token?: boolean;
  headers?: { name: string; value: string }[];
};

export type { PackageDiscovery } from "@orcai/core/primitive-types";

import type {
  AuditEntry,
  LocalSkillAgentListing,
  LocalSkillImportItem,
  LocalSkillImportResult,
  MemoryExportPlan,
  MemoryExportResult,
  MemoryImportPreview,
  MemoryImportResult,
  NativeMemorySource,
  ProjectSkillRoot,
  PullCommentInput,
  PullReview,
  RestartResponse,
  ScopeQuery,
  SkillChange,
  SkillDiscovery,
  SkillExportPlan,
  SkillExportResult,
  SkillExportTarget,
  SkillImportInput,
  SkillImportOrigin,
  SkillSyncInput,
  SkillSyncResult,
  SkillUpdate,
  SkillVisibility,
  SkillVisibilityUpdate,
  SystemAbout,
} from "@orcai/sdk/types";

export type {
  LocalSkill,
  LocalSkillAgentListing,
  MemoryExportItem,
  NativeMemory,
  NativeMemorySource,
  ProjectSkillRoot,
  PullCommentInput,
  PullReview,
  SkillDiscovery,
  SkillImportInput,
  SkillImportOrigin,
} from "@orcai/sdk/types";

import type { RulePolicy, RuleRevision } from "@orcai/core/rule-types";

// Browser-compatible ORC API client.
// Types imported from @orcai/sdk for end-to-end type safety.
// Dev: Vite proxies /api/* → http://localhost:7701/api/*
// Override via localStorage: orc_api_url. Auth is the HttpOnly session cookie from sign-in.

export type {
  AgentBackendInfo,
  AgentFull,
  AgentProfile,
  BrokenAgent,
  BrokenFlow,
  Comment,
  CreateGoalInput,
  CreateJobInput,
  CreateProjectInput,
  CreateSkillInput,
  CreateTaskInput,
  CreateTaskLinkInput,
  FlowFull,
  FlowMeta,
  FlowNodeRun,
  FlowRun,
  FlowSource,
  Goal,
  GoalCheckVisit,
  GoalRunStatus,
  GoalSpec,
  HealthResponse,
  IntegrationAuthorization,
  IntegrationConnection,
  IntegrationConnectionDetail,
  IntegrationConnectionSource,
  IntegrationPrompt,
  IntegrationPromptList,
  IntegrationPromptResult,
  IntegrationRefreshResult,
  IntegrationResource,
  IntegrationResourceContents,
  IntegrationResourceList,
  IntegrationResourceTemplate,
  IntegrationTestResult,
  IntegrationTool,
  IntegrationToolDetail,
  IntegrationToolResult,
  Job,
  JobRun,
  JobRunLog,
  JobStatus,
  JobTriggerType,
  LiveSession,
  LiveSessionHit,
  PackageFull,
  PackageMeta,
  Project,
  ProjectPage,
  ProjectStatus,
  ProjectSummary,
  ResumeFlowInput,
  Session,
  SessionDetail,
  SessionEvent,
  SessionMessage,
  SessionMessageResult,
  SessionSearchResult,
  SessionSyncResult,
  SetupAgent,
  SetupProjectSuggestion,
  SetupStatus,
  SkillFileInput,
  SkillFull,
  SkillMeta,
  SkillRefContent,
  SkillSource,
  Task,
  TaskFlowRunSummary,
  TaskLink,
  TaskLinkType,
  TaskPriority,
  TaskStatus,
  TranscriptBlock,
  TranscriptPage,
  TranscriptTurn,
  UpdateJobInput,
  UpdateProjectInput,
  UpdateTaskInput,
  WorkspaceRecord,
} from "@orcai/sdk/types";

import type {
  AgentBackendInfo,
  AgentFull,
  AgentProfile,
  BrokenAgent,
  BrokenFlow,
  Comment,
  CreateGoalInput,
  CreateJobInput,
  CreateProjectInput,
  CreateSkillInput,
  CreateTaskInput,
  CreateTaskLinkInput,
  FlowFull,
  FlowMeta,
  FlowRun,
  FlowSource,
  Goal,
  GoalCheckVisit,
  HealthResponse,
  IntegrationAuthorization,
  IntegrationConnection,
  IntegrationConnectionDetail,
  IntegrationConnectionSource,
  IntegrationPromptList,
  IntegrationPromptResult,
  IntegrationRefreshResult,
  IntegrationResourceContents,
  IntegrationResourceList,
  IntegrationTestResult,
  IntegrationTool,
  IntegrationToolDetail,
  IntegrationToolResult,
  Job,
  JobPage,
  JobRun,
  JobRunLog,
  LiveSession,
  LiveSessionStatus,
  PackageFull,
  PackageMeta,
  Project,
  ProjectPage,
  ProjectSummary,
  ResumeFlowInput,
  Session,
  SessionDetail,
  SessionMessage,
  SessionMessageResult,
  SessionSearchResult,
  SessionSyncResult,
  SetupStatus,
  SkillFileInput,
  SkillFull,
  SkillMeta,
  SkillRefContent,
  Task,
  TaskFlowRunSummary,
  TaskLink,
  TranscriptPage,
  UpdateJobInput,
  UpdateProjectInput,
  UpdateTaskInput,
  WorkspaceRecord,
} from "@orcai/sdk/types";

export type SecuritySettings = { session_days: number; cors_origins: string[] };

export const getApiUrl = (): string => readApiUrl();

export type TerminalKind = string;
export type AgentSetup = {
  name: string;
  packages: string[];
  backend: "claude" | "codex" | "copilot";
  tool: "apm" | "skills";
  cwd: string;
  agent?: string;
  model?: string;
  prompt: string;
  operation?: "run" | "install";
  host?: string | null;
};

export type Terminal = {
  id: string;
  name: string;
  kind: TerminalKind;
  cwd: string | null;
  status: "running" | "exited";
  exit_code: number | null;
  pid: number | null;
  live_session_id: string | null;
  host: string | null;
  project_id: string | null;
  worktree_path: string | null;
  dev: boolean;
  preview_url: string | null;
  created_at: string;
};

export type TerminalsInfo = {
  enabled: boolean;
  ready: boolean;
  reason: string | null;
  launchers: TerminalKind[];
  host: string | null;
  terminals: Terminal[];
};

export type HostDirectoryListing = {
  host: string | null;
  path: string;
  parent: string | null;
  directories: string[];
  total?: number;
};

export type SshState = {
  host: string | null;
  remote_port: number | null;
  hosts: string[];
  locked: boolean;
  supported: boolean;
  unsupported_reason: string | null;
  secret_set: boolean;
};

export type SshTest = {
  ok: boolean;
  host: string;
  error: string | null;
  os: string | null;
  home: string | null;
  shell: string | null;
  binaries: Record<string, string | null>;
  claude_logged_in: boolean | null;
  api_key_forwarded: boolean;
};

export type CreateTerminalInput = {
  kind: TerminalKind;
  providerId?: string;
  host?: string | null;
  cwd?: string;
  name?: string;
  live_session_id?: string;
  fork?: boolean;
  worktree?: boolean;
  project_id?: string;
  dev?: boolean;
  setup?: AgentSetup;
} & TerminalLaunchOptions;

export type Worktree = {
  path: string;
  branch: string | null;
  head: string | null;
  main: boolean;
  dirty: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  merged?: boolean;
  upstream_gone?: boolean;
  stale?: boolean;
  active_terminal?: string | null;
};

export type WorktreeListing = { root: string | null; worktrees: Worktree[] };
export type GitBranchListing = {
  root: string | null;
  current: string | null;
  default_branch: string | null;
  local: string[];
  remote: string[];
};
export type BranchPull = {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  head_sha: string | null;
};
export type GitStatus = {
  root: string | null;
  branch: string | null;
  files: {
    path: string;
    index: string;
    working: string;
    original: string | null;
  }[];
  branches: string[];
};
export type GithubItem = {
  repo: string;
  number: number;
  title: string;
  url: string;
  kind: "issue" | "pr";
  state: string;
  branch: string | null;
  assignees: string[];
  task_ids: string[];
  ci?: { state: "success" | "failure" | "pending" | "none"; total: number; url: string } | null;
};
export type GithubFeed = {
  auth: "gh" | "token" | "none";
  login: string | null;
  items: GithubItem[];
  errors: { repo: string; error: string }[];
  truncated: boolean;
  unavailable_reason?: "no_remote" | "detached_head";
};
export type ManagedWebhook = {
  id: string;
  name: string;
  provider: "generic" | "github";
  job_id: string | null;
  project_id: string | null;
  subscriptions: {
    job_id: string;
    name: string;
    enabled: boolean;
    events: string[];
    actions: string[];
  }[];
  token: string;
  events: string[];
  actions: string[];
  enabled: boolean;
  created_at: string;
  updated_at: string;
};
export type WebhookDelivery = {
  id: string;
  webhook_id: string;
  delivery_key: string;
  event: string;
  action: string | null;
  repository: string | null;
  payload_hash: string;
  status: "ignored" | "running" | "success" | "failed";
  job_run_id: string | null;
  runs: {
    job_id: string;
    job_run_id: string;
    status: string;
    task_id: string | null;
    session_id: string | null;
  }[];
  error: string | null;
  created_at: string;
  updated_at: string;
};
export type CreateWebhookInput = {
  name: string;
  provider: "generic" | "github";
  job_id?: string;
  project_id?: string | null;
  events?: string[];
  actions?: string[];
  enabled?: boolean;
};

export const PROXY_SIGN_IN = "PROXY_SIGN_IN";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type IssueSession = {
  id: string;
  title: string;
  projectId: string | null;
  status: string;
  kind: "chat" | "live";
};

// ---- Memories: short per-project facts; identity is (project_id, name) ----

export const MEMORY_DESCRIPTION_MAX = 300;
export const MEMORY_PRIORITY_MAX = 100;
/** Content limit comes from the server config (memory.max_content_chars). */
export type MemoryLimits = { description_max: number; content_max: number; priority_max: number };
/** Memory writes from the dashboard are made by a person, not an agent. */
const UI_AUTHOR = "human";

export type MemorySort = "reads" | "recent" | "priority";
export type MemoryReadSource = "mcp" | "cli" | "api" | "ui";

export type Memory = {
  project_id: string;
  name: string;
  description: string;
  content: string;
  /** 0-100, higher loads first in context; null = not scored. */
  priority: number | null;
  author: string;
  session_id: string | null;
  created_at: number;
  updated_at: number;
};

export type MemoryListItem = Omit<Memory, "content"> & {
  key: string;
  read_count: number;
  reads_by_source: Record<MemoryReadSource, number>;
  last_read_at: number | null;
  activity_at: number;
};

export type MemorySnapshot = Pick<Memory, "description" | "content" | "priority">;

export type MemoryChange = {
  id: string;
  project_id: string;
  memory_name: string;
  action: "memory.created" | "memory.updated" | "memory.deleted" | "memory.reverted";
  previous: MemorySnapshot | null;
  current: MemorySnapshot | null;
  reason: string | null;
  author: string;
  session_id: string | null;
  created_at: number;
};

export type MemoryListParams = {
  project_id?: string;
  q?: string;
  sort?: MemorySort;
  limit?: number;
};

export type CreateMemoryInput = {
  project_id: string;
  name: string;
  description: string;
  content: string;
  priority?: number | null;
};

export type UpdateMemoryInput = {
  project_id: string;
  description?: string;
  content?: string;
  priority?: number | null;
  reason?: string;
};

export type RevertMemoryInput = {
  project_id: string;
  change_id: string;
  expected_change_id: string;
  reason: string;
};

export type GlobalSearchHit = {
  kind: "task" | "project" | "job" | "memory" | "session";
  id: string;
  title: string;
  detail: string;
  project_id: string | null;
  project_name: string | null;
};

export function terminalSocketUrl(
  id: string,
  ticket: string,
  apiUrl: string = getApiUrl(),
  location: Pick<Location, "protocol" | "host"> = window.location,
): string {
  return apiSocketUrl(
    `/terminals/${encodeURIComponent(id)}/ws?ticket=${encodeURIComponent(ticket)}`,
    apiUrl,
    location,
  );
}

export function apiSocketUrl(
  path: string,
  apiUrl: string = getApiUrl(),
  location: Pick<Location, "protocol" | "host"> = window.location,
): string {
  const base = apiUrl.replace(/\/+$/, "");
  if (/^https?:\/\//i.test(base)) return `${base.replace(/^http/i, "ws")}${path}`;
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  const prefix = base.startsWith("/") || base === "" ? base : `/${base}`;
  return `${scheme}//${location.host}${prefix}${path}`;
}

const enc = encodeURIComponent;

/** The read source, so knowledge usage stats attribute browser reads to the UI. */
function authHeaders(): Record<string, string> {
  return { "X-Orc-Source": "ui" };
}

/** A raw request to the ORC API with the dashboard's credentials; `path` is relative to the API root. */
export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(authHeaders()))
    if (!headers.has(name)) headers.set(name, value);
  for (const [name, value] of Object.entries(activeApiHeaders()))
    if (!headers.has(name)) headers.set(name, value);
  return fetch(`${getApiUrl()}${path.startsWith("/") ? path : `/${path}`}`, {
    credentials: "include",
    ...init,
    headers,
  });
}

export async function req<T>(
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string | number | boolean | undefined>,
  opts?: {
    nullOn404?: boolean;
    signal?: AbortSignal | undefined;
    headers?: Record<string, string>;
  },
): Promise<T> {
  let url = `${getApiUrl()}${path}`;
  if (query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) params.set(k, String(v));
    }
    const q = params.toString();
    if (q) url += `?${q}`;
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...authHeaders(),
    ...activeApiHeaders(),
    ...opts?.headers,
  };
  const res = await fetch(url, {
    method,
    headers,
    credentials: "include",
    redirect: "manual",
    signal: opts?.signal,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))
    throw new ApiError(
      "The sign-in to the proxy in front of ORC expired. Reload the page to sign in again.",
      res.status,
      PROXY_SIGN_IN,
    );
  if (res.status === 401) window.dispatchEvent(new Event(API_ACCESS_CHANGED));
  if (res.status === 204) return null as T;
  // "Not there yet" is a normal state for some resources (a task that has never
  // run a flow), so callers can ask for null instead of a thrown error and skip
  // string-matching the message to tell absence from failure.
  if (res.status === 404 && opts?.nullOn404) return null as T;
  const json = (await res.json()) as unknown;
  if (!res.ok) {
    const e = json as { error?: unknown; code?: unknown };
    const msg = typeof e.error === "string" ? e.error : `HTTP ${res.status}`;
    throw new ApiError(msg, res.status, typeof e.code === "string" ? e.code : null);
  }
  return json as T;
}

// ---- Scratchpads: docs, Excalidraw diagrams and HTML pages kept for later ----

export type ScratchpadListParams = {
  kind?: ScratchpadKind;
  project_id?: string;
  include_global?: "true";
  /** "true" lists only pads without a project. */
  unassigned?: "true";
  session_id?: string;
  tag?: string;
  q?: string;
  expiry?: "expiring" | "expired";
  pinned?: "true" | "false";
  limit?: number;
};

export type CreateScratchpadInput = {
  kind: ScratchpadKind;
  title: string;
  content?: string;
  project_id?: string | null;
  session_id?: string | null;
  tags?: string[];
  ttl?: string;
  expires_at?: number | null;
  pinned?: boolean;
  keep_alive?: boolean;
};

export type UpdateScratchpadInput = {
  title?: string;
  content?: string;
  project_id?: string | null;
  session_id?: string | null;
  tags?: string[];
  ttl?: string | null;
  expires_at?: number | null;
  pinned?: boolean;
  keep_alive?: boolean;
  if_revision?: number;
};

// ---- API client ----

/** `orc:<id>` / `orc:<id>/<ssh alias>` addresses a saved remote ORC server. */
function remoteTarget(host: string | null | undefined): { id: string; host: string | null } | null {
  const match = host?.match(/^orc:([a-z0-9][a-z0-9-]{0,63})(?:\/(.+))?$/);
  return match?.[1] ? { id: match[1], host: match[2] ?? null } : null;
}

const peerPath = (id: string, rest = ""): string => `/peers/${encodeURIComponent(id)}${rest}`;
const movePath = (id: string, rest = ""): string => `/peers/moves/${encodeURIComponent(id)}${rest}`;

export const api = {
  peers: {
    list: () => req<PeerList>("GET", "/peers"),
    code: () => req<PeerCode>("POST", "/peers/code"),
    cancelCode: () => req<{ ok: true }>("DELETE", "/peers/code"),
    connect: (input: PeerConnect) => req<Peer>("POST", "/peers", input),
    update: (id: string, input: PeerUpdate) => req<Peer>("PATCH", peerPath(id), input),
    disconnect: (id: string) => req<unknown>("DELETE", peerPath(id)),
    status: (id: string) => req<PeerStatus>("GET", peerPath(id, "/status")),
    activity: (id: string) => req<{ items: PeerActivity[] }>("GET", peerPath(id, "/activity")),
    send: (id: string, item: SendItem) => req<Move>("POST", peerPath(id, "/send"), item),
    moves: () => req<{ items: Move[] }>("GET", "/peers/moves"),
    move: (id: string) => req<MovePreview>("GET", movePath(id)),
    accept: (id: string, target: MoveAccept) => req<Move>("POST", movePath(id, "/accept"), target),
    decline: (id: string) => req<Move>("POST", movePath(id, "/decline")),
  },
  team: {
    read: () => req<TeamSettings>("GET", "/settings/team"),
    change: (input: TeamChange) =>
      req<{ settings: TeamSettings; credential?: string }>("POST", "/settings/team", input),
  },
  agentInstances: {
    list: () => req<AgentInventory>("GET", "/agent-instances"),
    save: ({ definition, previous }: { definition: AgentDefinition; previous?: AgentDefinition }) =>
      req<AgentDefinition>("PUT", `/agent-instances/${encodeURIComponent(definition.id)}`, {
        definition,
        previous,
      }),
    conversations: (id: string) =>
      req<AssistantConversation[]>(
        "GET",
        `/agent-instances/${encodeURIComponent(id)}/conversations`,
      ),
    selectConversation: (id: string, selection: AssistantSelection) =>
      req<ChatThread>(
        "POST",
        `/agent-instances/${encodeURIComponent(id)}/conversations`,
        selection,
      ),
    thread: (id: string) =>
      req<ChatThread>("POST", `/agent-instances/${encodeURIComponent(id)}/thread`),
    export: (id: string) =>
      req<AgentDefinition>("GET", `/agent-instances/${encodeURIComponent(id)}/export`),
  },
  proxies: {
    list: (sessionId: string) =>
      req<PortForwardPage>("GET", `/sessions/${encodeURIComponent(sessionId)}/port-forwards`),
    create: (sessionId: string, input: PortForwardInput) =>
      req<PortForward>("POST", `/sessions/${encodeURIComponent(sessionId)}/port-forwards`, input),
    stop: (sessionId: string, id: string) =>
      req<void>(
        "DELETE",
        `/sessions/${encodeURIComponent(sessionId)}/port-forwards/${encodeURIComponent(id)}`,
      ),
  },
  preview: {
    session: (session_id: string) =>
      req<{ id: string; cwd: string; host: string | null; projectId: string | null }>(
        "GET",
        "/desktop-preview/session",
        undefined,
        { session_id },
      ),
    register: (
      client_id: string,
      session_id: string | null,
      agent_access: boolean,
      lease?: string,
      browser_ready = false,
    ) =>
      req<{ client_id: string; lease: string }>(
        "POST",
        "/desktop-preview/clients",
        { client_id, session_id, agent_access, browser_ready },
        undefined,
        { headers: lease ? { "X-Preview-Lease": lease } : {} },
      ),
    pending: (id: string, lease: string) =>
      req<{ requests: PreviewRequest[] }>(
        "GET",
        `/desktop-preview/clients/${enc(id)}/requests`,
        undefined,
        undefined,
        { headers: { "X-Preview-Lease": lease } },
      ),
    ack: (
      id: string,
      client_id: string,
      lease: string,
      status: "opened" | "completed" | "failed",
      error: string | null = null,
      result?: unknown,
    ) =>
      req<PreviewRequest>(
        "POST",
        `/desktop-preview/requests/${enc(id)}/ack`,
        { client_id, status, error, ...(result === undefined ? {} : { result }) },
        undefined,
        { headers: { "X-Preview-Lease": lease } },
      ),
    file: (session_id: string, target: string) =>
      req<PreviewFile>("GET", "/desktop-preview/file", undefined, { session_id, target }),
    attachmentImage: (session_id: string, attachment_id: string) =>
      req<{ data: string; mimeType: string }>(
        "GET",
        "/desktop-preview/attachment-image",
        undefined,
        {
          session_id,
          attachment_id,
        },
      ),
    save: (session_id: string, target: string, content: string, original: string) =>
      req<void>("PUT", "/desktop-preview/file", { session_id, target, content, original }),
  },
  channels: {
    notificationPolicy: () =>
      req<NotificationForwardingPolicy>("GET", "/channels/notification-policy"),
    saveNotificationPolicy: (input: NotificationForwardingPolicy) =>
      req<NotificationForwardingPolicy>("PUT", "/channels/notification-policy", input),
    notificationDeliveries: () =>
      req<NotificationDelivery[]>("GET", "/channels/notification-deliveries"),
    notificationPreview: (input: {
      filter: NotificationFilter;
      project_ids: string[];
      event: { type: string; level: "needs-you" | "done"; project_id: string | null };
    }) =>
      req<{ matches: boolean; summary: string }>("POST", "/channels/notification-preview", input),
    list: () => req<ChannelView[]>("GET", "/channels"),
    providers: () => req<ChannelProviderInfo[]>("GET", "/channels/providers"),
    save: (input: ChannelConnection) =>
      req<ChannelView>("PUT", `/channels/${enc(input.id)}`, input),
    remove: (id: string) => req<void>("DELETE", `/channels/${enc(id)}`),
    verify: (id: string) =>
      req<{ id: string; name: string }>("POST", `/channels/${enc(id)}/verify`),
    send: (input: ChannelSend) => req<ChannelReceipt>("POST", "/channels/messages", input),
    pair: (id: string) =>
      req<{ id: string; url: string; message: string; expires_at: number }>(
        "POST",
        `/channels/${enc(id)}/pairings`,
      ),
    pairing: (id: string) => req<ChannelPairingView>("GET", `/channels/pairings/${enc(id)}`),
    confirmPairing: (id: string) => req<unknown>("POST", `/channels/pairings/${enc(id)}/confirm`),
    manifest: () => req<Record<string, unknown>>("GET", "/channels/slack-manifest"),
    slackUserSession: () =>
      req<{ token: string; cookie: string }>("POST", "/channels/slack-user/session"),
    retries: (id: string) => req<ChannelRetryView[]>("GET", `/channels/${enc(id)}/retries`),
    retry: (id: string, retryId: string) =>
      req<{ queued: true }>("POST", `/channels/${enc(id)}/retries/${enc(retryId)}`),
    routeTest: (id: string, input: Record<string, unknown>) =>
      req<{
        authorized: boolean;
        route_id: string | null;
        action: unknown;
        blocked_by: "destination" | "sender" | "project" | null;
      }>("POST", `/channels/${enc(id)}/route-test`, input),
  },
  push: {
    config: () => req<PushConfig>("GET", "/push/config"),
    devices: () => req<PushDevice[]>("GET", "/push/subscriptions"),
    subscribe: (input: PushSubscriptionInput) =>
      req<PushDevice>("POST", "/push/subscriptions", input),
    updateTopics: (id: string, topics: PushTopic[]) =>
      req<PushDevice>("PATCH", `/push/subscriptions/${encodeURIComponent(id)}`, { topics }),
    remove: (id: string) => req<void>("DELETE", `/push/subscriptions/${encodeURIComponent(id)}`),
    test: (id: string) =>
      req<{ sent: number; failed: number; expired: number }>(
        "POST",
        `/push/subscriptions/${encodeURIComponent(id)}/test`,
      ),
  },
  humanRequests: {
    view: (id: string) =>
      req<HumanRequest>("GET", `/human-requests/${encodeURIComponent(id)}/view`),
    run: (id: string, version: number, script: string, values: Record<string, string>) =>
      req<HumanRequest>("POST", `/human-requests/${encodeURIComponent(id)}/run`, {
        version,
        script,
        values,
      }),
    list: () => req<HumanRequest[]>("GET", "/human-requests"),
    respond: (id: string, version: number, response: HumanRespondPayload) =>
      req<HumanRequest>("POST", `/human-requests/${encodeURIComponent(id)}/respond`, {
        version,
        response,
      }),
    cancel: (id: string, version: number) =>
      req<HumanRequest>("POST", `/human-requests/${encodeURIComponent(id)}/cancel`, { version }),
    snooze: (id: string, input: HumanRequestSnoozeInput) =>
      req<HumanRequest>("POST", `/human-requests/${encodeURIComponent(id)}/snooze`, input),
    unsnooze: (id: string, version?: number) =>
      req<HumanRequest>(
        "DELETE",
        `/human-requests/${encodeURIComponent(id)}/snooze${version === undefined ? "" : `?version=${version}`}`,
      ),
  },
  projectSecrets: {
    list: (projectId: string) =>
      req<{ secrets: ProjectSecretMetadata[] }>(
        "GET",
        `/projects/${encodeURIComponent(projectId)}/secrets`,
      ),
    upsert: (projectId: string, input: ProjectSecretUpsert) =>
      req<ProjectSecretMetadata>(
        "POST",
        `/projects/${encodeURIComponent(projectId)}/secrets`,
        input,
      ),
    rotate: (projectId: string, name: string, input: ProjectSecretRotate) =>
      req<ProjectSecretMetadata>(
        "PUT",
        `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
        input,
      ),
    delete: (projectId: string, name: string) =>
      req<void>(
        "DELETE",
        `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}`,
      ),
    check: (projectId: string, name: string, check?: ProjectSecretCheck) =>
      req<ProjectSecretCheckResult>(
        "POST",
        `/projects/${encodeURIComponent(projectId)}/secrets/${encodeURIComponent(name)}/check`,
        check ? { check } : {},
      ),
  },
  chat: {
    assistantThread: () => req<ChatThread>("POST", "/chat/assistant/thread"),
    capabilities: (agent: string, threadId?: string) =>
      req<{
        backend: string;
        supportsToolAllowlist: boolean;
        capabilities: import("@orcai/core/types").AgentCapabilities;
      }>(
        "GET",
        `/chat/capabilities?${new URLSearchParams({ agent, ...(threadId ? { threadId } : {}) })}`,
      ),
    yieldToQueue: (runId: string) => req<{ ok: boolean }>("POST", `/chat/runs/${runId}/yield`),
    steer: (runId: string, input: string, requestId: string = crypto.randomUUID()) =>
      req<import("@orcai/core/chat").ChatThread>("POST", `/chat/runs/${runId}/steer`, {
        input,
        requestId,
      }),
    waiting: () =>
      req<{
        waiting: {
          thread_id: string;
          title: string;
          agent: string;
          request_key: string;
          kind: "question" | "approval";
          native_session_id: string | null;
          host: string | null;
        }[];
      }>("GET", "/chat/waiting"),
    models: (
      agent: string,
      threadId?: string,
      host?: string | null,
      cwd?: string,
      providerId?: string,
    ) =>
      req<ChatModels>("GET", "/chat/models", undefined, {
        agent,
        threadId,
        host: host === null ? "__local__" : host,
        cwd,
        providerId,
      }),
    commands: (
      agent: string,
      threadId?: string,
      host?: string | null,
      cwd?: string,
      providerId?: string,
    ) =>
      req<import("@orcai/core/chat").ChatAgentCommands>("GET", "/chat/commands", undefined, {
        agent,
        threadId,
        host: host === null ? "__local__" : host,
        cwd,
        providerId,
      }),
    files: (path: string, threadId?: string, host?: string | null, cwd?: string, q?: string) =>
      req<import("@orcai/core/chat").ChatFiles>("GET", "/chat/files", undefined, {
        path,
        threadId,
        host: host === null ? "__local__" : host,
        cwd,
        q,
      }),
    list: (includeHidden = false) =>
      req<{
        threads: {
          id: string;
          title: string;
          updatedAt: number;
          running: boolean;
          outcome?: "failed" | "interrupted";
          assistantId?: string | null;
          workingChildren: number;
          waitingChildren: number;
          agent?: string | null;
          runtimeId?: string | null;
          runtimeModel?: string | null;
          model?: string | null;
          sourceId?: string | null;
          host?: string | null;
          projectId?: string | null;
          spawnedFrom?: string | null;
        }[];
      }>("GET", "/chat/threads", undefined, includeHidden ? { include_hidden: true } : undefined),
    cancel: (runId: string) =>
      req<{ ok: boolean }>("POST", `/chat/runs/${encodeURIComponent(runId)}/cancel`),
    get: (id: string, signal?: AbortSignal) =>
      req<ChatThread>(
        "GET",
        `/chat/threads/${encodeURIComponent(id)}`,
        undefined,
        { window: "tail" },
        { signal },
      ),
    /** Reads a chat to show it: large tool activity is left out until `get` loads it. */
    open: (id: string, signal?: AbortSignal) =>
      req<ChatThread>(
        "GET",
        `/chat/threads/${encodeURIComponent(id)}`,
        undefined,
        { window: "tail", activity: "defer" },
        { signal },
      ),
    tool: (id: string, toolId: string, signal?: AbortSignal) =>
      req<ChatTool>(
        "GET",
        `/chat/threads/${encodeURIComponent(id)}/tools/${encodeURIComponent(toolId)}`,
        undefined,
        undefined,
        { signal },
      ),
    issueSessions: (url: string, projectId?: string) =>
      req<{ sessions: IssueSession[] }>("GET", "/chat/github-issue/sessions", undefined, {
        url,
        projectId,
      }),
    startIssue: (input: {
      url: string;
      title?: string | undefined;
      projectId?: string | undefined;
      taskId?: string | undefined;
      cwd?: string | undefined;
      delaySeconds?: number;
      fresh?: boolean;
    }) => req<ChatThread>("POST", "/chat/github-issue/start", input),
    issueStartAction: (id: string, action: "edit" | "send") =>
      req<ChatThread>("POST", `/chat/threads/${encodeURIComponent(id)}/issue-start`, { action }),
    analytics: (id: string) =>
      req<ChatAnalytics>("GET", `/chat/threads/${encodeURIComponent(id)}/analytics`),
    byMessage: (messageId: string, signal?: AbortSignal) =>
      req<ChatThread | null>(
        "GET",
        `/chat/threads/by-message/${encodeURIComponent(messageId)}`,
        undefined,
        undefined,
        { nullOn404: true, signal },
      ),
    fork: (id: string, messageId: string) =>
      req<ChatThread>("POST", `/chat/threads/${encodeURIComponent(id)}/fork`, { messageId }),
    session: (id: string) =>
      req<{
        title: string;
        changed: boolean;
        recoveredMark?: string;
        running: boolean;
        idleCompactionRunId?: string;
        backgroundRunId?: string;
        backgroundTasks?: import("@orcai/core/chat").ChatLostBackgroundWorkItem[];
        workingChildren: number;
        waitingChildren: number;
        stopping: boolean;
        live: {
          id: string;
          agent: string;
          tokens_used: number | null;
          tokens_estimated: boolean;
          status: LiveSessionStatus;
          waiting_for_human: boolean;
          waiting_for: LiveSession["waiting_for"];
          background_work: boolean;
          created_at: string;
          last_activity_at: string | null;
        } | null;
        queued: { id: string; title: string }[];
      }>("GET", `/chat/threads/${encodeURIComponent(id)}/session`),
    refresh: (id: string) =>
      req<ChatThread>("POST", `/chat/threads/${encodeURIComponent(id)}/refresh`, undefined, {
        window: "tail",
      }),
    configure: (
      id: string,
      patch: {
        providerId?: string;
        model?: ChatThread["config"]["model"];
        agentOptions?: ChatThread["config"]["agentOptions"];
        supervisor?: boolean;
        clearGoal?: true;
        supervisorOptions?: ChatThread["config"]["supervisorOptions"];
        sendWhileRunning?: ChatThread["config"]["sendWhileRunning"];
      },
    ) => req<ChatThread>("PATCH", `/chat/threads/${encodeURIComponent(id)}/config`, patch),
    history: (id: string, before: ChatCursor, view?: "inventory") =>
      req<ChatHistoryPage>("GET", `/chat/threads/${encodeURIComponent(id)}/history`, undefined, {
        ...(typeof before === "string" ? { beforeId: before } : { before }),
        view,
      }),
    resume: (sourceSessionId: string) =>
      req<ChatThread>("POST", "/chat/threads", { sourceSessionId }, { window: "tail" }),
    fromSetup: (setup: AgentSetup) => req<ChatThread>("POST", "/chat/threads", { setup }),
    permission: (
      runId: string,
      requestId: string,
      decision: "approved" | "session" | "denied",
      feedback?: string,
    ) =>
      req<{ ok: boolean }>("POST", `/chat/runs/${encodeURIComponent(runId)}/permission`, {
        requestId,
        decision,
        ...(feedback ? { feedback } : {}),
      }),
    answer: (runId: string, requestId: string, answers: Record<string, string[]>) =>
      req<{ ok: boolean; message: ChatMessage }>(
        "POST",
        `/chat/runs/${encodeURIComponent(runId)}/answer`,
        {
          requestId,
          answers,
        },
      ),
    permissionMode: (runId: string, mode: NonNullable<ChatThread["config"]["permissionMode"]>) =>
      req<ChatThread>("POST", `/chat/runs/${encodeURIComponent(runId)}/permission-mode`, { mode }),
  },
  settings: {
    assistant: {
      get: () =>
        req<{ id: "assistant"; settings: import("@orcai/core/chat").AssistantSettings }>(
          "GET",
          "/settings/assistant",
        ),
      save: (settings: import("@orcai/core/chat").AssistantSettings) =>
        req<{ id: "assistant"; settings: import("@orcai/core/chat").AssistantSettings }>(
          "PUT",
          "/settings/assistant",
          settings,
        ),
    },
    portProxy: {
      get: () =>
        req<import("@orcai/core/port-proxy").PortProxySettings>("GET", "/settings/port-proxy"),
      save: (settings: import("@orcai/core/port-proxy").PortProxySettings) =>
        req<import("@orcai/core/port-proxy").PortProxySettings>(
          "PUT",
          "/settings/port-proxy",
          settings,
        ),
    },
    providers: {
      get: () =>
        req<import("@orcai/core/providers").ProviderSettings>("GET", "/settings/providers"),
      accounts: () =>
        req<import("@orcai/core/providers").ProviderAccounts>(
          "GET",
          "/settings/providers/accounts",
        ),
      save: (settings: import("@orcai/core/providers").ProviderSettings) =>
        req<import("@orcai/core/providers").ProviderSettings>(
          "PUT",
          "/settings/providers",
          settings,
        ),
    },
    usageHistory: (days: string) => req<UsageHistory>("GET", "/usage/history", undefined, { days }),
    usageReport: (params: {
      days: string;
      granularity: "day" | "hour";
      agent?: string;
      model?: string;
      project_id?: string;
    }) => req<UsageReport>("GET", "/usage/report", undefined, params),
    usageQuotas: (refresh = false) =>
      req<{ accounts: UsageQuota[] }>("GET", `/usage/quotas${refresh ? "?refresh=true" : ""}`),
    mcp: {
      get: () => req<McpServerSettings>("GET", "/settings/mcp"),
      save: (settings: McpServerSettings) =>
        req<McpServerSettings>("PATCH", "/settings/mcp", settings),
    },
    security: {
      get: () => req<SecuritySettings>("GET", "/settings/security"),
      save: (settings: Partial<SecuritySettings>) =>
        req<SecuritySettings>("PATCH", "/settings/security", settings),
    },
    get: () => req<WorkspacePreferences>("GET", "/settings"),
    save: (preferences: WorkspacePreferences) =>
      req<WorkspacePreferences>("PATCH", "/settings", preferences),
  },
  search: (q: string, project_id?: string) =>
    req<{ results: GlobalSearchHit[] }>("GET", "/search", undefined, { q, project_id }),
  rules: {
    list: () =>
      req<{
        enabled: boolean;
        events: Record<string, RuleEventCapability[]>;
        adapters: { backend: string; interception: string }[];
        history: RuleRevision[];
        decisions: {
          id: string;
          revision_id: string;
          session_id: string;
          phase: string;
          tool: string | null;
          result: string;
          created_at: number;
        }[];
        actions: {
          id: string;
          job_id: string;
          status: string;
          run_id: string | null;
          error: string | null;
        }[];
      }>("GET", "/rules"),
    activate: (policy: RulePolicy, expected_id: string | null, reason: string) =>
      req<RuleRevision>("POST", "/rules/activate", {
        policy,
        expected_id,
        reason,
      }),
    revert: (id: string, reason: string) =>
      req<RuleRevision>("POST", "/rules/revert", { id, reason }),
    metrics: (workspace?: string, days = 30) =>
      req<{
        days: number;
        totals: {
          events: number;
          abstains: number;
          outcomes: number;
          denials: number;
          abstain_rate: number;
        };
        per_workspace: {
          workspace: string;
          events: number;
          abstains: number;
          outcomes: number;
          last_seen: number;
        }[];
        per_rule: {
          workspace: string;
          revision_id: string;
          rule_id: string;
          outcome: string;
          count: number;
          last_seen: number;
        }[];
        per_day: { day: number; events: number; abstains: number }[];
      }>("GET", "/rules/metrics", undefined, {
        ...(workspace ? { workspace } : {}),
        days,
      }),
  },
  health: {
    check: (signal?: AbortSignal) =>
      req<HealthResponse>("GET", "/health", undefined, undefined, { signal }),
  },
  integrations: {
    connections: () =>
      req<{ connections: IntegrationConnection[] }>("GET", "/integrations/connections"),
    connection: (name: string) =>
      req<IntegrationConnectionDetail>("GET", `/integrations/connections/${enc(name)}`),
    create: (name: string, source: IntegrationConnectionSource) =>
      req<IntegrationConnectionDetail>("POST", "/integrations/connections", { name, source }),
    test: (name: string, source: IntegrationConnectionSource) =>
      req<IntegrationTestResult>("POST", "/integrations/connections/test", { name, source }),
    update: (name: string, source: IntegrationConnectionSource) =>
      req<IntegrationConnectionDetail>("PUT", `/integrations/connections/${enc(name)}`, {
        source,
      }),
    setEnabled: (name: string, enabled: boolean) =>
      req<IntegrationConnectionDetail>("PATCH", `/integrations/connections/${enc(name)}`, {
        enabled,
      }),
    remove: (name: string) => req<void>("DELETE", `/integrations/connections/${enc(name)}`),
    refresh: (name: string) =>
      req<IntegrationRefreshResult>("POST", `/integrations/connections/${enc(name)}/refresh`, {}),
    authorize: (name: string, redirectUrl: string) =>
      req<IntegrationAuthorization>("POST", `/integrations/connections/${enc(name)}/authorize`, {
        redirectUrl,
      }),
    finishAuthorization: (name: string, code: string, state: string) =>
      req<void>("POST", `/integrations/connections/${enc(name)}/authorize/callback`, {
        code,
        state,
      }),
    signOut: (name: string) =>
      req<void>("DELETE", `/integrations/connections/${enc(name)}/authorize`),
    tools: (name: string) =>
      req<{ tools: IntegrationTool[] }>("GET", `/integrations/connections/${enc(name)}/tools`),
    tool: (name: string, tool: string) =>
      req<IntegrationToolDetail>(
        "GET",
        `/integrations/connections/${enc(name)}/tools/${enc(tool)}`,
      ),
    setToolEnabled: (name: string, tool: string, enabled: boolean) =>
      req<Pick<IntegrationTool, "id" | "enabled">>(
        "PATCH",
        `/integrations/connections/${enc(name)}/tools/${enc(tool)}`,
        { enabled },
      ),
    invoke: (name: string, tool: string, args: Record<string, unknown>) =>
      req<IntegrationToolResult>(
        "POST",
        `/integrations/connections/${enc(name)}/tools/${enc(tool)}/invoke`,
        { args },
      ),
    resources: (name: string) =>
      req<IntegrationResourceList>("GET", `/integrations/connections/${enc(name)}/resources`),
    readResource: (name: string, uri: string, vars: Record<string, string>) =>
      req<IntegrationResourceContents>(
        "POST",
        `/integrations/connections/${enc(name)}/resources/read`,
        { uri, vars },
      ),
    prompts: (name: string) =>
      req<IntegrationPromptList>("GET", `/integrations/connections/${enc(name)}/prompts`),
    getPrompt: (name: string, prompt: string, args: Record<string, string>) =>
      req<IntegrationPromptResult>("POST", `/integrations/connections/${enc(name)}/prompts/get`, {
        prompt,
        arguments: args,
      }),
  },
  system: {
    about: () => req<SystemAbout>("GET", "/system/about"),
    restart: () => req<RestartResponse>("POST", "/system/restart", {}),
  },

  tasks: {
    list: (params?: { status?: string; project_id?: string; tag?: string; limit?: number }) =>
      req<{ tasks: Task[]; total: number }>(
        "GET",
        "/tasks",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    get: (id: string) => req<Task>("GET", `/tasks/${id}`),
    create: (data: CreateTaskInput) => req<Task>("POST", "/tasks", data),
    startFlow: (id: string, name: string) =>
      req<{ started: boolean; error: string | null }>("POST", `/tasks/${id}/flow`, {
        name,
        start: true,
      }),
    update: (id: string, data: UpdateTaskInput) => req<Task>("PATCH", `/tasks/${id}`, data),
    delete: (id: string) => req<null>("DELETE", `/tasks/${id}`),
    addComment: (id: string, content: string, author = "human") =>
      req<Comment>("POST", `/tasks/${id}/comments`, { content, author }),
    listComments: (id: string) => req<{ comments: Comment[] }>("GET", `/tasks/${id}/comments`),
    listLinks: (id: string) =>
      req<{
        links: TaskLink[];
        watched_task?: import("@orcai/core/session-messages").SessionDeliveryLink;
        attachments: import("@orcai/core/session-messages").AttachmentLink[];
      }>("GET", `/tasks/${id}/links`),
    setAttachment: (
      taskId: string,
      target: import("@orcai/core/session-messages").AttachmentTarget,
      attached: boolean,
    ) =>
      req<null>(
        attached ? "PUT" : "DELETE",
        `/tasks/${encodeURIComponent(taskId)}/links/${target.kind}/${encodeURIComponent(target.id)}`,
      ),
    addLink: (id: string, data: CreateTaskLinkInput) =>
      req<TaskLink>("POST", `/tasks/${id}/links`, data),
    deleteLink: (id: string, linkId: string) => req<null>("DELETE", `/tasks/${id}/links/${linkId}`),
    // null (not an error) when the task has never run a flow.
    flow: (id: string, runId?: string) =>
      req<FlowRun | null>(
        "GET",
        `/tasks/${id}/flow`,
        undefined,
        { run_id: runId },
        {
          nullOn404: true,
        },
      ),
    resumeFlow: (id: string, data: ResumeFlowInput) =>
      req<{ ok: boolean; next_nodes: string[] }>("POST", `/tasks/${id}/flow/resume`, data),
    haltFlow: (id: string, reason?: string) =>
      req<{ halted: boolean }>("POST", `/tasks/${id}/flow/halt`, { reason }),
  },

  backends: {
    list: () => req<{ backends: AgentBackendInfo[]; default_backend: string }>("GET", "/backends"),
  },

  setup: {
    status: () => req<SetupStatus>("GET", "/setup"),
  },

  factory: {
    preview: (project_id: string, definition: FactoryFlow["definition"]) =>
      req<FactoryDraft>("POST", "/factory/drafts", { project_id, definition }),
    runs: (project_id: string, flow_id: string) =>
      req<{ runs: FactoryRun[] }>("GET", "/factory/runs", undefined, { project_id, flow_id }),
    draft: (id: string) => req<FactoryDraft>("GET", `/factory/drafts/${encodeURIComponent(id)}`),
    save: (id: string) =>
      req<{ id: string; revision: number }>(
        "POST",
        `/factory/drafts/${encodeURIComponent(id)}/save`,
        {},
      ),
    simulate: (id: string, outcomes: Record<string, string[]>, input?: Record<string, unknown>) =>
      req<FactoryTrace>("POST", `/factory/drafts/${encodeURIComponent(id)}/simulate`, {
        outcomes,
        input,
      }),
    flows: (project_id?: string) =>
      req<{ flows: FactoryFlow[] }>("GET", "/factory/flows", undefined, { project_id }),
    taskRuns: (task_id: string) =>
      req<{ runs: FactoryRun[] }>("GET", "/factory/runs", undefined, { task_id }),
    run: (id: string) => req<FactoryRun>("GET", `/factory/runs/${encodeURIComponent(id)}`),
    cancel: (id: string) =>
      req<FactoryRun>("POST", `/factory/runs/${encodeURIComponent(id)}/cancel`, {}),
    start: (input: {
      flow_id: string;
      revision: number;
      project_id: string;
      task_id?: string;
      input?: Record<string, unknown>;
      key: string;
      budget?: { tokens?: number; seconds?: number };
    }) => req<FactoryRun>("POST", "/factory/runs", input),
    answer: (id: string, input: { step_id: string; outcome: string; summary?: string }) =>
      req<FactoryRun>("POST", `/factory/runs/${encodeURIComponent(id)}/answer`, input),
  },

  flows: {
    taskRuns: (projectId: string) =>
      req<{ runs: TaskFlowRunSummary[] }>(
        "GET",
        `/projects/${encodeURIComponent(projectId)}/task-flow-runs`,
      ),
    list: (params?: { q?: string; source?: FlowSource; project_id?: string }) =>
      req<{ flows: FlowMeta[]; broken: BrokenFlow[]; default_flow: string }>(
        "GET",
        "/flows",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    get: (name: string, project_id?: string) =>
      req<FlowFull>("GET", `/flows/${encodeURIComponent(name)}`, undefined, { project_id }),
  },

  goals: {
    list: () => req<{ goals: Goal[] }>("GET", "/goals"),
    get: (id: string) => req<{ goal: Goal; history: GoalCheckVisit[] }>("GET", `/goals/${id}`),
    create: (data: CreateGoalInput) => req<{ goal: Goal }>("POST", "/goals", data),
    stop: (id: string) => req<{ goal: Goal }>("POST", `/goals/${id}/stop`, {}),
    // null (not an error) when the task has no goal attached.
    forTask: (taskId: string) =>
      req<{ goal: Goal | null }>("GET", `/tasks/${taskId}/goal`).then((r) => r.goal),
  },

  memories: {
    limits: () => req<MemoryLimits>("GET", "/memory-limits"),
    list: (params: MemoryListParams) =>
      req<{ memories: MemoryListItem[]; total: number }>("GET", "/memories", undefined, params),
    get: (projectId: string, name: string) =>
      req<Memory>("GET", `/memories/${encodeURIComponent(name)}`, undefined, {
        project_id: projectId,
      }),
    create: (data: CreateMemoryInput) =>
      req<Memory>("POST", "/memories", { ...data, author: UI_AUTHOR }),
    update: (name: string, data: UpdateMemoryInput) =>
      req<Memory>("PATCH", `/memories/${encodeURIComponent(name)}`, {
        ...data,
        author: UI_AUTHOR,
      }),
    delete: (projectId: string, name: string) =>
      req<null>("DELETE", `/memories/${encodeURIComponent(name)}`, undefined, {
        project_id: projectId,
        author: UI_AUTHOR,
      }),
    history: (projectId: string, name: string) =>
      req<{ changes: MemoryChange[] }>(
        "GET",
        `/memories/${encodeURIComponent(name)}/history`,
        undefined,
        { project_id: projectId },
      ),
    revert: (name: string, input: RevertMemoryInput) =>
      req<{ memory: Memory | null }>("POST", `/memories/${encodeURIComponent(name)}/revert`, input),
    nativeSources: (projectId: string) =>
      req<{ sources: NativeMemorySource[] }>("GET", "/memory-transfer/sources", undefined, {
        project_id: projectId,
      }),
    previewImport: (projectId: string, dir: string) =>
      req<MemoryImportPreview>("POST", "/memory-transfer/import/preview", {
        project_id: projectId,
        dir,
      }),
    importNative: (
      projectId: string,
      dir: string,
      memories: Array<{ name: string; replace?: boolean }>,
    ) =>
      req<MemoryImportResult>("POST", "/memory-transfer/import", {
        project_id: projectId,
        dir,
        memories,
        author: UI_AUTHOR,
      }),
    previewExport: (projectId: string, dir: string) =>
      req<MemoryExportPlan>("POST", "/memory-transfer/export/preview", {
        project_id: projectId,
        dir,
      }),
    exportNative: (projectId: string, dir: string, names: string[], overwrite: string[]) =>
      req<MemoryExportResult>("POST", "/memory-transfer/export", {
        project_id: projectId,
        dir,
        names,
        overwrite,
      }),
  },

  scratchpads: {
    listLinks: (id: string) =>
      req<{ attachments: import("@orcai/core/session-messages").AttachmentLink[] }>(
        "GET",
        `/scratchpads/${encodeURIComponent(id)}/links`,
      ),
    list: (params: ScratchpadListParams) =>
      req<{ scratchpads: ScratchpadListItem[]; total: number }>(
        "GET",
        "/scratchpads",
        undefined,
        params,
      ),
    get: (id: string) => req<Scratchpad>("GET", `/scratchpads/${enc(id)}`),
    create: (data: CreateScratchpadInput) =>
      req<Scratchpad>("POST", "/scratchpads", { ...data, author: UI_AUTHOR }),
    update: (id: string, data: UpdateScratchpadInput) =>
      req<Scratchpad>("PATCH", `/scratchpads/${enc(id)}`, { ...data, author: UI_AUTHOR }),
    delete: (id: string, ttlDays = 30) =>
      req<Scratchpad | null>("DELETE", `/scratchpads/${enc(id)}?ttl_days=${ttlDays}`),
    restore: (id: string) => req<Scratchpad>("POST", `/scratchpads/${enc(id)}/restore`),
  },

  jobs: {
    nativeSession: (id: string, runId: string) =>
      req<{ session_id: string | null }>(
        "GET",
        `/jobs/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/session`,
      ),
    list: (params?: { enabled?: boolean; project_id?: string; limit?: number; offset?: number }) =>
      req<JobPage>(
        "GET",
        "/jobs",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    listAll: async (params?: {
      enabled?: boolean;
      project_id?: string;
      limit?: number;
    }): Promise<{ jobs: Job[] }> => {
      const jobs: Job[] = [];
      let offset = 0;
      while (true) {
        const page = await api.jobs.list({ ...params, limit: params?.limit ?? 100, offset });
        jobs.push(...page.jobs);
        if (page.next_offset == null) return { jobs };
        if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset)
          throw new Error("Invalid job pagination response");
        offset = page.next_offset;
      }
    },
    get: (id: string) => req<Job>("GET", `/jobs/${id}`),
    create: (data: CreateJobInput) => req<Job>("POST", "/jobs", data),
    update: (id: string, data: UpdateJobInput) => req<Job>("PATCH", `/jobs/${id}`, data),
    delete: (id: string) => req<null>("DELETE", `/jobs/${id}`),
    trigger: (id: string) => req<{ run_id: string }>("POST", `/jobs/${id}/trigger`),
    runs: (id: string, limit = 10) =>
      req<{ runs: JobRun[] }>("GET", `/jobs/${id}/runs`, undefined, { limit }),
    runLogs: (
      id: string,
      runId: string,
      params?: { stream?: "stdout" | "stderr"; limit?: number },
    ) =>
      req<{ logs: JobRunLog[] }>(
        "GET",
        `/jobs/${id}/runs/${runId}/logs`,
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
  },

  webhooks: {
    list: (project_id?: string) =>
      req<{ webhooks: ManagedWebhook[] }>("GET", "/webhooks", undefined, { project_id }),
    create: (data: CreateWebhookInput) =>
      req<ManagedWebhook & { secret: string }>("POST", "/webhooks", data),
    update: (id: string, data: Partial<CreateWebhookInput>) =>
      req<ManagedWebhook>("PATCH", `/webhooks/${id}`, data),
    delete: (id: string) => req<null>("DELETE", `/webhooks/${id}`),
    rotate: (id: string) => req<{ secret: string }>("POST", `/webhooks/${id}/rotate-secret`),
    deliveries: (id: string) =>
      req<{ deliveries: WebhookDelivery[] }>("GET", `/webhooks/${id}/deliveries`),
  },

  projects: {
    syncGithub: (id: string) =>
      req<GithubSyncState>("POST", `/projects/${encodeURIComponent(id)}/github-sync`),
    list: (params?: { status?: string; tag?: string; limit?: number; offset?: number }) =>
      req<ProjectPage>(
        "GET",
        "/projects",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    listAll: async (params?: {
      status?: string;
      tag?: string;
    }): Promise<{ projects: Project[] }> => {
      const projects: Project[] = [];
      let offset = 0;
      while (true) {
        const page = await api.projects.list({ ...params, limit: 100, offset });
        projects.push(...page.projects);
        if (page.next_offset == null) return { projects };
        if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset)
          throw new Error("Invalid project pagination response");
        offset = page.next_offset;
      }
    },
    get: (id: string) => req<Project>("GET", `/projects/${id}`),
    getByName: (name: string) =>
      req<Project>("GET", `/projects/by-name/${encodeURIComponent(name)}`),
    summary: (id: string) => req<ProjectSummary>("GET", `/projects/${id}/summary`),
    create: (data: CreateProjectInput) => req<Project>("POST", "/projects", data),
    update: (id: string, data: UpdateProjectInput) =>
      req<Project>("PATCH", `/projects/${id}`, data),
    delete: (id: string, ttlDays = 30) =>
      req<Project | null>("DELETE", `/projects/${id}?ttl_days=${ttlDays}`),
    restore: (id: string) => req<Project>("POST", `/projects/${id}/restore`),
    addComment: (id: string, content: string, author = "human") =>
      req<Comment>("POST", `/projects/${id}/comments`, { content, author }),
    listComments: (id: string) => req<{ comments: Comment[] }>("GET", `/projects/${id}/comments`),
  },

  monitors: {
    list: (sessionId: string, signal?: AbortSignal) =>
      req<{ monitors: Monitor[] }>(
        "GET",
        "/monitors",
        undefined,
        { session_id: sessionId },
        { signal },
      ),
    stop: (id: string) =>
      req<{ monitor: Monitor }>("POST", `/monitors/${encodeURIComponent(id)}/stop`),
  },
  sessions: {
    pullStatus: (id: string, url: string, signal?: AbortSignal) =>
      req<LinkedPullStatus>(
        "GET",
        `/sessions/live/${encodeURIComponent(id)}/pull-status?${new URLSearchParams({ url })}`,
        undefined,
        undefined,
        { signal },
      ),
    pullReview: (id: string, url: string) =>
      req<PullReview>(
        "GET",
        `/sessions/live/${encodeURIComponent(id)}/pull-review?${new URLSearchParams({ url })}`,
      ),
    postPullComment: (id: string, url: string, input: PullCommentInput) =>
      req<void>(
        "POST",
        `/sessions/live/${encodeURIComponent(id)}/pull-review/comments?${new URLSearchParams({ url })}`,
        input,
      ),
    artifacts: (id: string) =>
      req<SessionArtifacts>("GET", `/sessions/live/${encodeURIComponent(id)}/artifacts`),
    cacheUsage: (id: string) =>
      req<SessionCacheUsage>("GET", `/sessions/live/${encodeURIComponent(id)}/cache`),
    analytics: (id: string) =>
      req<ChatAnalytics>("GET", `/sessions/live/${encodeURIComponent(id)}/analytics`),
    archive: (params: {
      q?: string;
      project_id?: string;
      agent?: string;
      mode?: "auto" | "lexical" | "semantic" | "hybrid";
      offset?: number;
      limit?: number;
    }) => req<ArchiveSearchResult>("GET", "/sessions/archive", undefined, params),
    archiveUpload: (input: ArchiveUpload) =>
      req<{ session: ArchiveSession; outcome: string }>("POST", "/sessions/archive/upload", input),
    archiveIndex: (project_id?: string) =>
      req<{ indexed: number; failed: number; skipped: number }>("POST", "/sessions/archive/index", {
        project_id,
      }),
    archiveResume: (
      id: string,
      input: {
        revision?: number;
        repository?: string;
        branch?: string;
        commit?: string;
        subdirectory?: string;
      },
    ) => req<SessionHandoff>("POST", `/sessions/archive/${id}/resume`, input),
    sendPreview: (id: string) =>
      req<SessionSendPreview>("GET", `/sessions/live/${encodeURIComponent(id)}/send-preview`),
    sendTo: (id: string, input: SessionSendInput) =>
      req<SessionSend>("POST", `/sessions/live/${encodeURIComponent(id)}/send-to`, input),
    sends: (id: string) =>
      req<{ sends: SessionSend[] }>("GET", `/sessions/live/${encodeURIComponent(id)}/sends`),
    list: (params?: {
      agent?: string;
      job_run_id?: string;
      project_id?: string;
      order?: "asc" | "desc";
      limit?: number;
      offset?: number;
    }) =>
      req<{ sessions: Session[]; total: number }>(
        "GET",
        "/sessions",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    get: (id: string) => req<SessionDetail>("GET", `/sessions/${id}`),
    sync: () => req<{ results: SessionSyncResult[] }>("POST", "/sessions/live/sync"),
    search: (params: {
      q: string;
      agent?: string;
      project_id?: string;
      include_hidden?: boolean;
      limit?: number;
    }) =>
      req<SessionSearchResult>(
        "GET",
        "/sessions/live/search",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    transcript: (id: string, params?: { offset?: number; limit?: number; q?: string }) =>
      req<TranscriptPage>(
        "GET",
        `/sessions/live/${id}/transcript`,
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    live: (params?: {
      agent?: string;
      task_id?: string;
      project_id?: string;
      active?: boolean;
      include_hidden?: boolean;
      include_children?: boolean;
      limit?: number;
      ids?: string;
    }) =>
      req<{ sessions: LiveSession[] }>(
        "GET",
        "/sessions/live",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    liveOne: (id: string) => req<LiveSession>("GET", `/sessions/live/${encodeURIComponent(id)}`),
    update: (
      id: string,
      input: {
        project_id?: string;
        display_title?: string | null;
        hidden?: boolean;
      },
    ) => req<LiveSession>("PATCH", `/sessions/live/${id}`, input),
    associate: (id: string, association: SessionAssociation) =>
      req<LiveSession>("PATCH", `/sessions/live/${encodeURIComponent(id)}`, {
        association,
      }),
    lineage: (id: string) =>
      req<import("@orcai/core/session-messages").SessionLineage>(
        "GET",
        `/sessions/live/${encodeURIComponent(id)}/lineage`,
      ),
    subagents: (id: string) =>
      req<import("@orcai/core/session-messages").SessionSubagents>(
        "GET",
        `/sessions/live/${encodeURIComponent(id)}/subagents`,
      ),
    children: (id: string) =>
      req<{ sessions: import("@orcai/core/session-messages").SessionStatus[] }>(
        "GET",
        `/sessions/live/${encodeURIComponent(id)}/children`,
      ),
    stop: (id: string, cascade = true) =>
      req<import("@orcai/core/session-messages").SessionStatus>(
        "POST",
        `/sessions/live/${encodeURIComponent(id)}/stop`,
        undefined,
        { cascade: String(cascade) },
      ),
    messages: (id: string) =>
      req<{ messages: SessionMessage[] }>(
        "GET",
        `/sessions/live/${encodeURIComponent(id)}/messages`,
      ),
    sendMessage: (id: string, body: string) =>
      req<SessionMessageResult>("POST", `/sessions/live/${encodeURIComponent(id)}/messages`, {
        body,
      }),
    reportUiAction: (id: string, report: ChatUiActionReport) =>
      req<SessionMessageResult>(
        "POST",
        `/sessions/live/${encodeURIComponent(id)}/ui-actions`,
        report,
      ),
    cancelMessage: (messageId: string) =>
      req<SessionMessage>("POST", `/session-messages/${encodeURIComponent(messageId)}/cancel`),
    moveMessage: (messageId: string, direction: "up" | "down") =>
      req<SessionMessage>("POST", `/session-messages/${encodeURIComponent(messageId)}/move`, {
        direction,
      }),
    deliverMessage: (messageId: string) =>
      req<SessionMessage>("POST", `/session-messages/${encodeURIComponent(messageId)}/deliver`),
  },

  skills: {
    visibility: () => req<SkillVisibility>("GET", "/skills/settings/visibility"),
    setVisibility: (policy: SkillVisibilityUpdate) =>
      req<SkillVisibility>("PUT", "/skills/settings/visibility", policy),
    updateInstructions: (name: string, input: Omit<SkillUpdate, "skill_name">) =>
      req<SkillFull>("PUT", `/skills/${encodeURIComponent(name)}/instructions`, input),
    history: (name: string, scope: ScopeQuery = {}) =>
      req<{ changes: SkillChange[] }>(
        "GET",
        `/skills/${encodeURIComponent(name)}/history`,
        undefined,
        scope,
      ),
    revert: (
      name: string,
      input: {
        project_id: string | null;
        change_id: string;
        expected_change_id: string;
        reason: string;
      },
    ) => req<SkillFull>("POST", `/skills/${encodeURIComponent(name)}/revert`, input),

    discover: (source: string) => req<SkillDiscovery>("POST", "/skills/discover", { source }),
    import: (input: SkillImportInput) =>
      req<{ skills: SkillFull[] }>("POST", "/skills/import", input),
    origin: (name: string) =>
      req<SkillImportOrigin | null>("GET", `/skills/${encodeURIComponent(name)}/origin`),
    localAgents: (path?: string) =>
      req<{ agents: LocalSkillAgentListing[] }>(
        "GET",
        "/skills/local-agents",
        undefined,
        path ? { path } : undefined,
      ),
    projectFolders: () => req<{ projects: ProjectSkillRoot[] }>("GET", "/skills/project-folders"),
    importLocal: (skills: LocalSkillImportItem[], folder?: string) =>
      req<LocalSkillImportResult>("POST", "/skills/local-agents/import", {
        skills,
        ...(folder ? { folder } : {}),
      }),
    previewExport: (target: SkillExportTarget) =>
      req<SkillExportPlan>("POST", "/skills/export/preview", { target }),
    exportTo: (target: SkillExportTarget, names: string[], overwrite: string[]) =>
      req<SkillExportResult>("POST", "/skills/export", { target, names, overwrite }),
    delete: (name: string) => req<null>("DELETE", `/skills/${encodeURIComponent(name)}`),
    sync: (name: string, input: SkillSyncInput = {}) =>
      req<SkillSyncResult>("POST", `/skills/${encodeURIComponent(name)}/sync`, input),
    editFile: (name: string, input: { path: string; content: string; expectedContent: string }) =>
      req<SkillFull>("PUT", `/skills/${encodeURIComponent(name)}/file`, input),
    list: (params?: {
      q?: string;
      source?: "builtin" | "user";
      include_hidden?: boolean;
      reload?: boolean;
      project_id?: string;
      scope?: "global" | "all";
      limit?: number;
      offset?: number;
    }) =>
      req<{
        skills: SkillMeta[];
        broken: BrokenAgent[];
        total: number;
        offset: number;
        limit: number;
        next_offset: number | null;
      }>(
        "GET",
        "/skills",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
    get: (name: string, ref?: string, scope: ScopeQuery = {}) =>
      req<SkillFull | SkillRefContent>("GET", `/skills/${encodeURIComponent(name)}`, undefined, {
        ...scope,
        ref,
      }),
    projects: (name: string) =>
      req<{ project_ids: string[] }>("GET", `/skills/${encodeURIComponent(name)}/projects`),
    setProjects: (name: string, project_ids: string[]) =>
      req<{ project_ids: string[] }>("PUT", `/skills/${encodeURIComponent(name)}/projects`, {
        project_ids,
      }),
    create: (data: CreateSkillInput) => req<SkillFull>("POST", "/skills", data),
  },
  agents: {
    list: () => req<{ agents: AgentProfile[]; broken: BrokenAgent[] }>("GET", "/agents"),
    get: (id: string) => req<AgentFull>("GET", `/agents/${encodeURIComponent(id)}`),
    create: (input: { id: string; content: string }) => req<AgentFull>("POST", "/agents", input),
    delete: (id: string) => req<null>("DELETE", `/agents/${encodeURIComponent(id)}`),
    update: (id: string, input: { content: string; expectedRaw: string; expectedPath: string }) =>
      req<AgentFull>("PUT", `/agents/${encodeURIComponent(id)}`, input),
  },
  agentPackages: {
    delete: (name: string, expectedRevision: string) =>
      req<null>("DELETE", `/agent-packages/${encodeURIComponent(name)}`, { expectedRevision }),
    acquire: (source: string) =>
      req<{ token: string; source: string; packages: PackageDiscovery["packages"] }>(
        "POST",
        "/agent-packages/acquire",
        { source },
      ),
    importAcquired: (input: { token: string; path: string }) =>
      req<PackageFull>("POST", "/agent-packages/import-acquired", input),
    list: () => req<{ packages: PackageMeta[]; broken: BrokenAgent[] }>("GET", "/agent-packages"),
    get: (name: string, ref?: string) =>
      req<(PackageFull & { revision?: string }) | SkillRefContent>(
        "GET",
        `/agent-packages/${encodeURIComponent(name)}`,
        undefined,
        ref ? { ref } : undefined,
      ),
    create: (input: {
      name: string;
      content: string;
      files: SkillFileInput[];
      format?: "apm" | "agent-plugin";
      skills?: string[];
      imported?: boolean;
    }) => req<PackageFull>("POST", "/agent-packages", input),
    update: (
      name: string,
      input: {
        content: string;
        files: SkillFileInput[];
        expectedRevision: string;
        skills?: string[];
      },
    ) => req<PackageFull>("PUT", `/agent-packages/${encodeURIComponent(name)}`, input),
    discover: (source: string) =>
      req<PackageDiscovery>("POST", "/agent-packages/discover", { source }),
    importGit: (input: {
      source: string;
      commit: string;
      path: string;
      format: "apm" | "agent-plugin";
    }) => req<PackageFull>("POST", "/agent-packages/import-git", input),
    exportArtifact: (name: string) =>
      req<{ filename: string; content: string; format: string }>(
        "POST",
        `/agent-packages/${encodeURIComponent(name)}/export`,
      ),
  },
  agentSetups: {
    list: () => req<{ setups: AgentSetup[]; broken: BrokenAgent[] }>("GET", "/agent-setups"),
    create: (input: AgentSetup) => req<AgentSetup>("POST", "/agent-setups", input),
    command: (input: AgentSetup) =>
      req<{ command: string; shell: string; notice: string }>(
        "POST",
        "/agent-setups/command",
        input,
      ),
  },
  packageTools: {
    list: (host?: string | null) =>
      req<{ apm: boolean; skills: boolean; bun: boolean }>(
        "GET",
        "/package-tools",
        undefined,
        host === undefined ? undefined : { host: host ?? "" },
      ),
  },

  audit: {
    list: (
      scope: Omit<ScopeQuery, "scope"> & {
        scope?: "global" | "all";
        entity_type?: string;
        limit?: number;
        snapshot?: "preview" | "full";
      } = {},
    ) => req<{ entries: AuditEntry[] }>("GET", "/audit", undefined, scope),
  },
  notifications: {
    list: (
      query: {
        limit?: number;
        offset?: number;
        unread?: boolean;
        action?: boolean;
        project_id?: string;
      } = {},
    ) => req<NotificationPage>("GET", "/notifications", undefined, query),
    update: (id: string, update: NotificationUpdate) =>
      req<OrcNotification>("PATCH", `/notifications/${encodeURIComponent(id)}`, update),
    markSessionRead: (session_id: string) =>
      req<{ ok: true }>("POST", "/notifications/read", undefined, { session_id }),
    markAllRead: (projectId?: string) =>
      req<{ ok: true }>("POST", "/notifications/read", undefined, { project_id: projectId }),
  },

  kb: {
    list: (opts: { scope?: KbScope; project_id?: string } = {}) =>
      req<{ knowledge_bases: KnowledgeBase[] }>("GET", "/kb/bases", undefined, opts),
    get: (id: string) => req<KnowledgeBase>("GET", `/kb/bases/${enc(id)}`),
    create: (input: KbCreate) => req<KnowledgeBase>("POST", "/kb/bases", input),
    update: (id: string, input: KbUpdate) =>
      req<KnowledgeBase>("PATCH", `/kb/bases/${enc(id)}`, input),
    remove: (id: string) => req<null>("DELETE", `/kb/bases/${enc(id)}`),
    usage: (id: string) => req<KbUsageStats>("GET", `/kb/bases/${enc(id)}/usage`),
    maintenance: (id: string) => req<KbMaintenanceQueue>("GET", `/kb/bases/${enc(id)}/maintenance`),
    documents: (kbId: string) => req<KbDocumentListing>("GET", `/kb/bases/${enc(kbId)}/documents`),
    createDocument: (kbId: string, input: KbDocumentCreate) =>
      req<KbDocument>("POST", `/kb/bases/${enc(kbId)}/documents`, input),
    bulk: (kbId: string, input: KbBulkAction) =>
      req<KbBulkResult>("POST", `/kb/bases/${enc(kbId)}/bulk`, input),
    manageLabel: (kbId: string, input: KbLabelManage) =>
      req<{ updated: number; failures: { id: string; error: string }[] }>(
        "POST",
        `/kb/bases/${enc(kbId)}/labels/manage`,
        input,
      ),
    exportOkf: async (kbId: string): Promise<Blob> => {
      const res = await apiFetch(`/kb/bases/${enc(kbId)}/export/okf`);
      if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status, null);
      return res.blob();
    },
    uploadAsset: async (kbId: string, file: File): Promise<{ path: string; name: string }> => {
      const form = new FormData();
      form.set("file", file, file.name || "image.png");
      const res = await apiFetch(`/kb/bases/${enc(kbId)}/assets`, {
        method: "POST",
        body: form,
      });
      if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status, null);
      return (await res.json()) as { path: string; name: string };
    },
    /** XHR rather than fetch so the UI can show per-file upload progress. */
    upload: (
      kbId: string,
      input: {
        file: File;
        title?: string;
        path?: string;
        labels?: string[];
        document_id?: string;
        expected_revision?: number;
      },
      onProgress?: (fraction: number) => void,
    ) => {
      const form = new FormData();
      form.set("file", input.file, input.file.name);
      if (input.title) form.set("title", input.title);
      if (input.path) form.set("path", input.path);
      if (input.labels?.length) form.set("labels", input.labels.join(","));
      if (input.document_id) form.set("document_id", input.document_id);
      if (input.expected_revision !== undefined)
        form.set("expected_revision", String(input.expected_revision));
      return new Promise<KbDocument>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", `${getApiUrl()}/kb/bases/${enc(kbId)}/upload`);
        xhr.withCredentials = true;
        for (const [k, v] of Object.entries({ ...authHeaders(), ...activeApiHeaders() }))
          xhr.setRequestHeader(k, v);
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress?.(e.loaded / e.total);
        };
        xhr.onerror = () => reject(new ApiError("Upload failed: network error", 0, null));
        xhr.onload = () => {
          let json: unknown = null;
          try {
            json = JSON.parse(xhr.responseText);
          } catch {
            // Non-JSON bodies only come from proxies; the status carries the failure.
          }
          if (xhr.status >= 200 && xhr.status < 300) return resolve(json as KbDocument);
          const e = (json ?? {}) as { error?: unknown; code?: unknown };
          reject(
            new ApiError(
              typeof e.error === "string" ? e.error : `HTTP ${xhr.status}`,
              xhr.status,
              typeof e.code === "string" ? e.code : null,
            ),
          );
        };
        xhr.send(form);
      });
    },
    document: (id: string, opts: { heading?: string } = {}) =>
      req<KbDocumentWithContent>("GET", `/kb/documents/${enc(id)}`, undefined, opts),
    updateDocument: (id: string, input: KbDocumentUpdate) =>
      req<KbDocument>("PATCH", `/kb/documents/${enc(id)}`, input),
    trash: (kbId: string) => req<KbTrashItem[]>("GET", `/kb/bases/${enc(kbId)}/trash`),
    undelete: (id: string) => req<KbDocument>("POST", `/kb/documents/${enc(id)}/undelete`),
    purge: (item: KbTrashItem, confirm: string) =>
      req<null>("POST", `/kb/documents/${enc(item.id)}/purge`, {
        confirm,
        deleted_at: item.deleted_at,
      }),
    removeDocument: (id: string) => req<null>("DELETE", `/kb/documents/${enc(id)}`),
    revisions: (id: string) =>
      req<{ revisions: KbRevision[] }>("GET", `/kb/documents/${enc(id)}/revisions`),
    revision: (id: string, revision: number) =>
      req<KbRevision & { content: string | null }>(
        "GET",
        `/kb/documents/${enc(id)}/revisions/${revision}`,
      ),
    /** The original upload as a Blob (fetched, not linked, so it carries the session). */
    original: async (id: string) => {
      const res = await apiFetch(`/kb/documents/${enc(id)}/original`);
      if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status, null);
      return res.blob();
    },
    reparse: (id: string) => req<KbDocument>("POST", `/kb/documents/${enc(id)}/reparse`),
    documentUsage: (id: string) => req<KbUsageStats>("GET", `/kb/documents/${enc(id)}/usage`),
    citation: (handle: string) => req<KbDocumentWithContent>("GET", `/kb/citations/${enc(handle)}`),
    comments: (
      kbId: string,
      filter: { document_id?: string; status?: KbCommentStatus; limit?: number } = {},
    ) =>
      req<{ comments: KbComment[]; counts: KbCommentCounts }>(
        "GET",
        `/kb/bases/${enc(kbId)}/comments`,
        undefined,
        filter,
      ),
    addComment: (kbId: string, input: KbCommentCreate) =>
      req<KbComment>("POST", `/kb/bases/${enc(kbId)}/comments`, input),
    closeComment: (id: string, input: KbCommentClose) =>
      req<KbComment>("POST", `/kb/comments/${enc(id)}/close`, input),
    reopenComment: (id: string) => req<KbComment>("POST", `/kb/comments/${enc(id)}/reopen`),
    digestTemplate: () => req<{ instructions: string }>("GET", "/kb/digest-template"),
    digest: (kbId: string) =>
      req<{ digest: KbDigest | null }>("GET", `/kb/bases/${enc(kbId)}/digest`),
    setDigest: (kbId: string, input: KbDigestSet) =>
      req<KbDigest>("PUT", `/kb/bases/${enc(kbId)}/digest`, input),
    removeDigest: (kbId: string, confirm: string) =>
      req<null>("DELETE", `/kb/bases/${enc(kbId)}/digest`, undefined, { confirm }),
    runDigest: (kbId: string) =>
      req<{ run_id: string }>("POST", `/kb/bases/${enc(kbId)}/digest/run`),
    digestRuns: (kbId: string, limit?: number) =>
      req<{ runs: KbDigestRun[] }>("GET", `/kb/bases/${enc(kbId)}/digest/runs`, undefined, {
        limit,
      }),
    search: (input: KbSearchRequest, project_id?: string) =>
      req<KbSearchResult>("POST", "/kb/search", input, { project_id }),
    sources: (kbId: string) =>
      req<{ sources: (KbSource & { document_count: number })[] }>(
        "GET",
        `/kb/bases/${enc(kbId)}/sources`,
      ),
    addSource: (kbId: string, input: { root_path: string; pattern?: string }) =>
      req<{ source: KbSource; scan: KbSourceScan }>(
        "POST",
        `/kb/bases/${enc(kbId)}/sources`,
        input,
      ),
    scanSource: (id: string) => req<KbSourceScan>("POST", `/kb/sources/${enc(id)}/scan`),
    removeSource: (id: string) => req<null>("DELETE", `/kb/sources/${enc(id)}`),
    status: () => req<KbStatus>("GET", "/kb/status"),
    settings: () => req<KbSettings>("GET", "/kb/settings"),
    updateSettings: (patch: KbSettingsPatch) => req<KbSettings>("PATCH", "/kb/settings", patch),
    parsers: () => req<{ parsers: KbParserInfo[]; docling: KbDoclingState }>("GET", "/kb/parsers"),
    installDocling: () => req<KbDoclingState>("POST", "/kb/parsers/docling/install"),
    uninstallDocling: () => req<null>("DELETE", "/kb/parsers/docling"),
  },

  tags: {
    list: (params?: { resource_type?: "task" | "project" | "memory" }) =>
      req<{ tags: { name: string; count: number; resource_type: string }[] }>(
        "GET",
        "/tags",
        undefined,
        params as Record<string, string | number | boolean | undefined>,
      ),
  },

  terminals: {
    list: (host?: string | null) =>
      req<TerminalsInfo>("GET", "/terminals", undefined, { host: host === null ? "" : host }),
    create: (data: CreateTerminalInput) => req<Terminal>("POST", "/terminals", data),
    get: (id: string) => req<Terminal>("GET", `/terminals/${encodeURIComponent(id)}`),
    rename: (id: string, name: string) =>
      req<Terminal>("PATCH", `/terminals/${encodeURIComponent(id)}`, { name }),
    remove: (id: string) => req<null>("DELETE", `/terminals/${encodeURIComponent(id)}`),
    ticket: (id: string) =>
      req<{ ticket: string; expires_in: number }>(
        "POST",
        `/terminals/${encodeURIComponent(id)}/ticket`,
      ),
    browse: (
      path?: string,
      host?: string | null,
      options?: { filter?: string; offset?: number; signal?: AbortSignal },
    ) => {
      const remote = remoteTarget(host);
      return req<HostDirectoryListing>(
        "GET",
        remote ? `/remote-hosts/${remote.id}/browse` : "/terminals/browse",
        undefined,
        {
          path,
          host: remote ? (remote.host ?? "") : host === null ? "" : host,
          filter: options?.filter || undefined,
          offset: options?.offset || undefined,
        },
        { signal: options?.signal },
      );
    },
    createFolder: (host: string | null, parent: string, name: string) => {
      const remote = remoteTarget(host);
      if (remote)
        return req<{ path: string }>("POST", `/remote-hosts/${remote.id}/browse/folders`, {
          host: remote.host,
          parent,
          name,
        });
      return req<{ path: string }>("POST", "/terminals/browse/folders", { host, parent, name });
    },
  },

  workspaces: {
    list: (params: { project_id?: string; path?: string } = {}) =>
      req<{ workspaces: WorkspaceRecord[] }>("GET", "/workspaces", undefined, params),
    byPath: async (path: string): Promise<WorkspaceRecord | null> => {
      const result = await req<{ workspaces: WorkspaceRecord[] }>("GET", "/workspaces", undefined, {
        path,
      });
      return result.workspaces[0] ?? null;
    },
  },

  ssh: {
    get: () => req<SshState>("GET", "/ssh"),
    select: (host: string | null, remote_port?: number | null) =>
      req<SshState>("PUT", "/ssh", {
        host,
        ...(remote_port !== undefined ? { remote_port } : {}),
      }),
    test: (host?: string) => req<SshTest>("POST", "/ssh/test", host ? { host } : {}),
  },

  remoteHosts: {
    list: () => req<{ hosts: RemoteHost[] }>("GET", "/remote-hosts"),
    save: (draft: RemoteHostDraft) => req<{ hosts: RemoteHost[] }>("POST", "/remote-hosts", draft),
    remove: (id: string) =>
      req<{ hosts: RemoteHost[] }>("DELETE", `/remote-hosts/${encodeURIComponent(id)}`),
    test: (id: string) =>
      req<{ ok: boolean; version: string | null; error: string | null }>(
        "POST",
        `/remote-hosts/${encodeURIComponent(id)}/test`,
      ),
    targets: (id: string) =>
      req<{ host: string | null; hosts: string[] }>(
        "GET",
        `/remote-hosts/${encodeURIComponent(id)}/hosts`,
      ),
    projects: (id: string) =>
      req<{ projects: { name: string; git_remote_url: string | null; scope: string | null }[] }>(
        "GET",
        `/remote-hosts/${encodeURIComponent(id)}/projects`,
      ),
  },

  git: {
    status: (id: string) =>
      req<GitStatus>("GET", `/terminals/${encodeURIComponent(id)}/git/status`),
    diff: (id: string, staged: boolean, path?: string) =>
      req<{ diff: string; truncated: boolean }>(
        "GET",
        `/terminals/${encodeURIComponent(id)}/git/diff`,
        undefined,
        { staged: staged ? "1" : "0", path },
      ),
    terminalWorktrees: (id: string) =>
      req<WorktreeListing>("GET", `/terminals/${encodeURIComponent(id)}/git/worktrees`),
    stage: (id: string, paths: string[]) =>
      req<null>("POST", `/terminals/${encodeURIComponent(id)}/git/stage`, {
        paths,
      }),
    switchBranch: (id: string, branch: string) =>
      req<null>("POST", `/terminals/${encodeURIComponent(id)}/git/switch`, {
        branch,
      }),
    checkoutGithub: (id: string) =>
      req<GithubFeed>("GET", `/terminals/${encodeURIComponent(id)}/git/github`),
    pullReview: (id: string, number: number) =>
      req<PullReview>("GET", `/terminals/${encodeURIComponent(id)}/git/pulls/${number}`),
    postPullComment: (id: string, number: number, body: PullCommentInput) =>
      req<null>("POST", `/terminals/${encodeURIComponent(id)}/git/pulls/${number}/comments`, body),
    saveFile: (id: string, path: string, content: string, original: string) =>
      req<null>("PUT", `/terminals/${encodeURIComponent(id)}/files`, {
        path,
        content,
        original,
      }),
    files: (id: string, path: string, showIgnored = false) =>
      req<{
        root: string;
        path: string;
        entries: { name: string; path: string; directory: boolean; ignored?: boolean }[] | null;
        content: string | null;
        binary: boolean;
        truncated: boolean;
      }>("GET", `/terminals/${encodeURIComponent(id)}/files`, undefined, {
        path,
        ...(showIgnored ? { ignored: "1" } : {}),
      }),
    resolveFile: (id: string, target: string) =>
      req<{ path: string; directory: boolean }>(
        "GET",
        `/terminals/${encodeURIComponent(id)}/files/resolve`,
        undefined,
        { target },
      ),
    commit: (id: string, message: string) =>
      req<null>("POST", `/terminals/${encodeURIComponent(id)}/git/commit`, {
        message,
      }),
    addWorktree: (id: string) =>
      req<{ path: string }>("POST", `/terminals/${encodeURIComponent(id)}/git/worktrees`),
    githubIssue: (url: string) =>
      req<{ title: string; state: "open" | "closed"; state_reason: string | null }>(
        "GET",
        "/github/issue",
        undefined,
        { url },
      ),
    issueRepositories: (project_id: string | undefined, signal: AbortSignal) =>
      req<GithubIssueRepositories>(
        "GET",
        "/github/issue-repositories",
        undefined,
        { project_id },
        { signal },
      ),
    createIssue: (input: GithubIssueCreate) =>
      req<GithubIssueCreated>("POST", "/github/new-issue", input),
    newIssueOptions: (repo: string, project_id: string | undefined, signal: AbortSignal) =>
      req<GithubIssueOptions>(
        "GET",
        "/github/new-issue/options",
        undefined,
        { repo, project_id },
        { signal },
      ),
    searchGithubIssues: (q: string, project_id: string | undefined, signal: AbortSignal) =>
      req<GithubIssueSearch>(
        "GET",
        "/github/issue-search",
        undefined,
        { q, project_id },
        { signal },
      ),
    issueDiscussion: (url: string, page: number, signal: AbortSignal) =>
      req<GithubIssueDiscussion>(
        "GET",
        "/github/issue-detail",
        undefined,
        { url, page },
        { signal },
      ),
    issueRelated: (url: string, signal: AbortSignal) =>
      req<GithubIssueRelated>(
        "GET",
        "/github/issue-detail/related",
        undefined,
        { url },
        { signal },
      ),
    issueOptions: (url: string, signal: AbortSignal) =>
      req<GithubIssueOptions>(
        "GET",
        "/github/issue-detail/options",
        undefined,
        { url },
        { signal },
      ),
    editIssue: (url: string, edit: GithubIssueEdit, expected: string) =>
      req<GithubIssueDiscussion["issue"]>("PATCH", "/github/issue-detail", edit, { url, expected }),
    postIssueComment: (url: string, body: string) =>
      req<GithubIssueComment>("POST", "/github/issue-detail/comment", { body }, { url }),
    githubItems: (filter: string, project_id?: string) =>
      req<GithubFeed>("GET", "/github/items", undefined, {
        filter,
        project_id,
      }),
    registry: (project_id?: string) =>
      req<{
        repos: WorktreeListing[];
        errors: { cwd: string; error: string }[];
      }>("GET", "/git/registry", undefined, { project_id }),
    registryPulls: (project_id?: string) =>
      req<{
        auth: "gh" | "token" | "none";
        repos: { root: string; repo: string; pulls: Record<string, BranchPull> }[];
        errors: { repo: string; error: string }[];
      }>("GET", "/git/registry/pulls", undefined, { project_id }),
    cleanup: (items: { cwd: string; path: string; delete_branch?: boolean }[]) =>
      req<{
        results: { path: string; removed: boolean; error: string | null }[];
      }>("POST", "/git/worktrees/cleanup", { items }),
    worktrees: (cwd: string, host?: string | null) =>
      req<WorktreeListing>("GET", "/git/worktrees", undefined, {
        cwd,
        host: host === null ? "" : host,
      }),
    branches: (cwd: string, host?: string | null) =>
      req<GitBranchListing>("GET", "/git/branches", undefined, {
        cwd,
        host: host === null ? "" : host,
      }),
    removeWorktree: (data: { cwd: string; path: string; force?: boolean; host?: string | null }) =>
      req<null>("POST", "/git/worktrees/remove", data),
  },

  speech: {
    status: () =>
      req<{ available: boolean; max_bytes: number; voice_mode: boolean }>("GET", "/speech/status"),
    settings: () => req<SpeechSettings>("GET", "/speech/settings"),
    saveSettings: (data: { language?: string; voice?: string }) =>
      req<SpeechSettings>("PATCH", "/speech/settings", data),
    voiceTicket: (threadId: string) =>
      req<{ ticket: string; expires_in: number }>(
        "POST",
        `/chat/threads/${encodeURIComponent(threadId)}/voice/ticket`,
      ),
    transcribe: async (audio: Blob, signal?: AbortSignal) => {
      const form = new FormData();
      form.set("audio", audio, "dictation.wav");
      const res = await apiFetch("/speech/transcribe", { method: "POST", body: form, signal });
      const json = (await res.json().catch(() => ({}))) as {
        text?: string;
        error?: unknown;
        code?: unknown;
      };
      if (!res.ok)
        throw new ApiError(
          typeof json.error === "string" ? json.error : `HTTP ${res.status}`,
          res.status,
          typeof json.code === "string" ? json.code : null,
        );
      return json.text ?? "";
    },
  },
};

export type SpeechVoiceOption = {
  id: string;
  name: string;
  language?: string;
  gender?: string;
};

export type SpeechSettings = {
  language: string;
  voice: string;
  voices: SpeechVoiceOption[];
  voice_source: "provider" | "catalog" | "none";
};
