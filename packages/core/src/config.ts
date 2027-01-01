import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  AssistantSettingsSchema,
  ChatSettingsSchema,
  ComposerProfilesSchema,
  FavoriteModelsSchema,
  IdleCompactionPolicySchema,
} from "./chat.js";
import { AGENT_ID_PATTERN, ProviderPathsSchema } from "./coding-agents.js";
import { orcHome, userHome } from "./home.js";
import { McpSettingsSchema } from "./mcp-settings.js";
import { monitorPreferenceFields } from "./monitors.js";
import { PortProxyConfigSchema } from "./port-proxy.js";
import { StoredProvidersSchema } from "./providers.js";
import { decryptSecret, encryptSecret, isEncryptedSecret } from "./secrets.js";
import { ModelPricingMapSchema } from "./usage.js";

export function localAgentBinary(name: string): string | null {
  const paths = loadConfig().preferences.provider_paths;
  let target = (name === "claude" || name === "codex" ? paths?.[name] : undefined) || name;
  if (target.startsWith("~/") || target.startsWith("~\\"))
    target = join(userHome(), target.slice(2));
  return Bun.which(target, { PATH: process.env.PATH ?? "" });
}

const ShellArgumentSchema = z.string().refine((value) => !value.includes("\0"), {
  message: "Shell arguments cannot contain NUL",
});
const ShellCommandSchema = z.union([
  ShellArgumentSchema,
  z
    .tuple([
      z
        .string()
        .min(1)
        .refine((value) => !value.includes("\0")),
    ])
    .rest(ShellArgumentSchema)
    .refine((argv) => argv.length <= 64, "Shell commands support at most 64 arguments"),
]);

export const SpeechProviderConfigSchema = z.object({
  api_key: z.string().optional(),
  base_url: z.string().optional(),
  model: z.string().optional(),
});

const SpeechProviderSchema = z.enum(["openai", "groq", "qwen"]);
const TtsProviderSchema = z.enum(["openai", "qwen"]);
const SpeechSiteSchema = z.object({
  provider: SpeechProviderSchema.optional(),
  model: z.string().optional(),
});

export const SpeechConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: SpeechProviderSchema.default("openai"),
  language: z.string().default(""),
  openai: SpeechProviderConfigSchema.default({}),
  groq: SpeechProviderConfigSchema.default({}),
  qwen: SpeechProviderConfigSchema.default({}),
  dictation: SpeechSiteSchema.default({}),
  voice_mode: SpeechSiteSchema.extend({
    silence_ms: z.number().int().min(200).max(5000).default(800),
    threshold_db: z.number().min(-90).max(0).default(-45),
  }).default({ silence_ms: 800, threshold_db: -45 }),
});

export const TtsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: TtsProviderSchema.default("openai"),
  voice: z.string().default(""),
  mode: z.enum(["voice_only", "always"]).default("voice_only"),
  max_text_len: z.number().int().min(0).default(0),
  openai: SpeechProviderConfigSchema.default({}),
  qwen: SpeechProviderConfigSchema.default({}),
  voice_mode: z
    .object({
      provider: TtsProviderSchema.optional(),
      model: z.string().optional(),
      voice: z.string().optional(),
    })
    .default({}),
});

const defaultDbPath = () => join(orcHome(), "orc.db");

export const REMOTE_HOST_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Stored length: an encrypted 8192-character value at up to three bytes per character. */
const STORED_SECRET_MAX = 33_000;

