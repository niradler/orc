import type { LoopPosition } from "@orcai/core/flow";
import type { GithubSyncConfig, GithubSyncState, GithubTaskSync } from "@orcai/core/github-sync";
import type { JobAction, WebhookSubscription } from "@orcai/core/job-actions";
import type { JobEnvironment, JobSettings } from "@orcai/core/job-settings";
import type { WorkspaceEnvironment, WorkspaceSetupStatus } from "@orcai/core/workspace-settings";

export type {
  ChannelCondition,
  ChannelConnection,
  ChannelInbound,
  ChannelMessage,
  ChannelPairingView,
  ChannelProviderInfo,
  ChannelReceipt,
  ChannelRoute,
  ChannelSend,
  ChannelTarget,
  ChannelView,
} from "@orcai/core/channels";

export type { JobAction, WebhookSubscription } from "@orcai/core/job-actions";
export type {
  NotificationDelivery,
  NotificationFilter,
  NotificationForwardingPolicy,
  NotificationPage,
  NotificationUpdate,
  OrcNotification,
} from "@orcai/core/notifications";
export type {
  ArchiveSearchResult,
  ArchiveSession,
  ArchiveUpload,
  ArchiveUploadInput,
} from "@orcai/core/session-archive";

import type { components, paths } from "./openapi.gen.js";

export type ProjectPage = components["schemas"]["ProjectPage"];
export type GithubIssueCreate = NonNullable<
  paths["/api/github/new-issue"]["post"]["requestBody"]
>["content"]["application/json"];
export type GithubIssueCreated =
  paths["/api/github/new-issue"]["post"]["responses"][201]["content"]["application/json"];
export type GithubIssueRepositories =
  paths["/api/github/issue-repositories"]["get"]["responses"][200]["content"]["application/json"];
export type GithubIssueDiscussion =
  paths["/api/github/issue-detail"]["get"]["responses"][200]["content"]["application/json"];
export type GithubIssueRelated =
  paths["/api/github/issue-detail/related"]["get"]["responses"][200]["content"]["application/json"];
export type GithubIssueOptions =
  paths["/api/github/issue-detail/options"]["get"]["responses"][200]["content"]["application/json"];
export type GithubIssueEdit = NonNullable<
  paths["/api/github/issue-detail"]["patch"]["requestBody"]
>["content"]["application/json"];
export type GithubIssueSearch =
  paths["/api/github/issue-search"]["get"]["responses"][200]["content"]["application/json"];
export type GithubIssueComment =
  paths["/api/github/issue-detail/comment"]["post"]["responses"][201]["content"]["application/json"];
export type LinkedPullStatus = components["schemas"]["LinkedPullStatus"];
export type SessionArtifacts = components["schemas"]["SessionArtifacts"];
export type JobPage = components["schemas"]["JobPage"];

export type SetupStatus = components["schemas"]["SetupStatus"];
export type SetupAgent = components["schemas"]["SetupAgent"];
export type SetupProjectSuggestion = components["schemas"]["SetupProjectSuggestion"];

export type PullReview = components["schemas"]["PullReview"];
export type PullCommentInput = components["schemas"]["PullCommentInput"];

export type { ScopeQuery } from "@orcai/core/scope";
export type {
  Scratchpad,
  ScratchpadContentUrl,
  ScratchpadCreate,
  ScratchpadKind,
  ScratchpadListItem,
  ScratchpadUpdate,
} from "@orcai/core/scratchpad";
export type { SkillUpdate } from "@orcai/core/skill-update";
export type AuditEntry = components["schemas"]["AuditEntry"];
export type SkillChange = components["schemas"]["SkillChange"];
export type {
  SessionHandoff,
  SessionHandoffInput,
  SessionHandoffUpload,
} from "@orcai/core/session-handoff";
export type {
  SessionMessage,
  SessionMessageCreate,
  SessionMessageResult,
} from "@orcai/core/session-messages";
export type { SessionSend, SessionSendInput, SessionSendPreview } from "@orcai/core/session-send";
export type {
  LocalSkill,
  LocalSkillAgentListing,
  LocalSkillImportItem,
  LocalSkillImportResult,
  SkillDiscovery,
  SkillExportPlan,
  SkillExportPlanItem,
  SkillExportResult,
  SkillExportTarget,
  SkillImportInput,
  SkillImportOrigin,
  SkillMatch,
  SkillSyncInput,
  SkillSyncResult,
} from "@orcai/core/skill-import-types";

