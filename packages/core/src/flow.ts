import { z } from "zod";
import { TaskStatusSchema } from "./types.js";

// ---------------------------------------------------------------------------
// Conditions
//
// Edge predicates are a declarative tree, never code. A flow definition is
// data loaded from disk (or authored by an agent), so it must not be able to
// execute anything — no eval, no Function, no template engine.
// ---------------------------------------------------------------------------

/**
 * A number, or a reference to a run var holding one. The indirection is what
 * lets a shipped flow express "loop while under the task's own budget"
 * (`lt: { var: "max_review_rounds" }`) instead of baking in a constant.
 */
export const NumericOperandSchema = z.union([
  z.number(),
  z.strictObject({ var: z.string().min(1) }),
]);
export type NumericOperand = z.infer<typeof NumericOperandSchema>;

const NumericComparatorSchema = z
  .strictObject({
    eq: NumericOperandSchema.optional(),
    ne: NumericOperandSchema.optional(),
    lt: NumericOperandSchema.optional(),
    lte: NumericOperandSchema.optional(),
    gt: NumericOperandSchema.optional(),
    gte: NumericOperandSchema.optional(),
  })
  .refine((c) => Object.values(c).some((v) => v !== undefined), {
    message: "comparator needs at least one of eq/ne/lt/lte/gt/gte",
  });

export type NumericComparator = z.infer<typeof NumericComparatorSchema>;

export type FlowCondition =
  | { always: true }
  | { outcome: string | string[] }
  | { visits: NumericComparator & { node?: string } }
  | { executions: NumericComparator }
  | { elapsed_secs: NumericComparator }
  | {
      var: string;
      eq?: unknown;
      ne?: unknown;
      lt?: NumericOperand;
      lte?: NumericOperand;
      gt?: NumericOperand;
      gte?: NumericOperand;
      exists?: boolean;
      contains?: string;
    }
  | { all: FlowCondition[] }
  | { any: FlowCondition[] }
  | { not: FlowCondition };

// Every variant is strict: an unknown key means a typo, and a *silently
// stripped* typo is the dangerous case — `{ var: "n", lessThan: 3 }` would
// degrade to a bare `{ var: "n" }`, which matches unconditionally and turns a
// guarded loopback into an unguarded one.
export const FlowConditionSchema: z.ZodType<FlowCondition> = z.lazy(() =>
  z.union([
    z.strictObject({ always: z.literal(true) }),
    z.strictObject({
      outcome: z.union([z.string(), z.array(z.string()).min(1)]),
    }),
    z.strictObject({
      visits: z
        .strictObject({
          node: z.string().optional(),
          eq: NumericOperandSchema.optional(),
          ne: NumericOperandSchema.optional(),
          lt: NumericOperandSchema.optional(),
          lte: NumericOperandSchema.optional(),
          gt: NumericOperandSchema.optional(),
          gte: NumericOperandSchema.optional(),
        })
        .refine(
          (c) =>
            c.eq !== undefined ||
            c.ne !== undefined ||
            c.lt !== undefined ||
            c.lte !== undefined ||
            c.gt !== undefined ||
            c.gte !== undefined,
          { message: "visits needs at least one of eq/ne/lt/lte/gt/gte" },
        ),
    }),
    z.strictObject({ executions: NumericComparatorSchema }),
    z.strictObject({ elapsed_secs: NumericComparatorSchema }),
    z
      .strictObject({
        var: z.string().min(1),
        eq: z.unknown().optional(),
        ne: z.unknown().optional(),
        lt: NumericOperandSchema.optional(),
        lte: NumericOperandSchema.optional(),
        gt: NumericOperandSchema.optional(),
        gte: NumericOperandSchema.optional(),
        exists: z.boolean().optional(),
        contains: z.string().optional(),
      })
      // A `var` with no predicate would match whenever it was evaluated,
      // including when the var is absent — an accidental catch-all.
      .refine(
        (c) =>
          c.eq !== undefined ||
          c.ne !== undefined ||
          c.lt !== undefined ||
          c.lte !== undefined ||
          c.gt !== undefined ||
          c.gte !== undefined ||
          c.exists !== undefined ||
          c.contains !== undefined,
        {
          message:
            "var needs a predicate (eq/ne/lt/lte/gt/gte/exists/contains) — without one it always matches",
        },
      ),
    z.strictObject({ all: z.array(FlowConditionSchema).min(1) }),
    z.strictObject({ any: z.array(FlowConditionSchema).min(1) }),
    z.strictObject({ not: FlowConditionSchema }),
  ]),
) as z.ZodType<FlowCondition>;

