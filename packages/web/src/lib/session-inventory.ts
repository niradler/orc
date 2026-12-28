import type { ChatMessage } from "@orcai/core/chat";
import { parseChatUiSpec } from "@orcai/core/chat-ui";
import type { SessionArtifacts } from "@orcai/sdk/types";
import { maskCode, splitAgentMessage, splitTurnPreamble, splitUiBlocks } from "./agent-message";
import { sessionImages } from "./chat-tools";
import { scratchpadPath } from "./scratchpad-routes";

export const groups = [
  "Pinned messages",
  "Visuals",
  "Scratchpads",
  "Images",
  "Links",
  "Pull requests",
  "Issues",
  "Tasks",
  "Flows",
] as const;
type Group = (typeof groups)[number];
type Entry = {
  kind: Group;
  key: string;
  title: string;
  subtitle?: string;
  href?: string;
  trend?: string;
  source?: string;
  flow?: { taskId?: string; runId?: string };
  padId?: string;
  gallery?: ReturnType<typeof sessionImages>;
  text?: string;
  diagram?: string;
  associated?: boolean;
  time?: number;
};
export type InventoryItem = Entry & { refs: { id: string; time: number }[] };

function link(raw: string, label?: string): Entry | undefined {
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
    const github =
      url.hostname === "github.com" &&
      url.pathname.match(/^\/([\w.-]+\/[\w.-]+)\/(pull|issues)\/(\d+)\/?$/);
    if (github) {
      const [, repo, type, num] = github;
      return {
        kind: type === "pull" ? "Pull requests" : "Issues",
        key: `${type}:${repo.toLowerCase()}#${num}`,
        title: label || `${repo} #${num}`,
        subtitle: `${repo} #${num}`,
        href: url.href,
      };
    }
    return {
      kind: "Links",
      key: url.href,
      title: label || decodeURI(url.pathname).replace(/^\/|\/$/g, "") || url.hostname,
      subtitle: url.hostname,
      href: url.href,
    };
  } catch {
    return;
  }
}

function pad(id: string, title?: string): Entry {
  return {
    kind: "Scratchpads",
    key: `pad:${id}`,
    padId: id,
    title: title || `Scratchpad ${id}`,
    href: scratchpadPath(id),
  };
}

function flow(props: Record<string, unknown>, source: string): Entry {
  const { taskId, runId, draftId } = props;
  const ref =
    typeof taskId === "string" ? { taskId } : typeof runId === "string" ? { runId } : undefined;
  return {
    kind: "Flows",
    key: ref?.taskId
      ? `flow:task:${ref.taskId}`
      : ref?.runId
        ? `flow:run:${ref.runId}`
        : typeof draftId === "string"
          ? `flow:draft:${draftId}`
          : source,
    flow: ref,
    title: typeof props.name === "string" ? props.name : "Flow preview",
    source,
  };
}
function visual(source: string, entries: Entry[]): Entry | undefined {
  const parsed = parseChatUiSpec(source);
  if (!parsed.ok && !parsed.padId) return;
  const value = JSON.parse(source);
  const root = Object.keys(value.elements).includes(value.root)
    ? value.elements[value.root]
    : undefined;
  if (!root) return;
  const props = root.props ?? {};
  const type = root.type;
  if (type === "Scratchpad" && parsed.ok) return pad(props.id);
  if (type === "Task" && parsed.ok)
    return {
      kind: "Tasks",
      key: `task:${props.id}`,
      title: `Task ${props.id}`,
      href: `/tasks/${props.id}`,
      source,
    };
  if (parsed.ok) {
    if (type === "FlowPreview") return flow(props, source);
    for (const element of Object.values(parsed.spec.elements)) {
      if (element.type === "FlowPreview") entries.push(flow(element.props, source));
      if (element.type === "Scratchpad" && typeof element.props.id === "string")
        entries.push(pad(element.props.id));
    }
  }
  const title = [props.title, props.caption, props.label].find(
    (v) => typeof v === "string" && v.trim(),
  );
  const values: number[] | undefined =
    parsed.ok && type === "Chart" ? props.series?.[0]?.values : undefined;
  const low = values ? Math.min(...values) : 0;
  const range = values ? Math.max(...values) - low : 0;
  return {
    trend: values
      ?.map(
        (v, i) =>
          `${(i * 160) / Math.max(1, values.length - 1)},${27 - (24 * (v - low)) / (range || 1)}`,
      )
      .join(" "),
    kind: "Visuals",
    key: `ui:${source}`,
    title: title || type,
    subtitle: value.source?.padId ? `${type} · Live` : type,
    source,
  };
}

