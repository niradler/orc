import type { ChatActivity, ChatMessage, ChatThread } from "@orcai/core/chat";
import type {
  ChatContextAnalytics,
  ChatContextBreakdown,
  ChatContextBreakdownCategory,
  ChatContextBreakdownCategoryId,
} from "@orcai/core/chat-analytics";

const CHARS_PER_TOKEN = 3.1;
const MAX_ITEMS_PER_CATEGORY = 10;

const CATEGORY_LABELS: Record<ChatContextBreakdownCategoryId, string> = {
  baseline: "System & tools",
  files: "Files",
  shell: "Shell",
  skills: "Skills",
  agents: "Agents",
  mcp: "MCP",
  web: "Web",
  tools: "Other tools",
  messages: "Messages",
  reasoning: "Reasoning",
};

const SKILL_FILE = /\bskills[\\/]([\w.:-]+)[\\/]SKILL\.md\b/;
const SKILL_FILE_READ =
  /\b(?:cat|head|tail|less|bat|sed|Get-Content|gc|type)\b[^|;&\n]*?\bskills[\\/]([\w.:-]+)[\\/]SKILL\.md\b/i;
const SKILL_READ_CALL = /\bskill_read\b['"]?\s*,\s*\{[^{}]*?\bname\s*:\s*['"]([\w.:-]+)['"]/i;
const SKILL_TOOL_INVOKE =
  /\bname\s*:\s*['"]skill_read['"]\s*,\s*arguments\s*:\s*\{[^{}]*?\bname\s*:\s*['"]([\w.:-]+)['"]/i;

const FILE_TOOLS = new Set([
  "read",
  "read_file",
  "readfile",
  "edit",
  "edit_file",
  "write",
  "write_file",
  "multiedit",
  "notebookedit",
  "notebook_read",
  "glob",
  "grep",
  "grep_search",
  "ls",
  "list",
  "list_dir",
  "list_directory",
  "apply_patch",
  "create_file",
  "delete_file",
  "view",
  "view_file",
  "find_by_name",
  "search_files",
  "str_replace_editor",
  "patch",
]);

const SHELL_TOOLS = new Set([
  "bash",
  "shell",
  "shell_command",
  "sh",
  "exec",
  "exec_command",
  "execute",
  "execute_command",
  "run_command",
  "run_shell_command",
  "command",
  "terminal",
  "powershell",
  "cmd",
  "start_process",
  "write_stdin",
]);

const AGENT_TOOLS = new Set([
  "task",
  "agent",
  "subagent",
  "agents",
  "spawn_agent",
  "spawn_subagent",
  "delegate",
  "run_subagent",
  "dispatch_agent",
  "wait_agent",
]);

const WEB_TOOLS = new Set([
  "webfetch",
  "web_fetch",
  "websearch",
  "web_search",
  "fetch",
  "browse",
  "browser",
  "search_web",
  "http_get",
]);

type RawItem = {
  tokens: number;
  count: number;
};

type RawCategory = {
  count: number;
  items: Map<string, RawItem>;
};

function parsed(input: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(input);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function skillLoaded(name: string, input: string): string | null {
  const args = parsed(input);
  const lower = name.toLowerCase();
  if (lower === "skill") return text(args.skill);
  if (lower === "skill_read" || lower.endsWith("__skill_read")) return text(args.name);
  if (lower === "tool_invoke" || lower.endsWith("__tool_invoke")) {
    const call = args.arguments && typeof args.arguments === "object" ? args.arguments : {};
    return text(args.name)?.toLowerCase() === "skill_read"
      ? text((call as Record<string, unknown>).name)
      : null;
  }
  if (lower === "read" || lower === "read_file" || lower === "readfile") {
    const path = text(args.file_path) ?? text(args.filePath) ?? text(args.path);
    return path ? (SKILL_FILE.exec(path)?.[1] ?? null) : null;
  }
  if (/\bsed\s+(?:-[a-zA-Z]*\s+)*-i|>\s*\S*SKILL\.md/.test(input)) return null;
  return (
    SKILL_FILE_READ.exec(input)?.[1] ??
    SKILL_TOOL_INVOKE.exec(input)?.[1] ??
    SKILL_READ_CALL.exec(input)?.[1] ??
    null
  );
}

function estimateTokens(chars: number): number {
  return chars > 0 ? Math.max(1, Math.round(chars / CHARS_PER_TOKEN)) : 0;
}

function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function inputObject(input: string): Record<string, unknown> | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function objectField(object: Record<string, unknown> | null, keys: readonly string[]) {
  if (!object) return null;
  for (const key of keys) {
    const value = object[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function rawInputText(input: string): string | null {
  const clean = input.replace(/\s+/g, " ").trim();
  return clean || null;
}

function isMcpTool(name: string): boolean {
  return /^(?:mcp__|mcp[./])/i.test(name);
}

function classifyTool(name: string, input: string): ChatContextBreakdownCategoryId {
  if (skillLoaded(name, input)) return "skills";
  if (isMcpTool(name)) return "mcp";
  const lower = name.toLowerCase();
  const base = lower.split(/[./]/).pop() ?? lower;
  if (FILE_TOOLS.has(base)) return "files";
  if (SHELL_TOOLS.has(base)) return "shell";
  if (AGENT_TOOLS.has(base) || lower.includes("subagent")) return "agents";
  if (WEB_TOOLS.has(base)) return "web";
  return "tools";
}

function toolItemLabel(
  category: ChatContextBreakdownCategoryId,
  name: string,
  input: string,
): string {
  const object = inputObject(input);
  if (category === "skills") {
    const skill = skillLoaded(name, input);
    if (skill) return skill;
  }
  if (category === "files") {
    const path = objectField(object, [
      "file_path",
      "filePath",
      "path",
      "file",
      "notebook_path",
      "target_file",
      "filename",
    ]);
    if (path) return clip(path, 90);
  }
  if (category === "shell") {
    const command = objectField(object, ["command", "cmd", "script", "code"]);
    return clip(command ?? rawInputText(input) ?? name, 90);
  }
  if (category === "agents") {
    const target = objectField(object, [
      "description",
      "title",
      "prompt",
      "agent",
      "subagent_type",
    ]);
    return clip(target ?? rawInputText(input) ?? name, 80);
  }
  if (category === "web") {
    const target = objectField(object, ["url", "query", "q", "pattern"]);
    return clip(target ?? rawInputText(input) ?? name, 90);
  }
  if (category === "mcp") return clip(name, 80);
  const target = objectField(object, ["description", "path", "file_path", "command"]);
  if (target) return clip(`${name} ${target}`, 90);
  const raw = rawInputText(input);
  return clip(raw && raw.length <= 60 ? `${name} ${raw}` : name, 90);
}

function messagePreview(content: string): string {
  return clip(content, 72);
}

function addItem(
  categories: Map<ChatContextBreakdownCategoryId, RawCategory>,
  category: ChatContextBreakdownCategoryId,
  label: string,
  chars: number,
): void {
  const tokens = estimateTokens(chars);
  if (tokens <= 0) return;
  let bucket = categories.get(category);
  if (!bucket) {
    bucket = { count: 0, items: new Map() };
    categories.set(category, bucket);
  }
  bucket.count += 1;
  const item = bucket.items.get(label) ?? { tokens: 0, count: 0 };
  item.tokens += tokens;
  item.count += 1;
  bucket.items.set(label, item);
}

function addTool(
  categories: Map<ChatContextBreakdownCategoryId, RawCategory>,
  activity: {
    name: string;
    input: string;
    result?: string | undefined;
  },
) {
  const category = classifyTool(activity.name, activity.input);
  const label = toolItemLabel(category, activity.name, activity.input);
  const chars = activity.name.length + activity.input.length + (activity.result?.length ?? 0);
  addItem(categories, category, label, chars);
}

function addActivity(
  categories: Map<ChatContextBreakdownCategoryId, RawCategory>,
  activity: ChatActivity,
): void {
  if (activity.type === "tool") {
    addTool(categories, activity);
    return;
  }
  if (activity.type === "thinking") {
    addItem(categories, "reasoning", clip(activity.text, 64) || "Thinking", activity.text.length);
    return;
  }
  // Subagent replies arrive in the parent transcript as the spawning tool's
  // result. Counting the mirrored subagent text again would double charge Agents.
}

function currentContextMessages(
  thread: ChatThread,
  context: ChatContextAnalytics | null,
): ChatMessage[] {
  let cutoff = Number.NEGATIVE_INFINITY;
  for (const compaction of context?.usage.compactions ?? []) {
    if (!compaction.recorded_at) continue;
    const at = Date.parse(compaction.recorded_at);
    if (Number.isFinite(at)) cutoff = Math.max(cutoff, at);
  }
  const messages = thread.messages.filter((message) => message.automation !== "idle_compaction");
  if (!Number.isFinite(cutoff)) return messages;
  return messages.filter((message) => message.timestamp >= cutoff);
}

function rawCategories(thread: ChatThread, context: ChatContextAnalytics | null) {
  const categories = new Map<ChatContextBreakdownCategoryId, RawCategory>();
  for (const message of currentContextMessages(thread, context)) {
    if (message.content) {
      const role = message.role === "user" ? "User" : "Assistant";
      addItem(
        categories,
        "messages",
        `${role}: ${messagePreview(message.content)}`,
        message.content.length,
      );
    }
    for (const activity of message.activity ?? []) addActivity(categories, activity);
  }
  return categories;
}

type RawEntry = {
  id: ChatContextBreakdownCategoryId;
  label: string;
  item: RawItem;
};

/** Largest-remainder apportionment keeps every item integer and the total exact. */
function allocateTokens(
  entries: RawEntry[],
  targetTokens: number,
  rawTotal: number,
): Map<ChatContextBreakdownCategoryId, Map<string, number>> {
  const result = new Map<ChatContextBreakdownCategoryId, Map<string, number>>();
  if (targetTokens <= 0 || rawTotal <= 0) return result;
  const shares = entries.map((entry) => {
    const product = entry.item.tokens * targetTokens;
    return { entry, tokens: Math.floor(product / rawTotal), remainder: product % rawTotal };
  });
  let remaining = targetTokens - shares.reduce((sum, share) => sum + share.tokens, 0);
  const order = [...shares].sort((left, right) => {
    if (right.remainder !== left.remainder) return right.remainder - left.remainder;
    if (right.entry.item.tokens !== left.entry.item.tokens)
      return right.entry.item.tokens - left.entry.item.tokens;
    if (left.entry.id !== right.entry.id) return left.entry.id.localeCompare(right.entry.id);
    return left.entry.label.localeCompare(right.entry.label);
  });
  for (const share of order) {
    if (remaining <= 0) break;
    share.tokens += 1;
    remaining -= 1;
  }
  for (const { entry, tokens } of shares) {
    if (tokens <= 0) continue;
    let bucket = result.get(entry.id);
    if (!bucket) {
      bucket = new Map();
      result.set(entry.id, bucket);
    }
    bucket.set(entry.label, tokens);
  }
  return result;
}

function buildCategories(
  categories: Map<ChatContextBreakdownCategoryId, RawCategory>,
  totalTokens: number,
  options: { scaledFrom?: number; baselineTokens?: number } = {},
): ChatContextBreakdownCategory[] {
  const entries: RawEntry[] = [];
  for (const [id, bucket] of categories) {
    for (const [label, item] of bucket.items) entries.push({ id, label, item });
  }
  const allocated =
    options.scaledFrom !== undefined
      ? allocateTokens(entries, totalTokens, options.scaledFrom)
      : null;
  const result: Array<{
    id: ChatContextBreakdownCategoryId;
    tokens: number;
    count: number;
    items: Array<{ label: string; tokens: number; count: number }>;
    itemTotal: number;
  }> = [];

  for (const [id, bucket] of categories) {
    const items = allocated
      ? [...(allocated.get(id) ?? [])].map(([label, tokens]) => ({
          label,
          tokens,
          count: bucket.items.get(label)?.count ?? 1,
        }))
      : [...bucket.items].map(([label, item]) => ({
          label,
          tokens: item.tokens,
          count: item.count,
        }));
    const sorted = items
      .filter((item) => item.tokens > 0)
      .sort((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label));
    const tokens = sorted.reduce((sum, item) => sum + item.tokens, 0);
    if (tokens <= 0) continue;
    result.push({
      id,
      tokens,
      count: bucket.count,
      items: sorted.slice(0, MAX_ITEMS_PER_CATEGORY),
      itemTotal: sorted.length,
    });
  }

  const baselineTokens = options.baselineTokens ?? 0;
  if (baselineTokens > 0) {
    result.push({
      id: "baseline",
      tokens: baselineTokens,
      count: 1,
      items: [],
      itemTotal: 0,
    });
  }

  result.sort((left, right) => right.tokens - left.tokens || left.id.localeCompare(right.id));
  return result.map((category) => ({
    id: category.id,
    label: CATEGORY_LABELS[category.id],
    tokens: category.tokens,
    share: totalTokens > 0 ? category.tokens / totalTokens : 0,
    count: category.count,
    items: category.items,
    itemTotal: category.itemTotal,
  }));
}

export function buildContextBreakdown(
  thread: ChatThread,
  context: ChatContextAnalytics | null,
): ChatContextBreakdown | null {
  const categories = rawCategories(thread, context);
  const estimatedTokens = [...categories.values()].reduce(
    (sum, bucket) =>
      sum + [...bucket.items.values()].reduce((items, item) => items + item.tokens, 0),
    0,
  );
  const measured =
    context?.supported && context.usage.latest && context.usage.latest.input_tokens > 0
      ? context.usage.latest.input_tokens
      : null;

  if (!measured && estimatedTokens === 0) return null;

  if (!measured) {
    const totalTokens = estimatedTokens;
    return {
      contextTokens: null,
      estimatedTokens: totalTokens,
      totalTokens,
      estimated: true,
      warning: null,
      categories: buildCategories(categories, totalTokens),
    };
  }

  if (estimatedTokens <= measured) {
    return {
      contextTokens: measured,
      estimatedTokens,
      totalTokens: measured,
      estimated: false,
      warning: null,
      categories: buildCategories(categories, measured, {
        baselineTokens: measured - estimatedTokens,
      }),
    };
  }

  const over = (estimatedTokens - measured) / measured;
  const percent = Math.round(over * 100);
  return {
    contextTokens: measured,
    estimatedTokens,
    totalTokens: measured,
    estimated: true,
    warning:
      over > 0.05
        ? `Transcript estimates are ${percent}% above the recorded context; values are scaled to match.`
        : null,
    categories: buildCategories(categories, measured, { scaledFrom: estimatedTokens }),
  };
}