// ---------------------------------------------------------------------------
// Nodes and edges
// ---------------------------------------------------------------------------

export const FlowNodeKindSchema = z.enum([
  "agent",
  "gate",
  "human",
  "terminal",
  "command",
  "event",
  "timer",
  "task",
  "subflow",
  "job",
  "notify",
]);
export type FlowNodeKind = z.infer<typeof FlowNodeKindSchema>;

export const FlowJoinSchema = z.strictObject({
  mode: z.enum(["all", "any"]),
  from: z.array(z.string().min(1)).min(1),
  cancel_siblings: z.boolean().optional(),
});
export type FlowJoin = z.infer<typeof FlowJoinSchema>;

// Only accept JSON Schema keywords we can enforce locally. Keep references,
// executable patterns and combinatorial alternatives out of flow definitions.
export type OutputField =
  | {
      type: "object";
      properties: Record<string, OutputField>;
      required?: string[] | undefined;
      additionalProperties?: boolean | undefined;
    }
  | { type: "array"; items: OutputField }
  | { type: "string"; enum?: string[] | undefined }
  | { type: "number" | "integer" | "boolean" | "null" };

const fieldName = z
  .string()
  .min(1)
  .max(256)
  .refine((key) => !(key in Object.prototype), "Reserved field name");
const outputObject = z
  .strictObject({
    type: z.literal("object"),
    properties: z.record(
      fieldName,
      z.lazy((): z.ZodType<OutputField> => outputField),
    ),
    required: z.array(fieldName).optional(),
    additionalProperties: z.boolean().optional(),
  })
  .refine(
    (o) => o.required?.every((k) => k in o.properties) ?? true,
    "Required fields must be declared in properties",
  );
const outputField = z.discriminatedUnion("type", [
  outputObject,
  z.strictObject({
    type: z.literal("array"),
    items: z.lazy((): z.ZodType<OutputField> => outputField),
  }),
  z.strictObject({ type: z.literal("string"), enum: z.array(z.string()).min(1).optional() }),
  z.strictObject({ type: z.enum(["number", "integer", "boolean", "null"]) }),
]);

export const LoopPositionSchema = z.object({
  gate: z.string(),
  first_visit: z.number().int().positive(),
  index: z.number().int().nonnegative(),
  retry: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().nullable(),
});
export type LoopPosition = z.infer<typeof LoopPositionSchema>;

const LoopSchema = z.union([
  z.strictObject({
    count: z.union([z.number().int().nonnegative(), z.strictObject({ var: z.string().min(1) })]),
  }),
  z.strictObject({ while: FlowConditionSchema }),
  z.strictObject({
    for_each: fieldName,
    max_parallel: z.number().int().min(1).max(32).optional(),
    max_retries: z.number().int().min(0).max(20).optional(),
    collect: fieldName.optional(),
    retry_on: z.array(z.string().min(1)).min(1).optional(),
  }),
]);

