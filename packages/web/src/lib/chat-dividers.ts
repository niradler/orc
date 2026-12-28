import type { ChatActivity, ChatMessage, CompactionContext } from "@orcai/core/chat";
import { groupChatMessages } from "./chat-message-groups";
import { formatTokenCount } from "./token-count";

export type CompactionTrigger = "manual" | "auto" | null;

export type ChatDivider =
  | { type: "model"; model: string }
  | {
      type: "compact";
      pre: number | null;
      post: number | null;
      trigger: CompactionTrigger;
    };

type Section = { activity: ChatActivity[]; content: string; divider?: ChatDivider };
type Boundary = { at: number; divider: ChatDivider; marker?: string };

function isMarker(item: ChatActivity) {
  return (
    item.type === "status" && item.text === "Context compacted." && item.startedAt !== undefined
  );
}

// A display bubble can contain many imported messages or one streaming turn.
// Keep the bubble (and its actions) intact and split only its presentation.
function sectionsFor(messages: ChatMessage[], boundaries: Boundary[]) {
  let section: Section = { content: "", activity: [] };
  const sections = [section];
  let next = 0;
  function advance(time: number, marker?: string) {
    while (
      boundaries[next] &&
      (boundaries[next].marker ? boundaries[next].marker === marker : boundaries[next].at <= time)
    ) {
      section = { content: "", activity: [], divider: boundaries[next++].divider };
      sections.push(section);
    }
  }
  for (const message of messages) {
    let offset = 0;
    const append = (end: number) => {
      if (end <= offset) return;
      if (!offset && section.content) section.content += "\n\n";
      section.content += message.content.slice(offset, end);
      offset = end;
    };
    let time = message.turn?.startedAt ?? message.timestamp;
    const hasOffsets = message.activity?.some(
      (item) => "contentOffset" in item && item.contentOffset !== undefined,
    );
    for (const item of message.activity ?? []) {
      if ("startedAt" in item && item.startedAt !== undefined) time = item.startedAt;
      if ("contentOffset" in item && item.contentOffset !== undefined) append(item.contentOffset);
      else if (
        !hasOffsets &&
        messages.length === 1 &&
        !offset &&
        boundaries[0] &&
        time >= boundaries[0].at
      )
        append(message.content.length);
      advance(time, item.id);
      if (isMarker(item)) continue;
      if (section.content) {
        section = { content: "", activity: [] };
        sections.push(section);
      }
      section.activity.push(item);
    }
    advance(message.timestamp);
    append(message.content.length);
  }
  advance(Number.POSITIVE_INFINITY);
  return sections;
}

type DividerCompaction = {
  recorded_at: string | null;
  pre_tokens: number | null;
  post_tokens: number | null;
  trigger?: CompactionTrigger | undefined;
};

/**
 * Dividers mark real boundaries only: a recorded model change between
 * consecutive assistant turns, and a recorded compaction placed on the first
 * message that follows it. Anything without a recorded time or model is left
 * out rather than guessed.
 */
export function chatDividers(
  messages: ChatMessage[],
  compactions: readonly DividerCompaction[] = [],
  live?: ChatMessage,
) {
  const { displayId } = groupChatMessages(messages);
  const inline = new Map<string, Section[]>();
  const splits = new Map<string, Boundary[]>();
  const groups = new Map<string, ChatMessage[]>();
  const source = live ? [...messages, live] : messages;
  for (const message of source) {
    if (message.role !== "assistant") continue;
    const id = displayId.get(message.id) ?? message.id;
    const group = groups.get(id) ?? [];
    group.push(message);
    groups.set(id, group);
  }
  const byMessage = new Map<string, ChatDivider[]>();
  const trailing: ChatDivider[] = [];
  const idleCompactionSizes = new Map<string, CompactionContext>();
  const automatic = messages.flatMap(({ id, turn }) =>
    turn?.idleCompaction ? [{ id, turn }] : [],
  );
  const push = (id: string | null, divider: ChatDivider) => {
    if (!id) trailing.push(divider);
    else {
      const key = displayId.get(id) ?? id;
      byMessage.set(key, [...(byMessage.get(key) ?? []), divider]);
    }
  };

  let previousModel: string | undefined;
  let turnStart: string | null = null;
  for (const message of messages) {
    if (message.role === "user") {
      turnStart ??= message.id;
      continue;
    }
    if (message.model) {
      if (previousModel && previousModel !== message.model)
        push(turnStart ?? message.id, { type: "model", model: message.model });
      previousModel = message.model;
    }
    turnStart = null;
  }

  for (const compaction of compactions) {
    const at = compaction.recorded_at ? Date.parse(compaction.recorded_at) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    const idle = automatic.find(
      ({ turn }) => turn.startedAt <= at && at <= (turn.finishedAt ?? turn.startedAt),
    );
    if (idle) {
      if (compaction.pre_tokens !== null && compaction.post_tokens !== null)
        idleCompactionSizes.set(idle.id, {
          preTokens: compaction.pre_tokens,
          postTokens: compaction.post_tokens,
        });
      continue;
    }
    const divider: ChatDivider = {
      type: "compact",
      pre: compaction.pre_tokens,
      post: compaction.post_tokens,
      trigger: compaction.trigger ?? null,
    };
    const target = source.find((message) => message.timestamp >= at);
    const id = target && (displayId.get(target.id) ?? target.id);
    const group = id ? groups.get(id) : undefined;
    const first = group?.[0];
    if (
      id &&
      first &&
      (first.timestamp < at ||
        (first.turn?.startedAt ?? Infinity) < at ||
        first.activity?.some((item) => "startedAt" in item && (item.startedAt ?? Infinity) < at))
    ) {
      const list = splits.get(id) ?? [];
      list.push({ at, divider });
      splits.set(id, list);
    } else push(target?.id ?? null, divider);
  }
  for (const [id, group] of groups) {
    const list = (splits.get(id) ?? []).sort((a, b) => a.at - b.at);
    // The stream can lead the session usage snapshot. Anchor each boundary
    // to its event, then enrich it with recorded sizes when they arrive.
    if (group.length === 1 && !group[0]?.turn?.idleCompaction) {
      const markers = group[0]?.activity?.filter(isMarker) ?? [];
      const missing = Math.max(0, list.length - markers.length);
      for (const [index, marker] of markers.entries()) {
        if (!("startedAt" in marker) || marker.startedAt === undefined) continue;
        // Long turns retain only the newest activity. Do not move an older
        // recorded boundary forward to a newer, surviving status event.
        const boundary = list[missing + index];
        if (boundary) boundary.marker = marker.id;
        else
          list.push({
            at: marker.startedAt,
            marker: marker.id,
            divider: { type: "compact", pre: null, post: null, trigger: null },
          });
      }
    }
    if (list.length) inline.set(id, sectionsFor(group, list));
  }
  return { byMessage, trailing, idleCompactionSizes, inline };
}

/**
 * The divider's words. Only a recorded trigger is named, and the drop appears
 * only when both sizes were recorded, so a missing value never reads as zero.
 */
export function compactionDividerLabel(divider: {
  pre: number | null;
  post: number | null;
  trigger: CompactionTrigger;
}): { label: string; drop: string | null } {
  const label =
    divider.trigger === "auto"
      ? "Context compacted automatically"
      : divider.trigger === "manual"
        ? "Context compacted manually"
        : "Context compacted";
  return {
    label,
    drop:
      divider.pre !== null && divider.post !== null
        ? `${formatTokenCount(divider.pre, false)} → ${formatTokenCount(divider.post, false)} tokens`
        : null,
  };
}
