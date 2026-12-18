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

const SKILL_FILE = /\bskills\/([\w.:-]+)\/SKILL\.md\b/;
const SKILL_FILE_READ =
  /\b(?:cat|head|tail|less|bat|sed)\b[^|;&\n]*?\bskills\/([\w.:-]+)\/SKILL\.md\b/;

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
  if (name === "Skill") return text(args.skill);
  if (name === "skill_read" || name.endsWith("__skill_read")) return text(args.name);
  if (name === "tool_invoke" || name.endsWith("__tool_invoke")) {
    const call = args.arguments && typeof args.arguments === "object" ? args.arguments : {};
    return args.name === "skill_read" ? text((call as Record<string, unknown>).name) : null;
  }
  if (name === "Read") return SKILL_FILE.exec(text(args.file_path) ?? "")?.[1] ?? null;
  if (/\bsed\s+(?:-[a-zA-Z]*\s+)*-i|>\s*\S*SKILL\.md/.test(input)) return null;
  return SKILL_FILE_READ.exec(input)?.[1] ?? null;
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
  if (activity.type === "subagent") {
    const label = clip(activity.title || activity.id, 64);
    if (activity.text) {
      addItem(categories, "agents", label, activity.text.length);
    }
    return;
  }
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
  const after = messages.filter((message) => message.timestamp >= cutoff);
  return after.length > 0 ? after : messages;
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

function scaleItems(items: Map<string, RawItem>, scale: number) {
  return [...items.entries()]
    .map(([label, item]) => ({
      label,
      tokens: Math.max(1, Math.round(item.tokens * scale)),
      count: item.count,
    }))
    .sort((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label));
}

function buildCategories(
  categories: Map<ChatContextBreakdownCategoryId, RawCategory>,
  scale: number,
  totalTokens: number,
  extra: { baselineTokens?: number } = {},
): ChatContextBreakdownCategory[] {
  const result: Array<{
    id: ChatContextBreakdownCategoryId;
    tokens: number;
    count: number;
    items: Array<{ label: string; tokens: number; count: number }>;
    itemTotal: number;
  }> = [];

  for (const [id, bucket] of categories) {
    const items = scaleItems(bucket.items, scale);
    const tokens = items.reduce((sum, item) => sum + item.tokens, 0);
    if (tokens <= 0) continue;
    result.push({
      id,
      tokens,
      count: bucket.count,
      items: items.slice(0, MAX_ITEMS_PER_CATEGORY),
      itemTotal: items.length,
    });
  }

  const baselineTokens = extra.baselineTokens ?? 0;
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
    share: totalTokens > 0 ? Math.min(1, category.tokens / totalTokens) : 0,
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
      categories: buildCategories(categories, 1, totalTokens),
    };
  }

  if (estimatedTokens <= measured) {
    return {
      contextTokens: measured,
      estimatedTokens,
      totalTokens: measured,
      estimated: false,
      warning: null,
      categories: buildCategories(categories, 1, measured, {
        baselineTokens: measured - estimatedTokens,
      }),
    };
  }

  const over = (estimatedTokens - measured) / measured;
  const scale = measured / estimatedTokens;
  const categoriesOut = buildCategories(categories, scale, measured);
  const scaledTotal = categoriesOut.reduce((sum, category) => sum + category.tokens, 0);
  const difference = measured - scaledTotal;
  if (difference !== 0 && categoriesOut[0]) {
    categoriesOut[0] = {
      ...categoriesOut[0],
      tokens: Math.max(0, categoriesOut[0].tokens + difference),
    };
    for (const category of categoriesOut) {
      category.share = Math.min(1, category.tokens / measured);
    }
    categoriesOut.sort(
      (left, right) => right.tokens - left.tokens || left.id.localeCompare(right.id),
    );
  }
  const percent = Math.round(over * 100);
  return {
    contextTokens: measured,
    estimatedTokens,
    totalTokens: measured,
    estimated: false,
    warning:
      over > 0.05
        ? `Transcript estimates are ${percent}% above the recorded context; values are scaled to match.`
        : null,
    categories: categoriesOut,
  };
}