export type TaskStatus =
  | "todo"
  | "queued"
  | "doing"
  | "review"
  | "changes_requested"
  | "blocked"
  | "done"
  | "paused"
  | "cancelled";
export type TaskPriority = "low" | "normal" | "high" | "critical";
export type TaskType = "feature" | "bug" | "research" | "ops" | "chore" | "coordination";
export type TaskExecutionMode = "solo" | "pair" | "parallel" | "handoff";
export type TaskLinkType =
  | "blocks"
  | "blocked_by"
  | "relates_to"
  | "duplicates"
  | "clones"
  | "subtask_of"
  | "parent_of";
export type JobTriggerType =
  | "one-shot"
  | "cron"
  | "watch"
  | "webhook"
  | "task"
  | "manual"
  | "bridge-msg";
export type JobStatus = "pending" | "running" | "success" | "failed" | "cancelled" | "skipped";
export type JobOverlap = "skip" | "queue" | "kill";

export type TaskGitLinks = {
  git_repo?: string | null;
  git_branch?: string | null;
  git_worktree?: string | null;
  github_issue?: string | null;
  github_pr?: string | null;
};

export type Task = TaskGitLinks & {
  github_sync?: GithubTaskSync | null;
  id: string;
  project_id: string | null;
  title: string;
  body: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  progress: number;
  due_at: string | null;
  tags: string[] | null;
  author: string;
  claimed_by: string | null;
  claim_expires_at: string | null;
  skill_name: string | null;
  required_review: boolean;
  agent_backend: string | null;
  max_review_rounds: number;
  flow_name?: string | null;
  flow_override?: unknown;
  comments_count?: number;
  created_at: string;
  updated_at: string;
};

export type Comment = {
  id: string;
  resource_type: "task" | "project" | "job" | "memory";
  resource_id: string;
  content: string;
  author: string;
  created_at: string;
};

export type Memory = components["schemas"]["Memory"];
export type MemoryListItem = components["schemas"]["MemoryListItem"];
export type MemoryChange = components["schemas"]["MemoryChange"];
export type MemoryListSort = "reads" | "recent" | "priority";
export type NativeMemorySource = components["schemas"]["NativeMemorySource"];
export type ProjectSkillRoot = components["schemas"]["ProjectSkillRoot"];
export type NativeMemory = components["schemas"]["NativeMemory"];
export type MemoryImportPreview = components["schemas"]["MemoryImportPreview"];
export type MemoryImportResult = components["schemas"]["MemoryImportResult"];
export type MemoryExportItem = components["schemas"]["MemoryExportItem"];
export type MemoryExportPlan = components["schemas"]["MemoryExportPlan"];
export type MemoryExportResult = components["schemas"]["MemoryExportResult"];

export type Job = {
  system?: boolean;
  schedule_timezone?: string;
  settings?: JobSettings | null;
  environment?: JobEnvironment;
  working_dir?: string | null;
  action?: JobAction;
  webhooks?: WebhookSubscription[];
  id: string;
  project_id: string | null;
  name: string;
  description: string | null;
  command: string;
  trigger_type: JobTriggerType;
  cron_expr: string | null;
  enabled: boolean;
  timeout_secs: number;
  max_retries: number;
  overlap: "skip" | "queue" | "kill";
  notify_on: "never" | "failure" | "always";
  run_count: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
};