export const RemoteHostSchema = z.object({
  id: z.string().regex(REMOTE_HOST_ID),
  label: z.string().trim().min(1).max(200),
  url: z
    .string()
    .url()
    .max(2048)
    .refine((value) => /^https?:\/\//.test(value), "remote host url must be http(s)"),
  token: z.string().max(STORED_SECRET_MAX).default(""),
  headers: z
    .array(z.object({ name: z.string().min(1).max(256), value: z.string().max(STORED_SECRET_MAX) }))
    .max(32)
    .default([]),
});
export type RemoteHost = z.infer<typeof RemoteHostSchema>;

export const OrcConfigSchema = z.object({
  port_proxy: PortProxyConfigSchema.optional(),
  idle_compaction: IdleCompactionPolicySchema.extend({
    providers: z.record(z.string(), IdleCompactionPolicySchema).optional(),
    projects: z.record(z.string(), IdleCompactionPolicySchema).optional(),
    excluded_sessions: z.array(z.uuid()).optional(),
  }).optional(),
  providers: StoredProvidersSchema.optional(),
  assistant: AssistantSettingsSchema.partial().optional(),
  assistant_state: z
    .object({
      project_id: z.string().optional(),
      seeded_jobs: z.array(z.string()).optional(),
    })
    .optional(),
  preferences: z
    .object({
      theme: z.enum(["dark", "light"]).optional(),
      terminal_font: z.string().max(200).optional(),
      attention_retention_hours: z.number().int().min(1).max(8760).optional(),
      ...monitorPreferenceFields,
      /** Days of finished job, flow and stopped gateway history to keep. */
      job_history_retention_days: z.number().int().min(1).max(3650).optional(),
      /** Days of answered human requests and finished MCP tasks to keep. */
      request_retention_days: z.number().int().min(1).max(3650).optional(),
      /** Soft database size limit in MB; 0 disables the check. */
      database_size_limit_mb: z.number().int().min(0).max(1_000_000).optional(),
      /** Over the limit: "warn" only, or "prune" terminal history in one pass. */
      database_size_action: z.enum(["warn", "prune"]).optional(),
      /** Grace days between a pad's expiry and its permanent purge. */
      scratchpad_expiry_grace_days: z.number().int().min(1).max(3650).optional(),
      notify_external_sessions: z.boolean().optional(),
      notification_retention_days: z.number().int().min(1).max(3650).optional(),
      audit_retention_days: z.number().int().min(1).max(3650).optional(),
      ai_session_titles: z.boolean().optional(),
      chat: ChatSettingsSchema.optional(),
      favorite_models: FavoriteModelsSchema.optional(),
      composer_profiles: ComposerProfilesSchema.optional(),
      agents: z.array(z.string().regex(AGENT_ID_PATTERN)).max(64).optional(),
      provider_paths: ProviderPathsSchema.optional(),
      model_pricing: ModelPricingMapSchema.optional(),
      setup_dismissed: z.boolean().optional(),
    })
    .default({}),
  skills: z
    .object({
      hidden_builtins: z.array(z.string().min(1).max(64)).max(512).default([]),
      hidden_skills: z.array(z.string().min(1).max(64)).max(512).default([]),
    })
    .default({ hidden_builtins: [], hidden_skills: [] }),
  github: z.object({ token: z.string().optional() }).default({}),
  db: z
    .object({
      path: z.string().default(() => defaultDbPath()),
    })
    .default(() => ({ path: defaultDbPath() })),

  api: z
    .object({
      port: z.number().int().default(7700),
      host: z.string().default("127.0.0.1"),
      secret: z.string().optional(),
      /** Lifetime of the signed browser session cookie minted from the secret. */
      session_days: z.number().int().min(1).max(365).default(30),
      /** Browser origins allowed to call the API with credentials; empty keeps it same-origin. */
      cors_origins: z
        .array(z.url().transform((url) => new URL(url).origin))
        .max(20)
        .default([]),
    })
    .default({ port: 7700, host: "127.0.0.1", session_days: 30, cors_origins: [] }),

  terminals: z
    .object({
      enabled: z.boolean().default(true),
      max: z.number().int().min(1).max(64).default(8),
      shell: ShellCommandSchema.optional(),
      scrollback_bytes: z.number().int().min(0).default(524288),
      allow_without_secret: z.boolean().default(false),
    })
    .default({
      enabled: true,
      max: 8,
      scrollback_bytes: 524288,
      allow_without_secret: false,
    }),

  ssh: z
    .object({
      host: z
        .string()
        .regex(
          /^[A-Za-z0-9_.@][A-Za-z0-9_.@-]*$/,
          "ssh.host must be a Host alias from ~/.ssh/config",
        )
        .optional(),
      remote_port: z.number().int().min(1).max(65535).optional(),
      connect_timeout_secs: z.number().int().min(1).max(120).default(10),
    })
    .default({ connect_timeout_secs: 10 }),

  remote_hosts: z.array(RemoteHostSchema).default([]),

  mcp: z
    .object({
      transport: z.enum(["stdio", "http"]).default("stdio"),
      port: z.number().int().default(7701),
      ...McpSettingsSchema.shape,
    })
    .prefault({}),

  runner: z
    .object({
      default_timeout_secs: z.number().int().default(300),
      max_concurrent_jobs: z.number().int().default(5),
      log_retention_days: z.number().int().default(30),
    })
    .default({
      default_timeout_secs: 300,
      max_concurrent_jobs: 5,
      log_retention_days: 30,
    }),

  context: z
    .object({
      snapshot_max_bytes: z.number().int().default(2048),
      layer1_task_limit: z.number().int().default(10),
      layer1_memory_limit: z.number().int().default(30),
    })
    .default({
      snapshot_max_bytes: 2048,
      layer1_task_limit: 10,
      layer1_memory_limit: 30,
    }),

  memory: z
    .object({
      // Memories are short facts; anything longer is a skill.
      max_content_chars: z.number().int().min(1).default(800),
    })
    .default({ max_content_chars: 800 }),

  knowledge: z
    .object({
      /** Managed KB storage (originals, projections, artifacts, index.db). Empty = beside orc.db. */
      root: z.string().default(""),
      default_limit: z.number().int().min(1).max(50).default(10),
      /** "auto" = built-in basic parser, Docling for PDF/images once installed and enabled. */
      parser: z.string().min(1).default("auto"),
      parser_timeout_secs: z.number().int().min(5).max(3600).default(300),
      parser_concurrency: z.number().int().min(1).max(8).default(2),
      docling_enabled: z.boolean().default(true),
      max_upload_bytes: z
        .number()
        .int()
        .min(1024)
        .default(100 * 1024 * 1024),
      usage_retention_days: z.number().int().min(1).max(3650).default(180),
      session_embeddings: z.boolean().default(false),
      embedding: z
        .object({
          provider: z.enum(["none", "ollama", "openai"]).default("none"),
          base_url: z.string().optional(),
          model: z.string().optional(),
          dimensions: z.number().int().min(8).max(8192).optional(),
          api_key: z.string().optional(),
          batch_size: z.number().int().min(1).max(512).default(32),
          timeout_secs: z.number().int().min(1).max(600).default(60),
        })
        .default({ provider: "none", batch_size: 32, timeout_secs: 60 }),
    })
    .default({
      root: "",
      default_limit: 10,
      parser: "auto",
      parser_timeout_secs: 300,
      parser_concurrency: 2,
      docling_enabled: true,
      max_upload_bytes: 100 * 1024 * 1024,
      usage_retention_days: 180,
      session_embeddings: false,
      embedding: { provider: "none", batch_size: 32, timeout_secs: 60 },
    }),

  rules: z
    .object({
      enabled: z.boolean().default(true),
      retention_days: z.number().int().min(1).max(3650).default(30),
      max_decision_rows: z.number().int().min(1000).max(1_000_000).default(200_000),
    })
    .default({ enabled: true, retention_days: 30, max_decision_rows: 200_000 }),

  agent_output: z
    .object({
      max_message_bytes: z
        .number()
        .int()
        .min(1024 * 1024)
        .default(64 * 1024 * 1024),
      max_turn_bytes: z
        .number()
        .int()
        .min(1024 * 1024)
        .default(8 * 1024 * 1024),
    })
    .default({ max_message_bytes: 64 * 1024 * 1024, max_turn_bytes: 8 * 1024 * 1024 }),

  agent_loop: z
    .object({
      enabled: z.boolean().default(false),
      poll_interval_minutes: z.number().int().min(1).default(5),
      max_workers: z.number().int().min(1).default(1),
      default_backend: z.string().default("claude"),
      acp_commands: z
        .record(
          z
            .string()
            .regex(/^[a-z][a-z0-9-]{0,31}$/)
            .refine(
              (id) =>
                ![
                  "claude",
                  "codex",
                  "acp",
                  "acpx",
                  "claude-cli",
                  "codex-cli",
                  "agentapi",
                  "a2a",
                ].includes(id),
              "Use a distinct ACP agent ID, such as codex-acp",
            ),
          z
            .object({
              command: z
                .string()
                .min(1)
                .max(4096)
                .refine(
                  (value) =>
                    !Array.from(value).some((char) => [0, 10, 13].includes(char.charCodeAt(0))),
                  "Command cannot contain control characters",
                ),
              args: z
                .array(
                  z
                    .string()
                    .max(4096)
                    .refine(
                      (value) =>
                        !Array.from(value).some((char) => [0, 10, 13].includes(char.charCodeAt(0))),
                      "Arguments cannot contain control characters",
                    ),
                )
                .max(64)
                .default([]),
            })
            .strict(),
        )
        .optional(),
      session_idle_timeout_minutes: z.number().int().min(1).default(20),
      session_max_lifetime_minutes: z.number().int().min(1).default(120),
      worker_auto_approve: z.boolean().default(true),
      // Flow run for a task that names none. Every task runs a flow graph;
      // orc-default reproduces the original build → review → done pipeline.
      default_flow: z.string().default("orc-default"),
      // Flow for a task a human moves straight to `review`.
      review_flow: z.string().default("orc-review-only"),
      // Times a single flow node may be re-queued after an infrastructure
      // failure (idle timeout, lifetime cap, backend crash) before the graph is
      // told it failed. Retries do not consume the flow's loop budget.
      max_node_retries: z.number().int().min(0).max(10).default(2),
      // Flow runs one task may go through before it is parked for a human. A
      // terminal that sets `changes_requested` makes the task eligible again, so
      // without this a reject-loop flow could restart forever.
      max_flow_runs_per_task: z.number().int().min(1).max(100).default(6),
    })
    .default({
      enabled: false,
      poll_interval_minutes: 5,
      max_workers: 1,
      default_backend: "claude",
      session_idle_timeout_minutes: 20,
      session_max_lifetime_minutes: 120,
      worker_auto_approve: true,
      default_flow: "orc-default",
      review_flow: "orc-review-only",
      max_node_retries: 2,
      max_flow_runs_per_task: 6,
    }),

  speech: SpeechConfigSchema.default({
    enabled: false,
    provider: "openai",
    language: "",
    openai: {},
    groq: {},
    qwen: {},
    dictation: {},
    voice_mode: { silence_ms: 800, threshold_db: -45 },
  }),
  tts: TtsConfigSchema.default({
    enabled: false,
    provider: "openai",
    voice: "",
    mode: "voice_only",
    max_text_len: 0,
    openai: {},
    qwen: {},
    voice_mode: {},
  }),

  activeProject: z.string().optional(),
});

export type OrcConfig = z.infer<typeof OrcConfigSchema>;

function resolvePath(p: string): string {
  if (p.startsWith("~/")) return join(userHome(), p.slice(2));
  return p;
}

function loadJsonFile(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof result[k] === "object" &&
      result[k] !== null
    ) {
      result[k] = deepMerge(result[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      result[k] = v;
    }
  }
  return result;
}

function fromEnv(): Record<string, unknown> {
  const env: Record<string, unknown> = {};
  if (process.env.ORC_RULES_ENABLED !== undefined)
    env.rules = { enabled: process.env.ORC_RULES_ENABLED === "true" };
  if (process.env.ORC_ACTIVE_PROJECT !== undefined)
    env.activeProject = process.env.ORC_ACTIVE_PROJECT;

  if (process.env.ORC_DB_PATH) env.db = { path: process.env.ORC_DB_PATH };

  const api: Record<string, unknown> = {};
  if (process.env.ORC_API_PORT) api.port = Number(process.env.ORC_API_PORT);
  if (process.env.ORC_API_HOST) api.host = process.env.ORC_API_HOST;
  if (process.env.ORC_API_SECRET !== undefined) api.secret = process.env.ORC_API_SECRET;
  if (process.env.ORC_API_SESSION_DAYS) api.session_days = Number(process.env.ORC_API_SESSION_DAYS);
  if (process.env.ORC_API_CORS_ORIGINS !== undefined)
    api.cors_origins = process.env.ORC_API_CORS_ORIGINS.split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
  if (Object.keys(api).length) env.api = api;

  const terminals: Record<string, unknown> = {};
  if (process.env.ORC_GITHUB_TOKEN) env.github = { token: process.env.ORC_GITHUB_TOKEN };
  if (process.env.ORC_TERMINALS_ENABLED)
    terminals.enabled = ["1", "true"].includes(process.env.ORC_TERMINALS_ENABLED);
  if (process.env.ORC_TERMINALS_SHELL) terminals.shell = process.env.ORC_TERMINALS_SHELL;
  if (process.env.ORC_TERMINALS_ALLOW_WITHOUT_SECRET)
    terminals.allow_without_secret = ["1", "true"].includes(
      process.env.ORC_TERMINALS_ALLOW_WITHOUT_SECRET,
    );
  if (Object.keys(terminals).length) env.terminals = terminals;

  const ssh: Record<string, unknown> = {};
  if (process.env.ORC_SSH_HOST !== undefined) ssh.host = process.env.ORC_SSH_HOST || undefined;
  if (process.env.ORC_SSH_REMOTE_PORT) ssh.remote_port = Number(process.env.ORC_SSH_REMOTE_PORT);
  if (Object.keys(ssh).length) env.ssh = ssh;

  const runner: Record<string, unknown> = {};
  if (process.env.ORC_RUNNER_TIMEOUT)
    runner.default_timeout_secs = Number(process.env.ORC_RUNNER_TIMEOUT);
  if (process.env.ORC_RUNNER_MAX_JOBS)
    runner.max_concurrent_jobs = Number(process.env.ORC_RUNNER_MAX_JOBS);
  if (process.env.ORC_RUNNER_LOG_DAYS)
    runner.log_retention_days = Number(process.env.ORC_RUNNER_LOG_DAYS);
  if (Object.keys(runner).length) env.runner = runner;

  const context: Record<string, unknown> = {};
  if (process.env.ORC_SNAPSHOT_MAX_BYTES)
    context.snapshot_max_bytes = Number(process.env.ORC_SNAPSHOT_MAX_BYTES);
  if (process.env.ORC_LAYER1_TASKS)
    context.layer1_task_limit = Number(process.env.ORC_LAYER1_TASKS);
  if (process.env.ORC_LAYER1_MEMORIES)
    context.layer1_memory_limit = Number(process.env.ORC_LAYER1_MEMORIES);
  if (Object.keys(context).length) env.context = context;

  const agentOutput: Record<string, unknown> = {};
  if (process.env.ORC_AGENT_MAX_MESSAGE_BYTES)
    agentOutput.max_message_bytes = Number(process.env.ORC_AGENT_MAX_MESSAGE_BYTES);
  if (process.env.ORC_AGENT_MAX_TURN_BYTES)
    agentOutput.max_turn_bytes = Number(process.env.ORC_AGENT_MAX_TURN_BYTES);
  if (Object.keys(agentOutput).length) env.agent_output = agentOutput;

  const knowledge: Record<string, unknown> = {};
  if (process.env.ORC_KNOWLEDGE_ROOT) knowledge.root = process.env.ORC_KNOWLEDGE_ROOT;
  if (process.env.ORC_KNOWLEDGE_PARSER) knowledge.parser = process.env.ORC_KNOWLEDGE_PARSER;
  const embedding: Record<string, unknown> = {};
  if (process.env.ORC_KNOWLEDGE_EMBEDDING_PROVIDER)
    embedding.provider = process.env.ORC_KNOWLEDGE_EMBEDDING_PROVIDER;
  if (process.env.ORC_KNOWLEDGE_EMBEDDING_URL)
    embedding.base_url = process.env.ORC_KNOWLEDGE_EMBEDDING_URL;
  if (process.env.ORC_KNOWLEDGE_EMBEDDING_MODEL)
    embedding.model = process.env.ORC_KNOWLEDGE_EMBEDDING_MODEL;
  if (process.env.ORC_KNOWLEDGE_EMBEDDING_API_KEY)
    embedding.api_key = process.env.ORC_KNOWLEDGE_EMBEDDING_API_KEY;
  if (Object.keys(embedding).length) knowledge.embedding = embedding;
  if (Object.keys(knowledge).length) env.knowledge = knowledge;

  const agent_loop: Record<string, unknown> = {};
  if (process.env.ORC_AGENT_LOOP_ENABLED)
    agent_loop.enabled = process.env.ORC_AGENT_LOOP_ENABLED === "true";
  if (process.env.ORC_AGENT_LOOP_POLL_INTERVAL)
    agent_loop.poll_interval_minutes = Number(process.env.ORC_AGENT_LOOP_POLL_INTERVAL);
  if (process.env.ORC_AGENT_LOOP_MAX_WORKERS)
    agent_loop.max_workers = Number(process.env.ORC_AGENT_LOOP_MAX_WORKERS);
  if (process.env.ORC_AGENT_LOOP_DEFAULT_BACKEND)
    agent_loop.default_backend = process.env.ORC_AGENT_LOOP_DEFAULT_BACKEND;
  if (process.env.ORC_AGENT_LOOP_IDLE_TIMEOUT)
    agent_loop.session_idle_timeout_minutes = Number(process.env.ORC_AGENT_LOOP_IDLE_TIMEOUT);
  if (process.env.ORC_AGENT_LOOP_MAX_LIFETIME)
    agent_loop.session_max_lifetime_minutes = Number(process.env.ORC_AGENT_LOOP_MAX_LIFETIME);
  if (process.env.ORC_AGENT_LOOP_AUTO_APPROVE)
    agent_loop.worker_auto_approve = process.env.ORC_AGENT_LOOP_AUTO_APPROVE === "true";
  if (process.env.ORC_AGENT_LOOP_DEFAULT_FLOW)
    agent_loop.default_flow = process.env.ORC_AGENT_LOOP_DEFAULT_FLOW;
  if (process.env.ORC_AGENT_LOOP_REVIEW_FLOW)
    agent_loop.review_flow = process.env.ORC_AGENT_LOOP_REVIEW_FLOW;
  if (process.env.ORC_AGENT_LOOP_MAX_NODE_RETRIES)
    agent_loop.max_node_retries = Number(process.env.ORC_AGENT_LOOP_MAX_NODE_RETRIES);
  if (process.env.ORC_AGENT_LOOP_MAX_FLOW_RUNS)
    agent_loop.max_flow_runs_per_task = Number(process.env.ORC_AGENT_LOOP_MAX_FLOW_RUNS);
  if (Object.keys(agent_loop).length) env.agent_loop = agent_loop;

  const speech: Record<string, unknown> = {};
  if (process.env.ORC_SPEECH_PROVIDER) speech.provider = process.env.ORC_SPEECH_PROVIDER;
  if (process.env.ORC_SPEECH_LANGUAGE) speech.language = process.env.ORC_SPEECH_LANGUAGE;
  if (process.env.ORC_OPENAI_API_KEY) speech.openai = { api_key: process.env.ORC_OPENAI_API_KEY };
  if (process.env.ORC_GROQ_API_KEY) speech.groq = { api_key: process.env.ORC_GROQ_API_KEY };
  if (process.env.ORC_QWEN_API_KEY) speech.qwen = { api_key: process.env.ORC_QWEN_API_KEY };
  if (Object.keys(speech).length) {
    speech.enabled = true;
    env.speech = speech;
  }

  const tts: Record<string, unknown> = {};
  if (process.env.ORC_TTS_PROVIDER) tts.provider = process.env.ORC_TTS_PROVIDER;
  if (process.env.ORC_TTS_VOICE) tts.voice = process.env.ORC_TTS_VOICE;
  if (process.env.ORC_TTS_MODE) tts.mode = process.env.ORC_TTS_MODE;
  if (Object.keys(tts).length) {
    tts.enabled = true;
    env.tts = tts;
  }

  return env;
}

export function configuredApiSecret(secret: string | undefined | null): string | undefined {
  const value = typeof secret === "string" ? secret.trim() : "";
  return value || undefined;
}

/**
 * Host a client on this machine dials for a configured API bind address: a
 * wildcard bind is reached on loopback, and an IPv6 literal keeps the URL
 * brackets that `host:port` needs. "localhost" is dialled as written because
 * Bun may bind it to ::1 only.
 */
export function dialableHost(host: string): string {
  const target = ["0.0.0.0", "::", "[::]", ""].includes(host) ? "127.0.0.1" : host;
  return target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;
}

/**
 * Origin of the local ORC API (no trailing slash or `/api`) for clients on this host.
 * `ORC_API_BASE` wins (set for agents on remote exec hosts); a wildcard bind address
 * is dialled on loopback.
 */
export function resolveApiBase(config?: Pick<OrcConfig, "api">): string {
  const env = process.env.ORC_API_BASE?.trim();
  if (env) return env.replace(/\/+$/, "").replace(/\/api$/, "");
  const { host, port } = (config ?? loadConfig()).api;
  return `http://${dialableHost(host)}:${port}`;
}

/** Human-facing links only. API calls and signed transfers keep their transport origin. */
export function resolveDashboardBase(requestOrigin?: string): string {
  const config = loadConfig();
  return config.port_proxy?.dashboard_origin ?? requestOrigin ?? resolveApiBase(config);
}

let _config: OrcConfig | null = null;

export function loadConfig(overrides?: Partial<OrcConfig>): OrcConfig {
  if (_config && !overrides) return _config;

  const globalPath = globalConfigPath();
  const localConfigPath = join(process.cwd(), ".orc", "config.json");

  let raw: Record<string, unknown> = {};
  if (existsSync(globalPath)) raw = deepMerge(raw, loadJsonFile(globalPath));
  if (existsSync(localConfigPath)) {
    // The workspace must not choose the endpoint that receives the user's API credential.
    const {
      api: _workspaceApi,
      assistant: _workspaceAssistant,
      assistant_state: _workspaceAssistantState,
      ...workspaceConfig
    } = loadJsonFile(localConfigPath) ?? {};
    raw = deepMerge(raw, workspaceConfig);
  }
  raw = deepMerge(raw, fromEnv());
  if (overrides) raw = deepMerge(raw, overrides as Record<string, unknown>);

  const parsed = OrcConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid orc config:\n${parsed.error.message}`);
  }

  parsed.data.db.path = resolvePath(parsed.data.db.path);
  parsed.data.knowledge.root = parsed.data.knowledge.root
    ? resolvePath(parsed.data.knowledge.root)
    : parsed.data.db.path === ":memory:"
      ? ""
      : join(dirname(parsed.data.db.path), "knowledge");
  const embedding = parsed.data.knowledge.embedding;
  if (embedding.api_key) {
    try {
      embedding.api_key = decryptSecret(embedding.api_key);
    } catch (err) {
      // A config copied without its secret.key: keep ORC running, the key must be set again.
      console.warn(
        `[orc] knowledge.embedding.api_key cannot be decrypted (${(err as Error).message}); set it again in Knowledge settings`,
      );
      delete embedding.api_key;
    }
  }
  for (const host of parsed.data.remote_hosts) {
    const open = (value: string, name: string) => {
      try {
        return decryptSecret(value);
      } catch (err) {
        console.warn(
          `[orc] the saved ${name} for server "${host.label}" cannot be decrypted (${(err as Error).message}); enter it again in Hosts settings`,
        );
        return null;
      }
    };
    host.token = open(host.token, "token") ?? "";
    host.headers = host.headers.flatMap((header) => {
      const value = open(header.value, `${header.name} header`);
      return value === null ? [] : [{ name: header.name, value }];
    });
  }
  _config = parsed.data;
  return _config;
}

export function resetConfig(): void {
  _config = null;
}

export function globalConfigPath(): string {
  return join(orcHome(), "config.json");
}

export function hiddenBuiltinSkills(): string[] {
  return skillVisibility().hidden_builtins;
}

export function skillVisibility(): OrcConfig["skills"] {
  const path = globalConfigPath();
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return OrcConfigSchema.shape.skills.parse(raw.skills);
}

/** Encrypts plain remote-host tokens and header values in place; true when anything changed. */
function sealRemoteHosts(raw: Record<string, unknown>): boolean {
  if (!Array.isArray(raw.remote_hosts)) return false;
  let changed = false;
  const seal = (target: Record<string, unknown> | null, key: string) => {
    const value = target?.[key];
    if (!target || typeof value !== "string" || !value || isEncryptedSecret(value)) return;
    target[key] = encryptSecret(value);
    changed = true;
  };
  for (const host of raw.remote_hosts as (Record<string, unknown> | null)[]) {
    seal(host, "token");
    if (Array.isArray(host?.headers)) for (const header of host.headers) seal(header, "value");
  }
  return changed;
}

/** Carries over remote-host secrets that an earlier version saved as plain text. */
export function encryptSavedRemoteHosts(): void {
  if (sealRemoteHosts(loadJsonFile(globalConfigPath()))) updateGlobalConfig(() => {});
}

export function updateGlobalConfig(mutate: (raw: Record<string, unknown>) => void): OrcConfig {
  const path = globalConfigPath();
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    } catch {
      throw new Error(`Refusing to rewrite ${path}: it is not valid JSON`);
    }
  }
  mutate(raw);
  sealRemoteHosts(raw);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  resetConfig();
  return loadConfig();
}

/** The first-run setup screen stays dismissed only until a project exists. */
export function clearSetupDismissal(): void {
  if (!loadConfig().preferences.setup_dismissed) return;
  updateGlobalConfig((raw) => {
    const preferences = raw.preferences as Record<string, unknown> | undefined;
    if (preferences) delete preferences.setup_dismissed;
  });
}