export const FlowNodeSchema = z.strictObject({
  kind: FlowNodeKindSchema,
  description: z.string().optional(),
  event: z.string().min(1).max(128).optional(),
  delay_secs: z.number().int().min(1).max(604800).optional(),
  flow_id: z.string().min(1).max(128).optional(),
  job_id: z.string().min(1).max(128).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  reference_hash: z.string().max(200).optional(),
  channel: z.string().min(1).max(512).optional(),
  message: z.string().min(1).max(8000).optional(),
  title: z.string().min(1).max(200).optional(),
  body: z.string().max(20000).optional(),

  // agent nodes
  skill: z.string().max(200).optional(),
  agent: z.string().min(1).max(200).optional(),
  // Bounded: a node prompt is injected verbatim into the agent's context and
  // frozen into every run of the flow.
  prompt: z.string().max(20_000).optional(),
  backend: z.string().optional(),
  model: z.string().optional(),
  role: z.enum(["worker", "reviewer"]).optional(),

  // command nodes: run a shell command as a flow step (a goal's success check).
  // Exit 0 reports outcome "passed", anything else "failed"; the exit code,
  // bounded output and an optional extracted metric land in run vars as
  // `<node>_exit`, `<node>_output`, `<node>_metric`, `<node>_stall` so edges can
  // guard on them. The command runs with the task's worktree and host, under
  // the node timeout — never from an edge condition, which stays declarative.
  command: z.string().min(1).max(4000).optional(),
  metric_pattern: z.string().max(500).optional(),

  loop: LoopSchema.optional(),

  // routing
  output_schema: outputObject.optional(),
  require_summary: z.boolean().optional(),
  outcomes: z.array(z.string().min(1)).optional(),
  routing: z.enum(["first", "all"]).optional(),
  on_error: z.string().optional(),
  join: FlowJoinSchema.optional(),

  // limits and side effects
  max_visits: z.number().int().min(1).optional(),
  timeout_secs: z.number().int().min(1).optional(),
  reset_on_revisit: z.boolean().optional(),
  task_status: TaskStatusSchema.optional(),
  vars: z.record(z.string(), z.unknown()).optional(),
});
export type FlowNode = z.infer<typeof FlowNodeSchema>;

export type CollectionLoop = Extract<NonNullable<FlowNode["loop"]>, { for_each: string }>;

export function managesItems(loop: NonNullable<FlowNode["loop"]>): loop is CollectionLoop {
  return (
    "for_each" in loop &&
    (loop.max_parallel !== undefined ||
      loop.max_retries !== undefined ||
      loop.collect !== undefined ||
      loop.retry_on !== undefined)
  );
}

export function reportVarsError(node: FlowNode | undefined, vars: unknown): string | null {
  if (!node?.output_schema) return null;
  const result = z
    .fromJSONSchema(node.output_schema as z.core.JSONSchema.JSONSchema)
    .safeParse(vars);
  if (result.success) return null;
  const issue = result.error.issues[0];
  const path = ["vars", ...(issue?.path ?? [])].join(".");
  return `Invalid ${path}: ${issue?.message ?? "expected output_schema"}. Correct vars and report again.`;
}

export function reportVarsPrompt(node: FlowNode | undefined) {
  return node?.output_schema
    ? `Include vars matching this JSON Schema in your report. Correct rejected vars and report again on this step.\n${JSON.stringify(node.output_schema)}`
    : "";
}

export const FlowEdgeSchema = z.strictObject({
  from: z.string().min(1),
  to: z.string().min(1),
  when: FlowConditionSchema.optional(),
  label: z.string().optional(),
});
export type FlowEdge = z.infer<typeof FlowEdgeSchema>;

export const FlowLimitsSchema = z.strictObject({
  max_tokens: z.number().int().min(1).max(100_000_000).optional(),
  max_node_executions: z.number().int().min(1).max(500).default(24),
  execution_timeout_secs: z.number().int().min(1).max(604_800).default(3_600),
  max_parallel: z.number().int().min(1).max(32).default(4),
  reset_on_revisit: z.boolean().default(true),
  halt_task_status: TaskStatusSchema.default("paused"),
});
export type FlowLimits = z.infer<typeof FlowLimitsSchema>;

export const DEFAULT_FLOW_LIMITS: FlowLimits = FlowLimitsSchema.parse({});

