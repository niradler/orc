import { matchesRuleFilter, type RuleFilter } from "./rule-filters.js";

type Input = Record<string, unknown>;

interface RetiredUse {
  old: string;
  now: string;
  when: (input: Input) => boolean;
  word?: string;
  legacy?: (input: Input) => Input;
}

const present = (value: unknown) => value !== undefined && value !== null;
const on = (value: unknown) => present(value) && value !== false;
const has = (key: string) => (input: Input) => present(input[key]);
const lacks = (key: string) => (input: Input) => !present(input[key]);
const flag = (key: string) => (input: Input) => on(input[key]);
const action = (value: string) => (input: Input) => input.action === value;
const record = (value: unknown): Input | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Input) : undefined;
const rename = (from: string, to: string) => (input: Input) => ({ [to]: input[from] });

export const retiredToolUses: readonly RetiredUse[] = [
  { old: "kb_evidence", now: "kb_search", when: has("token_budget"), word: "token_budget" },
  { old: "kb_add_url", now: "kb_write", when: has("url"), word: "url" },
  { old: "kb_move", now: "kb_document", when: action("move"), word: "move" },
  { old: "kb_maintenance", now: "kb_manage", when: action("maintenance"), word: "maintenance" },
  {
    old: "kb_documents",
    now: "kb_list",
    when: (input) => ["kb_id", "folder", "label"].some((key) => present(input[key])),
  },
  { old: "flow_inspect", now: "flow_status", when: has("run_id"), word: "run_id" },
  {
    old: "flow_runs",
    now: "flow_status",
    when: flag("saved_runs"),
    word: "saved_runs",
    legacy: rename("task", "task_id"),
  },
  {
    old: "flow_draft",
    now: "flow_preview",
    when: (input) => present(input.draft_id) && !present(input.outcomes),
    word: "draft_id",
  },
  { old: "flow_simulate", now: "flow_preview", when: has("outcomes"), word: "outcomes" },
  {
    old: "flow_catalog",
    now: "flow_list",
    when: has("catalog"),
    word: "catalog",
    legacy: (input) => ({ templates: input.catalog === "templates" }),
  },
  { old: "agent_create", now: "agent_update", when: lacks("expected_raw") },
  { old: "agent_package_import", now: "agent_package_update", when: lacks("expected_revision") },
  { old: "agent_package_list", now: "agent_list", when: flag("packages"), word: "packages" },
  {
    old: "agent_package_read",
    now: "agent_read",
    when: has("package"),
    word: "package",
    legacy: rename("package", "name"),
  },
  {
    old: "agent_package_delete",
    now: "agent_delete",
    when: has("package"),
    word: "package",
    legacy: rename("package", "name"),
  },
  { old: "skill_history", now: "skill_read", when: flag("history"), word: "history" },
  {
    old: "skill_revert",
    now: "skill_update",
    when: has("change_id"),
    word: "change_id",
    legacy: rename("skill_name", "name"),
  },
  {
    old: "skill_file_write",
    now: "skill_update",
    when: has("path"),
    word: "path",
    legacy: rename("skill_name", "name"),
  },
  { old: "preview_open_url", now: "preview_open", when: has("url"), word: "url" },
  { old: "preview_open_file", now: "preview_open", when: has("path"), word: "path" },
  {
    old: "preview_browser_snapshot",
    now: "preview_read",
    when: (input) => input.format !== "screenshot",
  },
  {
    old: "preview_browser_screenshot",
    now: "preview_read",
    when: (input) => input.format === "screenshot",
    word: "screenshot",
  },
  { old: "preview_clients", now: "preview_status", when: lacks("id") },
  { old: "preview_request_get", now: "preview_status", when: has("id"), word: "id" },
  { old: "memory_history", now: "memory_read", when: flag("history"), word: "history" },
  {
    old: "memory_revert",
    now: "memory_update",
    when: has("revert"),
    word: "revert",
    legacy: (input) => record(input.revert) ?? {},
  },
  { old: "task_batch_create", now: "task_create", when: has("tasks"), word: "tasks" },
  {
    old: "task_link",
    now: "task_update",
    when: has("link"),
    word: "link",
    legacy: (input) => ({ action: "list", ...record(input.link) }),
  },
  { old: "job_create", now: "job_save", when: lacks("job") },
  { old: "job_update", now: "job_save", when: has("job"), word: "job" },
  { old: "job_list", now: "job_status", when: lacks("run_id") },
  ...["acknowledge", "snooze", "unsnooze"].map((value) => ({
    old: `human_request_${value}`,
    now: "human_request_update",
    when: action(value),
    word: value,
  })),
  { old: "channel_targets", now: "channel_list", when: has("connection"), word: "connection" },
  {
    old: "channel_message_get",
    now: "channel_list",
    when: has("message_id"),
    word: "message_id",
    legacy: rename("message_id", "id"),
  },
  {
    old: "channel_message_update",
    now: "channel_send",
    when: has("message_id"),
    word: "message_id",
    legacy: rename("message_id", "id"),
  },
  ...["create", "list", "stop"].map((value) => ({
    old: `proxy_${value}`,
    now: "proxy",
    when: action(value),
    word: value,
  })),
  { old: "digest_complete", now: "kb_digest", when: action("complete"), word: "complete" },
];

