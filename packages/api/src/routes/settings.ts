import { createHash } from "node:crypto";
import { createRoute, z } from "@hono/zod-openapi";
import {
  ChatSettingsSchema,
  ComposerProfilesSchema,
  FavoriteModelsSchema,
  IdleCompactionPolicySchema,
} from "@orcai/core/chat";
import { AGENT_ID_PATTERN, ProviderPathsSchema } from "@orcai/core/coding-agents";
import { loadConfig, OrcConfigSchema, updateGlobalConfig } from "@orcai/core/config";
import { ConflictError } from "@orcai/core/errors";
import { McpServerSettingsSchema } from "@orcai/core/mcp-prompts";
import { monitorDefaults, monitorPreferenceFields } from "@orcai/core/monitors";
import { PortProxySettingsSchema } from "@orcai/core/port-proxy";
import {
  applyProviderPreferencePatch,
  providerChatDefaults,
  readProviderSettings,
  saveProviderSettings,
} from "@orcai/core/provider-service";
import { ProviderAccountsSchema, ProviderSettingsSchema } from "@orcai/core/providers";
import { ModelPricingMapSchema } from "@orcai/core/usage";
import { getSqlite } from "@orcai/db/client";
import { McpPromptStore } from "@orcai/db/mcp-prompts";
import { diffSummary, recordAudit } from "../lib/audit-actor.js";
import { createRouter } from "../lib/router.js";
import { portProxy } from "../port-proxy/manager.js";
import { readProviderAccounts } from "../provider-accounts.js";

const app = createRouter();
const portProxyResponse = {
  200: {
    description: "Dev-port proxy settings; changes take effect immediately",
    content: { "application/json": { schema: PortProxySettingsSchema } },
  },
};
app.openapi(
  createRoute({
    method: "get",
    path: "/settings/port-proxy",
    tags: ["System"],
    summary: "Read dev-port proxy settings",
    responses: portProxyResponse,
  }),
  (c) => c.json(portProxy.config()),
);
app.openapi(
  createRoute({
    method: "put",
    path: "/settings/port-proxy",
    tags: ["System"],
    summary: "Replace dev-port proxy settings",
    description: "Changed settings stop existing forwards and revoke preview access immediately.",
    request: { body: { content: { "application/json": { schema: PortProxySettingsSchema } } } },
    responses: portProxyResponse,
  }),
  (c) => {
    const before = portProxy.config();
    const settings = c.req.valid("json");
    updateGlobalConfig((raw) => {
      raw.port_proxy = settings;
    });
    const after = portProxy.config();
    const diff = diffSummary(before, { ...before, ...settings }, after);
    if (diff.changed.length)
      recordAudit(c, { action: "settings.port_proxy_changed", subject_ids: [], snapshot: diff });
    return c.json(after);
  },
);
const providerResponse = {
  200: {
    description: "Named coding providers; secret environment values are never returned",
    content: { "application/json": { schema: ProviderSettingsSchema } },
  },
};
app.openapi(
  createRoute({
    method: "get",
    path: "/settings/providers",
    tags: ["System"],
    summary: "Read named coding providers and the default provider",
    responses: providerResponse,
  }),
  (c) => c.json(readProviderSettings()),
);
app.openapi(
  createRoute({
    method: "put",
    path: "/settings/providers",
    tags: ["System"],
    summary: "Save named providers with encrypted write-only environment secrets",
    request: { body: { content: { "application/json": { schema: ProviderSettingsSchema } } } },
    responses: providerResponse,
  }),
  (c) => {
    const saved = saveProviderSettings(c.req.valid("json"));
    recordAudit(c, {
      action: "settings.providers_changed",
      subject_ids: [],
      snapshot: { providers: saved.providers.map((provider) => provider.name).slice(0, 50) },
    });
    return c.json(saved);
  },
);
app.openapi(
  createRoute({
    method: "get",
    path: "/settings/providers/accounts",
    tags: ["System"],
    summary: "Read the CLI account behind each coding provider, without credentials",
    responses: {
      200: {
        description: "Account identity read from the CLI's own config directory",
        content: { "application/json": { schema: ProviderAccountsSchema } },
      },
    },
  }),
  async (c) => c.json({ accounts: await readProviderAccounts() }),
);
const mcpResponse = {
  200: {
    description: "MCP defaults and prompts; no credentials",
    content: { "application/json": { schema: McpServerSettingsSchema } },
  },
};
const mcpSettings = () =>
  McpServerSettingsSchema.parse({
    default_mode: loadConfig().mcp.default_mode,
    code_execution: loadConfig().mcp.code_execution,
    prompts: new McpPromptStore(getSqlite()).list(),
  });