export const FLOW_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export const FlowDefinitionSchema = z.strictObject({
  name: z.string().min(1).max(64).regex(FLOW_NAME_RE, {
    message: "flow name must be lowercase alphanumeric with - or _",
  }),
  description: z.string().max(2_000).default(""),
  version: z.number().int().min(1).default(1),
  entry: z.string().min(1),
  isolation: z.enum(["shared", "worktree"]).default("shared"),
  limits: FlowLimitsSchema.default(DEFAULT_FLOW_LIMITS),
  nodes: z
    .record(z.string().min(1).max(64), FlowNodeSchema)
    .refine((n) => Object.keys(n).length >= 1 && Object.keys(n).length <= 128, {
      message: "a flow needs between 1 and 128 nodes",
    }),
  edges: z.array(FlowEdgeSchema).max(256).default([]),
});
export type FlowDefinition = z.infer<typeof FlowDefinitionSchema>;

// ---------------------------------------------------------------------------
// Graph validation
//
// Zod checks field shapes; these checks catch the graph-level mistakes that
// would otherwise only surface mid-run as a halt: a typo'd edge target, a
// terminal that loops, a node nothing can reach, a flow with no way to finish.
// ---------------------------------------------------------------------------

export type FlowValidationIssue = { path: string; message: string };