export type JobRun = {
  native_session_id?: string | null;
  task_id?: string | null;
  session_id?: string | null;
  id: string;
  job_id: string;
  status: JobStatus;
  trigger_by: string | null;
  started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  error_msg: string | null;
  retry_num: number;
  retry_of: string | null;
  retry_at: string | null;
  created_at: string;
};

/** A finished run from triggering with sync; `result` is stdout parsed as JSON, else null. */
export type JobRunResult = {
  run_id: string;
  status: JobStatus;
  exit_code: number | null;
  error_msg: string | null;
  stdout: string | null;
  stderr: string | null;
  result: unknown;
};

/** A sync trigger whose run outlasted the wait; it keeps running. */
export type JobRunStillRunning = { run_id: string; status: JobStatus };

export type SessionEvent = {
  id: string;
  type: string;
  priority: number;
  data: unknown;
  created_at: string;
};

export type Session = {
  id: string;
  agent: string | null;
  agent_version: string | null;
  project_id: string | null;
  job_run_id: string | null;
  summary: string | null;
  tokens_used: number | null;
  created_at: string;
  updated_at: string;
};

export type LiveSessionStatus = "idle" | "running" | "stopped" | "error";
export type LiveSession = {
  handoff?: { id: string; branch: string; commit: string; status: "ready" | "resumed" } | null;
  send?: {
    id: string;
    status: "preparing" | "ready" | "error";
    host_label: string;
    host_url: string;
    remote_session_id: string | null;
    error: string | null;
  } | null;
  id: string;
  agent: string;
  session_id: string | null;
  chat_thread_id?: string;
  parent_id?: string | null;
  spawned_from_id?: string | null;
  starter?: { id: string; title: string | null; project_id: string | null } | null;
  name: string | null;
  summary: string | null;
  tokens_used: number | null;
  tokens_estimated: boolean;
  transcript_pending?: boolean;
  model?: string | null;
  permission_mode?: string | null;
  cwd: string | null;
  host: string | null;
  pid: number | null;
  status: LiveSessionStatus;
  waiting_for_human?: boolean;
  waiting_for?: {
    reason: "permission" | "question" | "dialog";
    tool: string | null;
  } | null;
  background_work?: boolean;
  /** Child sessions and native subagents with a turn in flight. */
  working_children?: number;
  /** Child sessions parked on a human question or approval. */
  waiting_children?: number;
  automatic?: boolean;
  hidden?: boolean;
  renamed?: boolean;
  project_id: string | null;
  task: { id: string; title: string; status: string } | null;
  last_activity_at: string | null;
  created_at: string;
};

export type LiveSessionHit = LiveSession & {
  score: number;
  matched: string[];
  snippets: string[];
};
export type SessionSearchResult = {
  rg: boolean;
  ms: number;
  hits: LiveSessionHit[];
};

export type TranscriptBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | {
      type: "tool_use";
      name: string;
      input: string;
      id?: string;
      result?: string;
      isError?: boolean;
    }
  | { type: "tool_result"; text: string; forId?: string; isError?: boolean };
export type TranscriptTurn = {
  index: number;
  outcome?: "interrupted" | "failed" | "completed";
  role: "user" | "assistant" | "tool" | "system" | "compaction";
  time: string | null;
  blocks: TranscriptBlock[];
};
export type TranscriptPage = {
  total: number;
  offset: number;
  matches: number[];
  turns: TranscriptTurn[];
};

export type SessionSyncResult = {
  backend: string;
  seen: number;
  ms: number;
  error?: string;
};

export type SessionDetail = Session & {
  events: SessionEvent[];
  snapshot: string | null;
};

export type ProjectStatus = "active" | "archived" | "paused";
export type Project = {
  learnings_enabled?: boolean;
  github_sync?: GithubSyncConfig | null;
  github_sync_state?: GithubSyncState | null;
  upload_directory?: string | null;
  id: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  scope: string | null;
  host?: string | null;
  git_remote_url: string | null;
  tags: string[] | null;
  obsidian_path: string | null;
  max_workers: number | null;
  workspace: WorkspaceEnvironment;
  archived_at?: string | null;
  delete_after?: string | null;
  created_at: string;
  updated_at: string;
};