function visibleText(message: ChatMessage) {
  const visible =
    message.role === "user"
      ? (splitTurnPreamble(message.content)?.rest ?? message.content)
      : message.content;

  return splitAgentMessage(visible)
    .filter((part) => part.kind === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

const cache = new WeakMap<ChatMessage, Entry[]>();
function discover(message: ChatMessage) {
  const cached = cache.get(message);
  if (cached) return cached;
  const entries: Entry[] = [];
  const { images, attachments } = sessionImages([message]);
  for (const image of images)
    entries.push({
      kind: "Images",
      key: `image:${image.src}`,
      title: image.name || "Screenshot",
      gallery: { images: [image], attachments: [] },
    });
  for (const file of attachments)
    entries.push({
      kind: "Images",
      key: `file:${file.id}`,
      title: file.name,
      gallery: { images: [], attachments: [file] },
    });
  const visible = visibleText(message);
  for (const part of splitUiBlocks(visible)) {
    if (part.kind === "ui") {
      const entry = message.role === "assistant" && part.complete && visual(part.source, entries);
      if (entry) entries.push(entry);
      continue;
    }
    if (part.text.includes("mermaid")) {
      for (const block of splitUiBlocks(part.text, "mermaid")) {
        if (block.kind !== "ui" || !block.complete || !block.source.trim()) continue;
        const title = block.source.match(/^title:\s*(.+)$/m)?.[1] ?? "Mermaid diagram";
        entries.push({
          kind: "Visuals",
          key: `diagram:${block.source}`,
          title,
          subtitle: "Diagram",
          diagram: block.source,
        });
      }
    }
    if (!/https?:\/\//i.test(part.text)) continue;
    const prose = maskCode(part.text);
    for (const m of prose.matchAll(
      /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"']+/gi,
    )) {
      const entry = link(m[2] ?? m[0].replace(/[.,;:!?)}\]]+$/, ""), m[1]);
      if (entry) entries.push(entry);
    }
  }
  cache.set(message, entries);
  return entries;
}

export function inventory(
  messages: readonly ChatMessage[],
  data: SessionArtifacts | undefined,
  pins: readonly string[],
) {
  const items = new Map<string, InventoryItem>();
  function add(entry: Entry | undefined, message?: ChatMessage) {
    if (!entry) return;
    const old = items.get(entry.key);
    const refs = old?.refs ?? [];
    if (message && refs[refs.length - 1]?.id !== message.id)
      refs.push({ id: message.id, time: message.timestamp });
    items.delete(entry.key);
    items.set(entry.key, {
      ...old,
      ...entry,
      ...(old?.associated ? { title: old.title, href: old.href } : {}),
      associated: !message || old?.associated,
      time: message?.timestamp ?? entry.time,
      refs,
    });
  }
  for (const p of data?.scratchpads ?? []) add({ ...pad(p.id, p.title), time: p.updated_at });
  for (const task of data?.tasks ?? [])
    add({
      kind: "Tasks",
      key: `task:${task.id}`,
      title: task.title,
      subtitle: task.status,
      time: task.updated_at,
      href: `/tasks/${task.id}`,
    });
  for (const run of data?.flow_runs?.slice().reverse() ?? [])
    add({
      kind: "Flows",
      key: run.task_id ? `flow:task:${run.task_id}` : `flow:run:${run.id}`,
      title: run.name,
      subtitle: run.status,
      time: run.started_at,
      source: JSON.stringify({
        root: "run",
        elements: {
          run: {
            type: "FlowPreview",
            props: run.task_id ? { taskId: run.task_id } : { runId: run.id },
          },
        },
      }),
    });
  for (const p of data?.github_pulls ?? []) add(link(p.url));
  for (const i of data?.github_issues ?? []) add(link(i.url, i.title ?? undefined));
  for (const message of messages) {
    if (message.automation) continue;
    for (const entry of discover(message)) add(entry, message);
    if (pins.includes(message.id)) {
      const text = visibleText(message);
      if (!text) continue;
      add(
        {
          kind: "Pinned messages",
          key: `pin:${message.id}`,
          title: text.slice(0, 100),
          text,
          subtitle: message.role === "user" ? "You" : "Assistant",
        },
        message,
      );
    }
  }
  // Transcript order is authoritative. Imported turns without clocks can have
  // the current load time, so never sort two chat references by timestamp.
  const timeline = [...items.values()].reverse();
  const resources = timeline
    .filter((item) => !item.refs.length)
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  const result: InventoryItem[] = [];
  for (const item of timeline) {
    if (!item.refs.length) continue;
    while (resources.length && (resources[resources.length - 1]?.time ?? 0) > (item.time ?? 0)) {
      const next = resources.pop();
      if (next) result.push(next);
    }
    result.push(item);
  }
  return result.concat(resources.reverse());
}