export function validateFlowGraph(def: FlowDefinition): FlowValidationIssue[] {
  const issues: FlowValidationIssue[] = [];
  const nodeIds = Object.keys(def.nodes);

  if (nodeIds.length === 0) {
    issues.push({ path: "nodes", message: "flow has no nodes" });
    return issues;
  }
  if (!def.nodes[def.entry]) {
    issues.push({
      path: "entry",
      message: `entry node "${def.entry}" is not defined`,
    });
  }

  const entryNode = def.nodes[def.entry];
  if (entryNode?.join) {
    issues.push({
      path: "entry",
      message: `entry node "${def.entry}" cannot be a join node`,
    });
  }

  const outgoing = new Map<string, FlowEdge[]>();
  const incoming = new Map<string, FlowEdge[]>();
  for (const [i, edge] of def.edges.entries()) {
    if (!def.nodes[edge.from]) {
      issues.push({
        path: `edges[${i}].from`,
        message: `unknown node "${edge.from}"`,
      });
    }
    if (!def.nodes[edge.to]) {
      issues.push({
        path: `edges[${i}].to`,
        message: `unknown node "${edge.to}"`,
      });
    }
    const outs = outgoing.get(edge.from);
    if (outs) outs.push(edge);
    else outgoing.set(edge.from, [edge]);
    const ins = incoming.get(edge.to);
    if (ins) ins.push(edge);
    else incoming.set(edge.to, [edge]);
  }

  for (const [id, node] of Object.entries(def.nodes)) {
    const outs = outgoing.get(id) ?? [];

    if (node.output_schema && node.kind !== "agent") {
      issues.push({
        path: `nodes.${id}.output_schema`,
        message: "Only agents can declare an output schema",
      });
    }
    if (node.loop) {
      const path = `nodes.${id}.loop`;
      if (node.kind !== "gate" || node.routing === "all" || node.outcomes) {
        issues.push({
          path,
          message: "loop requires a gate with first routing and fixed outcomes",
        });
      }
      if (
        outs.length !== 2 ||
        !["body", "done"].every((outcome) =>
          outs.some((e) => e.when && "outcome" in e.when && e.when.outcome === outcome),
        )
      ) {
        issues.push({ path, message: "loop needs exactly two edges with outcomes body and done" });
      }
      if ("for_each" in node.loop) {
        const source = node.loop.for_each;
        const output = node.loop.collect ?? `${id}_results`;
        const names = [source, `${id}_index`, `${id}_item`, `${id}_retry`, output];
        if (new Set(names).size !== names.length)
          issues.push({
            path,
            message: "Loop source, bindings and result must have distinct names",
          });
      }
      if (managesItems(node.loop)) {
        const body = outs.find(
          (e) => e.when && "outcome" in e.when && e.when.outcome === "body",
        )?.to;
        const worker = body && def.nodes[body];
        if (
          !body ||
          !worker ||
          !["agent", "job", "subflow"].includes(worker.kind) ||
          worker.join ||
          worker.routing === "all" ||
          worker.inputs?.resume_from !== undefined ||
          incoming.get(body)?.length !== 1 ||
          outgoing.get(body)?.some((e) => e.to !== id) ||
          node.join ||
          def.entry === body
        ) {
          issues.push({
            path,
            message:
              "Collection body must be one dedicated agent, Job or subflow returning directly to the loop. Use a subflow for multiple steps.",
          });
        }
      }
      if ("while" in node.loop) {
        for (const referenced of visitsNodesIn(node.loop.while)) {
          if (!def.nodes[referenced])
            issues.push({ path, message: `visits references unknown node "${referenced}"` });
        }
      }
    }

    if (node.kind === "terminal") {
      if (outs.length > 0) {
        issues.push({
          path: `nodes.${id}`,
          message: "terminal nodes cannot have outgoing edges",
        });
      }
    } else if (outs.length === 0) {
      issues.push({
        path: `nodes.${id}`,
        message: `${node.kind} node has no outgoing edges — it can only halt the flow`,
      });
    }

    if (node.kind === "agent" && !node.skill && !node.prompt && !node.agent) {
      issues.push({
        path: `nodes.${id}`,
        message:
          "agent node needs an agent profile, skill or prompt to give the agent something to do",
      });
    }
    if (node.kind !== "agent" && (node.agent || node.skill || node.backend || node.model)) {
      issues.push({
        path: `nodes.${id}`,
        message: `agent/skill/backend/model only apply to agent nodes, not ${node.kind}`,
      });
    }
    if (node.kind === "command" && !node.command) {
      issues.push({
        path: `nodes.${id}`,
        message: "command node needs a command to run",
      });
    }
    if (node.kind !== "command" && (node.command || node.metric_pattern)) {
      issues.push({
        path: `nodes.${id}`,
        message: `command/metric_pattern only apply to command nodes, not ${node.kind}`,
      });
    }
    if (node.metric_pattern) {
      try {
        new RegExp(node.metric_pattern);
      } catch {
        issues.push({
          path: `nodes.${id}.metric_pattern`,
          message: "metric_pattern is not a valid regular expression",
        });
      }
    }

    // An unconditional edge shadows everything after it — first match wins, so
    // later edges are dead code the author almost certainly did not intend.
    if (node.routing !== "all") {
      const catchAllIdx = outs.findIndex((e) => e.when === undefined || "always" in e.when);
      if (catchAllIdx !== -1 && catchAllIdx < outs.length - 1) {
        issues.push({
          path: `nodes.${id}`,
          message: `unconditional edge to "${outs[catchAllIdx]?.to}" shadows ${outs.length - catchAllIdx - 1} later edge(s)`,
        });
      }
    }

    if (node.join) {
      for (const [j, from] of node.join.from.entries()) {
        if (!def.nodes[from]) {
          issues.push({
            path: `nodes.${id}.join.from[${j}]`,
            message: `unknown node "${from}"`,
          });
          continue;
        }
        const feeds = (incoming.get(id) ?? []).some((e) => e.from === from);
        if (!feeds) {
          issues.push({
            path: `nodes.${id}.join.from[${j}]`,
            message: `"${from}" has no edge into "${id}", so its arrival can never be recorded`,
          });
        }
      }
    }

    // A declared outcome the graph cannot route is a dead end at runtime —
    // unless the node has a catch-all edge, which routes anything.
    const hasCatchAll = outs.some((e) => e.when === undefined || "always" in e.when);
    if (!hasCatchAll) {
      for (const outcome of node.outcomes ?? []) {
        const referenced = outs.some((e) => e.when && conditionMentionsOutcome(e.when, outcome));
        if (!referenced) {
          issues.push({
            path: `nodes.${id}.outcomes`,
            message: `outcome "${outcome}" is declared but no outgoing edge routes on it`,
          });
        }
      }
    }
  }

  // A `visits: { node: "typo" }` guard reads 0 visits and therefore always
  // matches — the same silent unguarding as a stripped comparator key.
  for (const [i, edge] of def.edges.entries()) {
    if (!edge.when) continue;
    for (const referenced of visitsNodesIn(edge.when)) {
      if (!def.nodes[referenced]) {
        issues.push({
          path: `edges[${i}].when`,
          message: `visits references unknown node "${referenced}"`,
        });
      }
    }
  }

  // Reachability from entry, and at least one terminal reachable.
  if (def.nodes[def.entry]) {
    const seen = new Set<string>([def.entry]);
    const queue = [def.entry];
    while (queue.length > 0) {
      const id = queue.shift() as string;
      for (const edge of outgoing.get(id) ?? []) {
        if (!seen.has(edge.to) && def.nodes[edge.to]) {
          seen.add(edge.to);
          queue.push(edge.to);
        }
      }
    }
    for (const id of nodeIds) {
      if (!seen.has(id)) {
        issues.push({
          path: `nodes.${id}`,
          message: "node is unreachable from entry",
        });
      }
    }
    const reachableTerminal = [...seen].some((id) => def.nodes[id]?.kind === "terminal");
    if (!reachableTerminal) {
      issues.push({
        path: "nodes",
        message: "no terminal node is reachable from entry — the flow can never complete",
      });
    }
  }

  return issues;
}