export type WorkspaceRecord = {
  worktree_path: string;
  project_id: string | null;
  repo_root: string | null;
  git_branch: string | null;
  host: string | null;
  setup_status: WorkspaceSetupStatus;
  setup_output: string | null;
  setup_started_at: number | null;
  setup_ended_at: number | null;
  port_base: number | null;
  port_count: number | null;
  preview_url: string | null;
  dev_terminal_id: string | null;
  created_at: number;
  updated_at: number;
};

export type ProjectSummary = {
  project: Project;
  tasks: { total: number; by_status: Record<string, number> };
  memories: number;
  jobs: number;
};

export type HealthResponse = components["schemas"]["HealthResponse"];
export type IntegrationConnection = components["schemas"]["IntegrationConnection"];
export type IntegrationConnectionDetail = components["schemas"]["IntegrationConnectionDetail"];
export type IntegrationConnectionSource = components["schemas"]["IntegrationConnectionSource"];
export type IntegrationPrompt = components["schemas"]["IntegrationPrompt"];
export type IntegrationPromptList = components["schemas"]["IntegrationPromptList"];
export type IntegrationPromptResult = components["schemas"]["IntegrationPromptResult"];
export type IntegrationRefreshResult = components["schemas"]["IntegrationRefreshResult"];
export type IntegrationTestResult = components["schemas"]["IntegrationTestResult"];
export type IntegrationAuthorization = components["schemas"]["IntegrationAuthorization"];
export type IntegrationResource = components["schemas"]["IntegrationResource"];
export type IntegrationResourceContents = components["schemas"]["IntegrationResourceContents"];
export type IntegrationResourceList = components["schemas"]["IntegrationResourceList"];
export type IntegrationResourceTemplate = components["schemas"]["IntegrationResourceTemplate"];
export type IntegrationTool = components["schemas"]["IntegrationTool"];
export type IntegrationToolDetail = components["schemas"]["IntegrationToolDetail"];
export type IntegrationToolResult = components["schemas"]["IntegrationToolResult"];
export type RestartResponse = components["schemas"]["RestartResponse"];
export type SystemAbout = components["schemas"]["SystemAbout"];

export type CreateTaskInput = TaskGitLinks & {
  title: string;
  body?: string;
  project_id?: string;
  status?: "todo" | "doing" | "blocked";
  priority?: TaskPriority;
  due_at?: string;
  tags?: string[];
  author?: string;
  skill_name?: string;
  required_review?: boolean;
  agent_backend?: string;
  max_review_rounds?: number;
  flow_name?: string;
  flow_override?: Record<string, unknown>;
};

export type UpdateTaskInput = TaskGitLinks & {
  title?: string;
  body?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  progress?: number;
  due_at?: string | null;
  tags?: string[] | null;
  project_id?: string | null;
  skill_name?: string | null;
  required_review?: boolean;
  agent_backend?: string | null;
  max_review_rounds?: number;
  claimed_by?: string | null;
  flow_name?: string | null;
  flow_override?: Record<string, unknown> | null;
};

export type TaskClaimInput = {
  actor: string;
  ttl_minutes?: number;
  branch?: string;
  note?: string;
  force?: boolean;
};

export type TaskCheckpointInput = {
  author?: string;
  summary: string;
  progress?: number;
  status?: "doing" | "blocked" | "review" | "changes_requested";
  next_action?: string;
  context_refs?: string[];
  branch?: string;
  release_claim?: boolean;
};

export type TaskHandoffInput = {
  from_actor: string;
  to_actor: string;
  summary: string;
  progress?: number;
  next_action?: string;
  context_refs?: string[];
  branch?: string;
  force?: boolean;
};

export type CreateMemoryInput = components["schemas"]["CreateMemory"];
/** Fields to change on a memory; identity (project_id, name) is passed separately. */
export type UpdateMemoryInput = Omit<components["schemas"]["UpdateMemory"], "project_id">;

