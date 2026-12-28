import type { SessionDelivery, SessionDeliveryLink } from "@orcai/core/session-messages";
import { scratchpadPath } from "./scratchpad-routes";

/**
 * Notifications and bookmarks stored before the session list moved into the
 * chat page still carry `/sessions?session=…`. Point those at the chat page
 * so an old link still opens the session it names.
 */
export function sessionPath(path: string): string {
  const url = new URL(path, "http://localhost");
  const thread = url.searchParams.get("chatThread");
  if (thread && url.searchParams.get("chat") === "open") {
    const next = new URLSearchParams({ chatThread: thread });
    next.set("project", url.searchParams.get("project") ?? "all");
    return `/chat?${next}`;
  }
  if (path !== "/sessions" && !path.startsWith("/sessions?")) return path;
  const id = url.searchParams.get("session");
  const next = new URLSearchParams(url.searchParams);
  next.delete("session");
  if (id) next.set("sessionLive", id);
  else next.set("sessionList", "show");
  const query = next.toString();
  return query ? `/chat?${query}` : "/chat";
}

const resources = {
  task: { label: "Task", path: "/tasks/" },
  pad: { label: "Pad", path: scratchpadPath },
  thread: { label: "Chat", path: "/chat?chatThread=" },
  session: { label: "Session", path: "/chat?sessionLive=" },
} as const;

export function sessionHref(id: string, thread?: string | null) {
  return resources[thread ? "thread" : "session"].path + encodeURIComponent(thread || id);
}

export function deliverySessionHref(delivery: SessionDelivery): string | null {
  const id = delivery.session_id;
  return id ? sessionHref(id, delivery.kind === "child_outcome" ? id : null) : null;
}

export function deliveryLinkHref(link: SessionDeliveryLink): string {
  if (link.kind === "url") return link.url;
  if (link.kind === "pad") return resources.pad.path(link.id);
  if (link.kind === "kb")
    return `/knowledge/base?kb=${encodeURIComponent(link.kb_id)}&document=${encodeURIComponent(link.document_id)}`;
  const scope = link.project_id ? `?project=${encodeURIComponent(link.project_id)}` : "";
  return resources[link.kind].path + encodeURIComponent(link.id) + scope;
}

export function deliveryLinkLabel(link: SessionDeliveryLink): string {
  if (link.label) return link.label;
  if (link.kind === "kb") return "KB document";
  return link.kind === "url" ? new URL(link.url).hostname : resources[link.kind].label;
}