app.openapi(
  createRoute({
    method: "get",
    path: "/settings/mcp",
    tags: ["System"],
    summary: "Read MCP connection defaults and prompts",
    responses: mcpResponse,
  }),
  (c) => c.json(mcpSettings()),
);

app.openapi(
  createRoute({
    method: "patch",
    path: "/settings/mcp",
    tags: ["System"],
    summary: "Persist MCP connection defaults and prompts",
    request: {
      body: {
        content: {
          "application/json": {
            schema: McpServerSettingsSchema.partial().extend({
              default_mode: McpServerSettingsSchema.shape.default_mode.unwrap().optional(),
              code_execution: z.boolean().optional(),
            }),
          },
        },
      },
    },
    responses: mcpResponse,
  }),
  (c) => {
    const { prompts, ...settings } = c.req.valid("json");
    const previousMode = loadConfig().mcp.default_mode;
    const previousCodeExecution = loadConfig().mcp.code_execution;
    const previousPrompts = prompts ? JSON.stringify(new McpPromptStore(getSqlite()).list()) : null;
    if (Object.keys(settings).length)
      updateGlobalConfig((raw) => {
        raw.mcp = { ...(raw.mcp as Record<string, unknown> | undefined), ...settings };
      });
    if (prompts) new McpPromptStore(getSqlite()).replace(prompts);
    const mode = loadConfig().mcp.default_mode;
    const codeExecution = loadConfig().mcp.code_execution;
    const promptsChanged =
      prompts !== undefined &&
      previousPrompts !== JSON.stringify(new McpPromptStore(getSqlite()).list());
    if (mode !== previousMode || codeExecution !== previousCodeExecution || promptsChanged)
      recordAudit(c, {
        action: "settings.mcp_changed",
        subject_ids: [],
        snapshot: {
          ...(mode !== previousMode ? { default_mode: { before: previousMode, after: mode } } : {}),
          ...(codeExecution !== previousCodeExecution
            ? { code_execution: { before: previousCodeExecution, after: codeExecution } }
            : {}),
          ...(promptsChanged ? { prompts: prompts?.length } : {}),
        },
      });
    return c.json(mcpSettings());
  },
);

const SecuritySettingsSchema = OrcConfigSchema.shape.api
  .unwrap()
  .pick({ session_days: true, cors_origins: true })
  .strict();
const securityResponse = {
  200: {
    description: "Browser session and cross-origin settings; the API secret is never returned",
    content: { "application/json": { schema: SecuritySettingsSchema } },
  },
};
const securitySettings = () => {
  const { session_days, cors_origins } = loadConfig().api;
  return { session_days, cors_origins };
};

app.openapi(
  createRoute({
    method: "get",
    path: "/settings/security",
    tags: ["System"],
    summary: "Read browser session and cross-origin settings",
    responses: securityResponse,
  }),
  (c) => c.json(securitySettings()),
);