export type CreateJobInput = {
  settings?: JobSettings;
  environment?: JobEnvironment;
  working_dir?: string;
  action?: JobAction;
  webhooks?: WebhookSubscription[];
  name: string;
  enabled?: boolean;
  project_id?: string | null;
  description?: string;
  command?: string;
  trigger_type: JobTriggerType;
  cron_expr?: string;
  watch_path?: string;
  timeout_secs?: number;
  max_retries?: number;
  overlap?: "skip" | "queue" | "kill";
  notify_on?: "never" | "failure" | "always";
  env_vars?: Record<string, string>;
};

export type UpdateJobInput = {
  settings?: JobSettings;
  environment?: JobEnvironment;
  working_dir?: string;
  action?: JobAction;
  webhooks?: WebhookSubscription[];
  name?: string;
  description?: string;
  command?: string;
  trigger_type?: JobTriggerType;
  cron_expr?: string;
  watch_path?: string;
  timeout_secs?: number;
  max_retries?: number;
  overlap?: "skip" | "queue" | "kill";
  notify_on?: "never" | "failure" | "always";
  enabled?: boolean;
  env_vars?: Record<string, string>;
  project_id?: string | null;
};

export type SkillSource = "builtin" | "user";

export type {
  AgentFull,
  AgentProfile,
  BrokenAgent,
  PackageFull,
  PackageMeta,
} from "@orcai/core/primitive-types";

export type SkillVisibility = { hidden_builtins: string[]; hidden_skills: string[] };
/** `turn_on` names skills received switched off that may be used from now on. */
export type SkillVisibilityUpdate = Partial<SkillVisibility> & { turn_on?: string[] };

export type SkillMeta = {
  project_ids?: string[];
  score?: number;
  discovery_hidden?: boolean;
  /** Received from another ORC and not turned on yet. */
  off?: boolean;
  mutation?: { id: string; project_id: string | null; updated_at: number; author: string };
  name: string;
  description: string;
  source: SkillSource;
  path: string;
  metadata: Record<string, unknown>;
};

export type SkillRef = {
  name: string;
  path: string;
};

export type SkillFull = SkillMeta & {
  content: string;
  references: SkillRef[];
  files: SkillRef[];
};

export type SkillRefContent = {
  name: string;
  path: string;
  content: string;
  encoding: "utf8" | "base64";
};

export type SkillFileInput = {
  path: string;
  content: string;
  encoding?: "utf8" | "base64" | undefined;
};

export type CreateSkillInput = {
  name: string;
  content: string;
  files?: SkillFileInput[] | undefined;
};

export type TaskLink = {
  id: string;
  from_task_id: string;
  to_task_id: string;
  link_type: TaskLinkType;
  created_at: string;
};

export type JobRunLog = {
  id: number;
  run_id: string;
  ts: string;
  stream: "stdout" | "stderr";
  line: string;
};

export type CreateTaskLinkInput = {
  to_task_id: string;
  link_type: TaskLinkType;
};

export type CreateProjectInput = {
  learnings_enabled?: boolean;
  github_sync?: { enabled: boolean; status_labels?: GithubSyncConfig["status_labels"] } | null;
  upload_directory?: string | null;
  name: string;
  description?: string;
  status?: ProjectStatus;
  scope?: string;
  host?: string | null;
  git_remote_url?: string | null;
  tags?: string[];
  obsidian_path?: string;
  max_workers?: number;
  workspace?: WorkspaceEnvironment;
};

export type UpdateProjectInput = {
  learnings_enabled?: boolean;
  github_sync?: { enabled: boolean; status_labels?: GithubSyncConfig["status_labels"] } | null;
  upload_directory?: string | null;
  name?: string;
  description?: string | null;
  status?: ProjectStatus;
  scope?: string | null;
  host?: string | null;
  git_remote_url?: string | null;
  tags?: string[] | null;
  obsidian_path?: string | null;
  max_workers?: number | null;
  workspace?: WorkspaceEnvironment;
};