function visitsNodesIn(cond: FlowCondition, into: Set<string> = new Set()): Set<string> {
  if ("visits" in cond) {
    if (cond.visits.node !== undefined) into.add(cond.visits.node);
  } else if ("all" in cond) {
    for (const c of cond.all) visitsNodesIn(c, into);
  } else if ("any" in cond) {
    for (const c of cond.any) visitsNodesIn(c, into);
  } else if ("not" in cond) {
    visitsNodesIn(cond.not, into);
  }
  return into;
}

function conditionMentionsOutcome(cond: FlowCondition, outcome: string): boolean {
  if ("outcome" in cond) {
    return Array.isArray(cond.outcome) ? cond.outcome.includes(outcome) : cond.outcome === outcome;
  }
  if ("all" in cond) return cond.all.some((c) => conditionMentionsOutcome(c, outcome));
  if ("any" in cond) return cond.any.some((c) => conditionMentionsOutcome(c, outcome));
  if ("not" in cond) return conditionMentionsOutcome(cond.not, outcome);
  return false;
}

export type ParsedFlow = { ok: true; definition: FlowDefinition } | { ok: false; errors: string[] };

// A definition arrives as untrusted JSON — from an agent, an API caller, or a
// file. Zod's recursive condition schema is depth-recursive, so a deeply nested
// tree would blow the stack inside safeParse; bound the shape before parsing.
const MAX_FLOW_DEPTH = 24;
const MAX_FLOW_KEYS = 20_000;

function guardShape(raw: unknown): string | null {
  // Iterative walk with an explicit stack: a recursive guard would hit the same
  // stack limit it is meant to protect against.
  const stack: { value: unknown; depth: number }[] = [{ value: raw, depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const { value, depth } = stack.pop() as { value: unknown; depth: number };
    // Count *every* value, scalars included. Counting only containers let a flat
    // array of 300k numbers through, and Zod then produced one issue per element.
    if (++seen > MAX_FLOW_KEYS) return `more than ${MAX_FLOW_KEYS} values`;
    if (value === null || typeof value !== "object") continue;
    if (depth > MAX_FLOW_DEPTH) return `nesting deeper than ${MAX_FLOW_DEPTH} levels`;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      stack.push({ value: child, depth: depth + 1 });
    }
  }
  return null;
}

/**
 * Total: always returns a result, never throws. Callers include the loop cycle,
 * where a throw on one poisoned task would abort every other task's turn.
 */