// Tools that first shipped with the merge: a rule naming one was written after it.
const introduced = new Set([
  "human_request_update",
  "job_save",
  "preview_open",
  "preview_read",
  "preview_status",
  "proxy",
]);

const orcTool = /^(|MCP:|.*orc.*[_.:/-])([a-z][a-z_]*)$/i;

function splitTool(tool: string, names: readonly string[]): [string, string] | undefined {
  for (const name of names) {
    if (!tool.endsWith(name)) continue;
    const prefix = tool.slice(0, -name.length);
    if (orcTool.test(`${prefix}x`)) return [prefix, name];
  }
}

const targets = [...new Set(retiredToolUses.map((use) => use.now)), "tool_invoke", "tool_execute"];

function withLegacy(input: Input, use: RetiredUse): Input | undefined {
  return use.when(input) ? { ...input, ...use.legacy?.(input) } : undefined;
}

interface ToolEvent {
  tool?: string | undefined;
  input?: Input | undefined;
  backend?: string | undefined;
  phase?: string | undefined;
}

function mapArguments(
  event: ToolEvent,
  change: (args: Input) => Input | undefined,
): Input | undefined {
  const input = event.input ?? {};
  const meta = record(input._meta);
  const wrapped = record(meta?.tool_params);
  const top = change(input);
  if (!wrapped) return top;
  const params = change(wrapped);
  // Only Codex approvals carry the real arguments in _meta; elsewhere the caller controls it.
  const codex = event.backend === "codex" && event.phase === "runtime:permission_request";
  if (!params && (codex || !top)) return;
  return { ...input, ...top, _meta: { ...meta, tool_params: params ?? wrapped } };
}

function retiredEvents<T extends ToolEvent>(event: T): { use: RetiredUse; event: T }[] {
  const tool = event.tool && splitTool(event.tool, targets);
  if (!tool) return [];
  const [prefix, name] = tool;
  return retiredToolUses.flatMap((use) => {
    if (name === "tool_invoke") {
      const changed = mapArguments(event, (args) => {
        if (args.name !== use.now || args.connection) return;
        const inner = withLegacy(record(args.arguments) ?? {}, use);
        return inner && { ...args, name: use.old, arguments: inner };
      });
      return changed ? [{ use, event: { ...event, input: changed } }] : [];
    }
    if (name === "tool_execute") {
      const changed = mapArguments(event, ({ code, ...args }) =>
        typeof code === "string" &&
        new RegExp(`\\b${use.now}\\b`).test(code) &&
        (!use.word || new RegExp(`\\b${use.word}\\b`).test(code))
          ? { ...args, code: `${code}\n${use.old}` }
          : undefined,
      );
      return changed ? [{ use, event: { ...event, input: changed } }] : [];
    }
    if (use.now !== name) return [];
    const changed = mapArguments(event, (args) => withLegacy(args, use));
    return changed ? [{ use, event: { ...event, tool: prefix + use.old, input: changed } }] : [];
  });
}

function exempts(filter: RuleFilter, use: RetiredUse): boolean {
  const name = new RegExp(`(?:^|[^a-z0-9_]|_)${use.now}(?![a-z0-9_])`);
  return (
    introduced.has(use.now) &&
    filter.conditions.some(
      (condition) =>
        condition.negate &&
        [condition.predicate, condition.and].some(
          (predicate) =>
            predicate &&
            "value" in predicate &&
            [predicate.value].flat().some((value) => name.test(String(value))),
        ),
    )
  );
}

/** Also matches the call under its retired name, so rules saved before tools were merged still apply. */
export function matchToolRule(
  filter: RuleFilter,
  event: ToolEvent,
): { retired?: string; now?: string } | undefined {
  if (matchesRuleFilter(filter, event)) return {};
  const match = retiredEvents(event).find(
    (entry) => !exempts(filter, entry.use) && matchesRuleFilter(filter, entry.event),
  );
  return match && { retired: match.use.old, now: match.use.now };
}