export type ApiError = { error: string; code: string };

export type ApiResult<T> = { data: T; error: null } | { data: null; error: ApiError };

export type AgentBackendKind = "in-process" | "cli" | "http";

export type AgentBackendInfo = {
  capabilities: import("@orcai/core/types").AgentCapabilities;
  name: string;
  kind: AgentBackendKind;
  /** Whether sessions on this backend can enforce an explicit tool whitelist. */
  tool_allowlist: boolean;
  available: boolean;
  error: string | null;
  requires: string;
  target: string | null;
  source: string | null;
  version: string | null;
};

export type FlowSource = "builtin" | "user" | "project";

export type FlowMeta = {
  name: string;
  description: string;
  source: FlowSource;
  path: string | null;
  version: number;
  entry: string;
  node_count: number;
  edge_count: number;
  shadows: FlowSource | null;
};

export type FlowFull = FlowMeta & {
  definition: Record<string, unknown>;
};

export type BrokenFlow = {
  name: string;
  path: string;
  errors: string[];
};

export type FlowNodeRun = {
  loop?: LoopPosition;
  node_id: string;
  node_kind: string;
  attempt: number;
  retry: number;
  status: string;
  outcome: string | null;
  summary: string | null;
  error: string | null;
  gateway_session_id: string | null;
  cwd: string | null;
  worktree_branch: string | null;
  /** A queued or human-parked node has no `started_at`; this is its only clock. */
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
};

export type FlowRun = {
  id: string;
  task_id: string;
  flow_name: string;
  flow_source: string;
  status: string;
  halt_reason: string | null;
  halt_description: string | null;
  active: { nodeId: string; attempt: number }[];
  visits: Record<string, number>;
  node_executions: number;
  vars: Record<string, unknown>;
  started_at: number;
  ended_at: number | null;
  definition: Record<string, unknown> | null;
  nodes: FlowNodeRun[];
};

export type TaskFlowRunSummary = Pick<
  FlowRun,
  "id" | "task_id" | "flow_name" | "flow_source" | "status" | "started_at"
> & { task_title: string };

export type CreateFlowInput = {
  definition: Record<string, unknown>;
  overwrite?: boolean;
  shadow_builtin?: boolean;
};

export type AttachFlowInput = {
  name?: string;
  definition?: Record<string, unknown> | null;
  start?: boolean;
};

export type ResumeFlowInput = {
  outcome: string;
  summary?: string;
  vars?: Record<string, unknown>;
  author?: string;
};

export type GoalBudget = {
  iterations: number;
  tokens?: number;
  hours: number;
};

export type GoalSpec = {
  objective: string;
  check: string;
  metric_pattern?: string;
  agents: string[];
  budget: GoalBudget;
  stall_limit: number;
  skill?: string;
  project_id?: string;
  task_id?: string;
};

export type GoalRunStatus = {
  status: "active" | "passed" | "halted" | "stopped";
  iteration: number;
  stage: number;
  stall: number;
  tokens_used: number;
  last_check: { exit: number | null; metric: number | null; output: string | null } | null;
  halt_reason: string | null;
  started_at: number | null;
  ended_at: number | null;
};

export type Goal = {
  id: string;
  task_id: string;
  flow_run_id: string | null;
  objective: string;
  spec: GoalSpec;
  status: "active" | "stopped";
  run: GoalRunStatus | null;
  created_at: number;
  updated_at: number;
};

export type GoalCheckVisit = {
  attempt: number;
  retry: number;
  outcome: string | null;
  summary: string | null;
  started_at: number | null;
  ended_at: number | null;
};

export type CreateGoalInput = {
  objective: string;
  check: string;
  metric_pattern?: string;
  agents?: string[];
  budget?: Partial<GoalBudget>;
  stall_limit?: number;
  skill?: string;
  project_id?: string;
  task_id?: string;
};