export function parseFlowDefinition(raw: unknown, catalog = false): ParsedFlow {
  const tooBig = guardShape(raw);
  if (tooBig) return { ok: false, errors: [`(root): flow definition has ${tooBig}`] };

  let parsed: ReturnType<typeof FlowDefinitionSchema.safeParse>;
  try {
    parsed = FlowDefinitionSchema.safeParse(raw);
  } catch (err) {
    return {
      ok: false,
      errors: [
        `(root): could not parse flow definition: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    };
  }

  try {
    const issues = validateFlowGraph(parsed.data);
    for (const [id, node] of Object.entries(parsed.data.nodes)) {
      if (id in Object.prototype) issues.push({ path: `nodes.${id}`, message: "Reserved node ID" });
      if (node.require_summary !== undefined && (node.kind !== "agent" || !catalog))
        issues.push({
          path: `nodes.${id}.require_summary`,
          message: "Only saved flow agents support require_summary",
        });
      if (!catalog && !["gate", "terminal", "human", "agent", "command"].includes(node.kind))
        issues.push({ path: `nodes.${id}`, message: "This node requires a saved catalog flow" });
      if (
        (node.kind === "timer" && !node.delay_secs) ||
        (node.kind === "event" && !node.event) ||
        (node.kind === "task" && !node.title) ||
        (node.kind === "subflow" && !node.flow_id) ||
        (node.kind === "job" && !node.job_id) ||
        (node.kind === "notify" && (!node.channel || !node.message))
      )
        issues.push({
          path: `nodes.${id}`,
          message: `Missing required ${node.kind} configuration`,
        });
    }
    if (issues.length > 0) {
      return {
        ok: false,
        errors: issues.map((i) => `${i.path}: ${i.message}`),
      };
    }
  } catch (err) {
    return {
      ok: false,
      errors: [
        `(root): could not validate flow graph: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  return { ok: true, definition: parsed.data };
}

/**
 * Outcomes a node may report, derived from the edges that actually leave it.
 * Node prompts list these so an agent is told exactly which verdicts are legal
 * instead of inventing one the graph cannot route.
 */
export function declaredOutcomes(def: FlowDefinition, nodeId: string): string[] {
  const node = def.nodes[nodeId];
  if (!node) return [];
  if (node.outcomes && node.outcomes.length > 0) return [...node.outcomes];
  const found = new Set<string>();
  for (const edge of def.edges) {
    if (edge.from !== nodeId || !edge.when) continue;
    collectOutcomes(edge.when, found);
  }
  if (node.on_error) found.delete(node.on_error);
  return [...found];
}

function collectOutcomes(cond: FlowCondition, into: Set<string>): void {
  if ("outcome" in cond) {
    if (Array.isArray(cond.outcome)) for (const o of cond.outcome) into.add(o);
    else into.add(cond.outcome);
    return;
  }
  if ("all" in cond) for (const c of cond.all) collectOutcomes(c, into);
  else if ("any" in cond) for (const c of cond.any) collectOutcomes(c, into);
  else if ("not" in cond) collectOutcomes(cond.not, into);
}

// ---------------------------------------------------------------------------
// Task placeholders
//
// Built-in flows have to work for any task, so a node can defer to the task's
// own fields: "skill": "$task.skill_name" is how orc-default keeps honouring
// the per-task skill assignment it replaced.
// ---------------------------------------------------------------------------

export type TaskPlaceholders = {
  skill_name?: string | null | undefined;
  agent_backend?: string | null | undefined;
  agent_model?: string | null | undefined;
};

const PLACEHOLDERS = ["$task.skill_name", "$task.agent_backend", "$task.agent_model"] as const;

export function resolvePlaceholder(
  value: string | undefined,
  task: TaskPlaceholders,
): string | undefined {
  if (!value) return undefined;
  switch (value) {
    case "$task.skill_name":
      return task.skill_name ?? undefined;
    case "$task.agent_backend":
      return task.agent_backend ?? undefined;
    case "$task.agent_model":
      return task.agent_model ?? undefined;
    default:
      return value;
  }
}

export function isPlaceholder(value: string | undefined): boolean {
  return value !== undefined && (PLACEHOLDERS as readonly string[]).includes(value);
}
