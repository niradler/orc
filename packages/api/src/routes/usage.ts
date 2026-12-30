import { createRoute, z } from "@hono/zod-openapi";
import { loadConfig } from "@orcai/core/config";
import {
  CLAUDE_TOKENS_VERSION,
  estimateUsageCost,
  resolveModelPrice,
  roundUsd,
  USAGE_EVENT_VERSION,
  USAGE_SOURCE_BACKENDS,
  type UsageCost,
  UsageHistorySchema,
  UsageQuotasSchema,
  UsageReportSchema,
  type UsageTier,
} from "@orcai/core/usage";
import { getSqlite } from "@orcai/db/client";
import { createRouter } from "../lib/router.js";
import { LIVE_CHAT_ID } from "../sessions/common.js";
import { readUsageQuotas } from "../usage-quotas.js";

const app = createRouter();
const supportedBackendParams = USAGE_SOURCE_BACKENDS.map(() => "?").join(", ");
const supportedBackends = [...USAGE_SOURCE_BACKENDS];

type UsageNumberRow = {
  agent?: string;
  model?: string | null;
  bucket?: string;
  requests: number;
  sessions: number;
  estimated_requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  other_tokens: number;
  total_tokens: number;
};

const NUMBER_COLUMNS = `
  coalesce(sum(requests), 0) AS requests,
  count(DISTINCT session_id) AS sessions,
  coalesce(sum(estimated_requests), 0) AS estimated_requests,
  coalesce(sum(input_tokens), 0) AS input_tokens,
  coalesce(sum(output_tokens), 0) AS output_tokens,
  coalesce(sum(cache_read_tokens), 0) AS cache_read_tokens,
  coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens,
  coalesce(sum(reasoning_tokens), 0) AS reasoning_tokens,
  coalesce(sum(other_tokens), 0) AS other_tokens,
  coalesce(sum(total_tokens), 0) AS total_tokens
`;

function emptyCost(): UsageCost {
  return {
    total_usd: 0,
    within_plan_usd: 0,
    extra_usage_usd: 0,
    unclassified_usd: 0,
    unpriced_requests: 0,
  };
}

function usageRows(
  select: string,
  where: string,
  binds: (string | number)[],
  groupBy: string,
  order: string,
): UsageNumberRow[] {
  return getSqlite()
    .query<UsageNumberRow, (string | number)[]>(
      `SELECT ${select} ${NUMBER_COLUMNS} FROM usage_events ${where}${
        groupBy ? ` GROUP BY ${groupBy}` : ""
      }${order ? ` ORDER BY ${order}` : ""}`,
    )
    .all(...binds);
}