app.openapi(
  createRoute({
    method: "patch",
    path: "/settings/security",
    tags: ["System"],
    summary: "Persist browser session and cross-origin settings",
    description:
      "Environment variables ORC_API_SESSION_DAYS and ORC_API_CORS_ORIGINS take precedence over saved values.",
    request: {
      body: { content: { "application/json": { schema: SecuritySettingsSchema.partial() } } },
    },
    responses: securityResponse,
  }),
  (c) => {
    const settings = c.req.valid("json");
    const before = securitySettings();
    updateGlobalConfig((raw) => {
      raw.api = { ...(raw.api as Record<string, unknown> | undefined), ...settings };
    });
    const after = securitySettings();
    const changed = Object.keys(settings).filter(
      (key) =>
        JSON.stringify(before[key as keyof typeof before]) !==
        JSON.stringify(after[key as keyof typeof after]),
    );
    if (changed.length)
      recordAudit(c, {
        action: "settings.security_changed",
        subject_ids: [],
        snapshot: { changed, before, after },
      });
    return c.json(after);
  },
);

const PreferencesSchema = z
  .object({
    theme: z.enum(["dark", "light"]).optional(),
    terminal_font: z.string().trim().max(200).optional(),
    attention_retention_hours: z.number().int().min(1).max(8760).optional(),
    notify_external_sessions: z.boolean().optional(),
    notification_retention_days: z.number().int().min(1).max(3650).optional(),
    audit_retention_days: z.number().int().min(1).max(3650).optional(),
    ...monitorPreferenceFields,
    job_history_retention_days: z.number().int().min(1).max(3650).optional(),
    request_retention_days: z.number().int().min(1).max(3650).optional(),
    database_size_limit_mb: z.number().int().min(0).max(1_000_000).optional(),
    database_size_action: z.enum(["warn", "prune"]).optional(),
    scratchpad_expiry_grace_days: z.number().int().min(1).max(3650).optional(),
    ai_session_titles: OrcConfigSchema.shape.preferences.unwrap().shape.ai_session_titles,
    chat: ChatSettingsSchema.optional(),
    idle_compaction: IdleCompactionPolicySchema.strict().optional(),
    favorite_models: FavoriteModelsSchema.optional(),
    composer_profiles: ComposerProfilesSchema.optional(),
    composer_revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
      .openapi({
        description:
          "Revision of favorite_models and composer_profiles from the last read; required when saving either. A stale revision returns 409.",
      }),
    agents: z.array(z.string().regex(AGENT_ID_PATTERN)).max(64).optional(),
    provider_paths: ProviderPathsSchema.optional(),
    model_pricing: ModelPricingMapSchema.optional(),
    setup_dismissed: z.boolean().optional().openapi({
      description:
        "The first-run setup screen was dismissed; it stays hidden while no project exists.",
    }),
  })
  .strict();
function composerRevision(preferences: Record<string, unknown> | undefined): string {
  return createHash("sha256")
    .update(
      JSON.stringify([preferences?.favorite_models ?? [], preferences?.composer_profiles ?? []]),
    )
    .digest("hex");
}
const response = {
  200: {
    description: "Persistent workspace preferences; credentials are never returned",
    content: { "application/json": { schema: PreferencesSchema } },
  },
};

function idleCompactionDefaults(value: ReturnType<typeof loadConfig>["idle_compaction"]) {
  return value ? IdleCompactionPolicySchema.parse(value) : undefined;
}

app.openapi(
  createRoute({
    method: "get",
    path: "/settings",
    tags: ["System"],
    summary: "Read workspace preferences",
    responses: response,
  }),
  (c) =>
    c.json(
      PreferencesSchema.parse({
        ...loadConfig().preferences,
        ...(loadConfig().providers ? { chat: providerChatDefaults() } : {}),
        idle_compaction: idleCompactionDefaults(loadConfig().idle_compaction),
        composer_revision: composerRevision(loadConfig().preferences),
      }),
    ),
);