app.openapi(
  createRoute({
    method: "get",
    path: "/usage/history",
    tags: ["Usage"],
    summary: "Lifetime token totals for imported sessions started in a selected period",
    request: { query: z.object({ days: z.enum(["7", "30", "90", "0"]).default("30") }) },
    responses: {
      200: {
        description: "Session usage grouped by agent and UTC start date",
        content: { "application/json": { schema: UsageHistorySchema } },
      },
    },
  }),
  (c) => {
    const days = Number(c.req.valid("query").days);
    const since = days ? new Date(Date.now() - days * 86_400_000) : null;
    const rows = getSqlite()
      .query<
        {
          agent: string;
          date: string;
          sessions: number;
          tokens: number;
          unknown_sessions: number;
          estimated_sessions: number;
        },
        [number, string, number]
      >(`
    WITH imported AS (
      SELECT backend, created_at,
        CASE WHEN backend = 'claude' AND tokens_version < ? THEN NULL ELSE tokens_used END AS tokens_used
      FROM gateway_sessions WHERE chat_id = ? AND created_at >= ?
        AND NOT (backend = 'claude' AND parent_session_id IS NOT NULL)
    )
    SELECT backend AS agent, date(created_at, 'unixepoch') AS date,
      count(*) AS sessions, coalesce(sum(max(coalesce(tokens_used, 0), 0)), 0) AS tokens,
      sum(CASE WHEN tokens_used IS NULL THEN 1 ELSE 0 END) AS unknown_sessions,
      sum(CASE WHEN backend = 'cursor' AND tokens_used IS NOT NULL THEN 1 ELSE 0 END) AS estimated_sessions
    FROM imported
    GROUP BY backend, date(created_at, 'unixepoch') ORDER BY date DESC, backend
  `)
      .all(CLAUDE_TOKENS_VERSION, LIVE_CHAT_ID, since ? Math.floor(since.getTime() / 1000) : 0);
    const totals = { sessions: 0, tokens: 0, unknown_sessions: 0, estimated_sessions: 0 };
    const agents = new Map<string, typeof totals & { agent: string }>();
    const daily = new Map<string, typeof totals & { date: string }>();
    for (const row of rows) {
      const agent = agents.get(row.agent) ?? {
        sessions: 0,
        tokens: 0,
        unknown_sessions: 0,
        estimated_sessions: 0,
        agent: row.agent,
      };
      const day = daily.get(row.date) ?? {
        sessions: 0,
        tokens: 0,
        unknown_sessions: 0,
        estimated_sessions: 0,
        date: row.date,
      };
      for (const key of ["sessions", "tokens", "unknown_sessions", "estimated_sessions"] as const) {
        totals[key] += row[key];
        agent[key] += row[key];
        day[key] += row[key];
      }
      agents.set(row.agent, agent);
      daily.set(row.date, day);
    }
    c.header("Cache-Control", "no-store");
    return c.json({
      days,
      since: since?.toISOString() ?? null,
      totals,
      agents: [...agents.values()].sort(
        (a, b) => b.tokens - a.tokens || a.agent.localeCompare(b.agent),
      ),
      daily: [...daily.values()],
    });
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/usage/report",
    tags: ["Usage"],
    summary: "Per-request token usage with model distributions and time buckets",
    request: {
      query: z.object({
        days: z.enum(["1", "7", "30", "90", "0"]).default("30"),
        granularity: z.enum(["day", "hour"]).default("day"),
        agent: z.string().max(64).optional(),
        model: z.string().max(200).optional(),
        session_id: z.string().trim().min(1).max(128).optional(),
        project_id: z
          .string()
          .max(64)
          .optional()
          .openapi({ description: "Project id, or unassigned for sessions without a project" }),
      }),
    },
    responses: {
      200: {
        description:
          "Totals, agent and model distributions, time buckets, and coverage for the selected filters",
        content: { "application/json": { schema: UsageReportSchema } },
      },
    },
  }),
  (c) => {
    const query = c.req.valid("query");
    const days = Number(query.days);
    const since = days ? new Date(Date.now() - days * 86_400_000) : null;
    const sinceMs = since?.getTime() ?? null;
    const sinceSeconds = since ? Math.floor(since.getTime() / 1000) : null;
    const agent = query.agent?.trim() || null;
    const model = query.model?.trim() || null;
    const granularity = query.granularity;
    const projectId = query.project_id?.trim() || null;
    const projectClause =
      projectId === "unassigned"
        ? ["session_id IN (SELECT id FROM gateway_sessions WHERE project_id IS NULL)"]
        : projectId
          ? ["session_id IN (SELECT id FROM gateway_sessions WHERE project_id = ?)"]
          : [];
    const projectBinds = projectId && projectId !== "unassigned" ? [projectId] : [];

    if (query.session_id) {
      projectClause.push("session_id = ?");
      projectBinds.push(query.session_id);
    }
    const where = (extra: string[] = [], binds: (string | number)[] = []) => {
      const clauses = [...(sinceMs === null ? [] : ["ts >= ?"]), ...projectClause, ...extra];
      const values = [...(sinceMs === null ? [] : [sinceMs]), ...projectBinds, ...binds];
      return { sql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", binds: values };
    };
    const agentFilter = agent ? { sql: "agent = ?", bind: agent } : null;
    const modelFilter =
      model === "__unknown__"
        ? { sql: "model IS NULL", bind: null }
        : model
          ? { sql: "model = ?", bind: model }
          : null;

    const totalsWhere = where(
      [...(agentFilter ? [agentFilter.sql] : []), ...(modelFilter ? [modelFilter.sql] : [])],
      [
        ...(agentFilter ? [agentFilter.bind as string] : []),
        ...(modelFilter?.bind ? [modelFilter.bind] : []),
      ],
    );
    const totals = usageRows("", totalsWhere.sql, totalsWhere.binds, "", "")[0];

    const agentWhere = where(
      modelFilter ? [modelFilter.sql] : [],
      modelFilter?.bind ? [modelFilter.bind] : [],
    );
    const agents = usageRows(
      "agent,",
      agentWhere.sql,
      agentWhere.binds,
      "agent",
      "total_tokens DESC, agent",
    );

    const modelWhere = where(
      agentFilter ? [agentFilter.sql] : [],
      agentFilter ? [agentFilter.bind as string] : [],
    );
    const models = usageRows(
      "agent, model,",
      modelWhere.sql,
      modelWhere.binds,
      "agent, model",
      "total_tokens DESC, agent, model",
    );

    const bucket =
      granularity === "hour"
        ? "strftime('%Y-%m-%dT%H:00Z', ts / 1000, 'unixepoch')"
        : "strftime('%Y-%m-%d', ts / 1000, 'unixepoch')";
    const buckets = usageRows(
      `${bucket} AS bucket,`,
      totalsWhere.sql,
      totalsWhere.binds,
      "bucket",
      "bucket",
    );

    const cost = emptyCost();
    const costs = new Map<string, UsageCost>();
    const overrides = loadConfig().preferences.model_pricing;
    const pricedRows = getSqlite()
      .query<
        UsageNumberRow & {
          bucket: string;
          tier: UsageTier;
          billing: string | null;
          estimated: number;
        },
        (string | number)[]
      >(
        `SELECT ${bucket} AS bucket, model,tier,billing,estimated,${NUMBER_COLUMNS}
       FROM usage_events ${totalsWhere.sql} GROUP BY bucket,model,tier,billing,estimated,(other_tokens > 0)`,
      )
      .iterate(...totalsWhere.binds);
    for (const row of pricedRows) {
      const entry = costs.get(row.bucket) ?? emptyCost();
      costs.set(row.bucket, entry);
      const price = resolveModelPrice(row.model, overrides, {
        includeDefaults: !row.estimated,
        tier: row.tier,
      });
      if (!price || row.other_tokens) {
        entry.unpriced_requests += row.requests;
        cost.unpriced_requests += row.requests;
        continue;
      }
      const usd = estimateUsageCost(
        {
          input: row.input_tokens,
          output: row.output_tokens,
          reasoning: row.reasoning_tokens,
          cacheRead: row.cache_read_tokens,
          cacheWrite: row.cache_write_tokens,
        },
        price,
      );
      const field =
        row.billing === "extra_usage"
          ? "extra_usage_usd"
          : row.billing === "within_plan" || row.billing === "approaching"
            ? "within_plan_usd"
            : "unclassified_usd";
      for (const target of [entry, cost]) {
        target.total_usd = roundUsd(target.total_usd + usd);
        target[field] = roundUsd(target[field] + usd);
      }
    }
    const latest =
      agent && agent !== "claude"
        ? null
        : getSqlite()
            .query<
              {
                state: "within_plan" | "approaching" | "extra_usage" | "rejected";
                observed_at: number;
                resets_at: number | null;
              },
              (string | number)[]
            >(`SELECT state,observed_at,resets_at FROM claude_limit_changes
      WHERE runtime_id IN (SELECT runtime_session_id FROM gateway_sessions WHERE backend='claude'
        AND id IN (SELECT session_id FROM usage_events ${totalsWhere.sql}))
      ORDER BY observed_at DESC LIMIT 1`)
            .get(...totalsWhere.binds);

    // Sessions with no ledger rows cannot be attributed to a model.
    const coverage = model
      ? null
      : getSqlite()
          .query<
            {
              unindexed_sessions: number;
              unsupported_sessions: number;
              unknown_sessions: number;
              unindexed_tokens: number;
            },
            (string | number | null)[]
          >(
            `WITH missing AS (
               SELECT backend IN (${supportedBackendParams}) AS supported,
                 usage_version < ? AS pending, tokens_used
               FROM gateway_sessions
               WHERE chat_id = ?
                 AND NOT (backend = 'claude' AND parent_session_id IS NOT NULL)
                 AND (? IS NULL OR created_at >= ?)
                 ${agent ? "AND backend = ?" : ""}
                 ${projectId === "unassigned" ? "AND project_id IS NULL" : projectId ? "AND project_id = ?" : ""}
                 ${query.session_id ? "AND id = ?" : ""}
                 AND NOT EXISTS (SELECT 1 FROM usage_events WHERE session_id = gateway_sessions.id)
             )
             SELECT
               count(CASE WHEN supported AND pending THEN 1 END) AS unindexed_sessions,
               count(CASE WHEN NOT supported THEN 1 END) AS unsupported_sessions,
               count(CASE WHEN supported AND NOT pending AND tokens_used IS NULL THEN 1 END) AS unknown_sessions,
               coalesce(sum(CASE WHEN supported AND pending THEN tokens_used END), 0) AS unindexed_tokens
             FROM missing`,
          )
          .get(
            ...supportedBackends,
            USAGE_EVENT_VERSION,
            LIVE_CHAT_ID,
            sinceSeconds,
            sinceSeconds,
            ...(agent ? [agent] : []),
            ...projectBinds,
          );
    const estimated = getSqlite()
      .query<{ sessions: number }, (string | number)[]>(
        `SELECT count(DISTINCT CASE WHEN estimated = 1 THEN session_id END) AS sessions
         FROM usage_events ${totalsWhere.sql}`,
      )
      .get(...totalsWhere.binds);

    const empty = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      other_tokens: 0,
      total_tokens: 0,
      requests: 0,
      sessions: 0,
      estimated_requests: 0,
    };
    c.header("Cache-Control", "no-store");
    return c.json({
      days,
      since: since?.toISOString() ?? null,
      granularity,
      filters: { agent, model },
      cost,
      claude_limit: latest,
      totals: totals ?? empty,
      agents: agents.map((row) => ({ ...row, agent: row.agent ?? "unknown" })),
      models: models.map((row) => ({
        ...row,
        agent: row.agent ?? "unknown",
        model: row.model ?? null,
      })),
      buckets: buckets.map((row) => ({
        ...row,
        bucket: row.bucket ?? "",
        cost: costs.get(row.bucket ?? "") ?? emptyCost(),
      })),
      coverage: {
        indexed_sessions: totals?.sessions ?? 0,
        unindexed_sessions: coverage?.unindexed_sessions ?? 0,
        unindexed_tokens: coverage?.unindexed_tokens ?? 0,
        unknown_sessions: coverage?.unknown_sessions ?? 0,
        unsupported_sessions: coverage?.unsupported_sessions ?? 0,
        estimated_sessions: estimated?.sessions ?? 0,
      },
    });
  },
);

app.openapi(
  createRoute({
    method: "get",
    path: "/usage/quotas",
    tags: ["Usage"],
    summary:
      "Read local Codex, Claude and Alibaba Cloud account quota windows (cached for 60 seconds)",
    request: { query: z.object({ refresh: z.enum(["true", "false"]).optional() }) },
    responses: {
      200: {
        description: "Per-provider quota availability and reset times; no credentials",
        content: { "application/json": { schema: UsageQuotasSchema } },
      },
    },
  }),
  async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ accounts: await readUsageQuotas(c.req.valid("query").refresh === "true") });
  },
);

export { app as usageRouter };