app.openapi(
  createRoute({
    method: "patch",
    path: "/settings",
    tags: ["System"],
    summary: "Persist workspace preferences in the global config file",
    request: { body: { content: { "application/json": { schema: PreferencesSchema } } } },
    responses: response,
  }),
  (c) => {
    const { composer_revision: revision, idle_compaction, ...preferences } = c.req.valid("json");
    const previousConfig = loadConfig();
    const previous = previousConfig.preferences;
    const config = updateGlobalConfig((raw) => {
      const existing = PreferencesSchema.parse(raw.preferences ?? {});
      if (
        (preferences.favorite_models || preferences.composer_profiles) &&
        revision !== composerRevision(existing)
      )
        throw new ConflictError("Favorites or profiles changed elsewhere. Reload and try again.");
      raw.preferences = { ...existing, ...preferences };
      if (idle_compaction)
        raw.idle_compaction = {
          ...OrcConfigSchema.shape.idle_compaction.parse(raw.idle_compaction),
          ...idle_compaction,
        };
      applyProviderPreferencePatch(raw, preferences);
    });
    const before = {
      notification_retention_days: previous.notification_retention_days ?? 30,
      audit_retention_days: previous.audit_retention_days ?? 90,
      monitor_retention_days:
        previous.monitor_retention_days ?? monitorDefaults.monitor_retention_days,
      monitor_event_limit: previous.monitor_event_limit ?? monitorDefaults.monitor_event_limit,
      monitor_log_limit_mb: previous.monitor_log_limit_mb ?? monitorDefaults.monitor_log_limit_mb,
      job_history_retention_days: previous.job_history_retention_days ?? 90,
      request_retention_days: previous.request_retention_days ?? 7,
      database_size_limit_mb: previous.database_size_limit_mb ?? 500,
      database_size_action: previous.database_size_action ?? "warn",
    };
    const after = {
      notification_retention_days: config.preferences.notification_retention_days ?? 30,
      audit_retention_days: config.preferences.audit_retention_days ?? 90,
      monitor_retention_days:
        config.preferences.monitor_retention_days ?? monitorDefaults.monitor_retention_days,
      monitor_event_limit:
        config.preferences.monitor_event_limit ?? monitorDefaults.monitor_event_limit,
      monitor_log_limit_mb:
        config.preferences.monitor_log_limit_mb ?? monitorDefaults.monitor_log_limit_mb,
      job_history_retention_days: config.preferences.job_history_retention_days ?? 90,
      request_retention_days: config.preferences.request_retention_days ?? 7,
      database_size_limit_mb: config.preferences.database_size_limit_mb ?? 500,
      database_size_action: config.preferences.database_size_action ?? "warn",
    };
    if (
      before.notification_retention_days !== after.notification_retention_days ||
      before.audit_retention_days !== after.audit_retention_days ||
      before.monitor_retention_days !== after.monitor_retention_days ||
      before.monitor_event_limit !== after.monitor_event_limit ||
      before.monitor_log_limit_mb !== after.monitor_log_limit_mb ||
      before.job_history_retention_days !== after.job_history_retention_days ||
      before.request_retention_days !== after.request_retention_days ||
      before.database_size_limit_mb !== after.database_size_limit_mb ||
      before.database_size_action !== after.database_size_action
    )
      recordAudit(c, {
        action: "settings.retention_changed",
        subject_ids: [],
        snapshot: { before, after },
      });
    const retentionKeys = new Set([
      "notification_retention_days",
      "audit_retention_days",
      ...Object.keys(monitorPreferenceFields),
      "job_history_retention_days",
      "request_retention_days",
      "database_size_limit_mb",
      "database_size_action",
    ]);
    const others = Object.fromEntries(
      Object.entries(preferences).filter(([key]) => !retentionKeys.has(key)),
    );
    const savedIdleCompaction = idleCompactionDefaults(config.idle_compaction);
    const diff = diffSummary(
      { ...previous, idle_compaction: idleCompactionDefaults(previousConfig.idle_compaction) },
      { ...others, ...(idle_compaction ? { idle_compaction } : {}) },
      { ...config.preferences, idle_compaction: savedIdleCompaction },
    );
    if (diff.changed.length)
      recordAudit(c, { action: "settings.preferences_changed", subject_ids: [], snapshot: diff });
    return c.json(
      PreferencesSchema.parse({
        ...config.preferences,
        idle_compaction: savedIdleCompaction,
        composer_revision: composerRevision(config.preferences),
      }),
    );
  },
);

export { app as settingsRouter };
