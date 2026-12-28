export const WORKSPACE_SECTIONS = [
  {
    id: "activity",
    label: "Activity",
    path: "/activity",
    pages: [
      { id: "dashboard", label: "Activity", path: "/activity" },
      { id: "jobs", label: "Jobs", path: "/jobs" },
      { id: "webhooks", label: "Webhooks", path: "/webhooks" },
      { id: "audit", label: "Audit", path: "/audit" },
    ],
  },
  {
    id: "chat",
    label: "Chat",
    path: "/chat",
    pages: [{ id: "chat", label: "Chat", path: "/chat" }],
  },
  {
    id: "tasks",
    label: "Tasks",
    path: "/tasks",
    pages: [{ id: "tasks", label: "Tasks", path: "/tasks" }],
  },
  {
    id: "knowledge",
    label: "Knowledge",
    path: "/knowledge/base",
    pages: [
      { id: "knowledge", label: "Knowledge base", path: "/knowledge/base" },
      { id: "memories", label: "Memories", path: "/knowledge/memories" },
      { id: "scratchpads", label: "Scratchpads", path: "/knowledge/scratchpads" },
    ],
  },
  {
    id: "terminals",
    label: "Terminals",
    path: "/terminals",
    pages: [{ id: "terminals", label: "Terminals", path: "/terminals" }],
  },
  {
    id: "library",
    label: "Library",
    path: "/skills",
    pages: [
      { id: "skills", label: "Skills", path: "/skills" },
      { id: "packages", label: "Packages", path: "/packages" },
      { id: "agents", label: "Agents", path: "/packages/agents" },
      { id: "rules", label: "Rules", path: "/rules" },
      { id: "flows", label: "Flows", path: "/flows" },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    path: "/settings",
    pages: [{ id: "settings", label: "Settings", path: "/settings" }],
  },
] as const;

export function pathMatches(pathname: string, path: string) {
  return pathname === path || pathname.startsWith(`${path}/`);
}

/** Carry global workspace state, without leaking a page's filters into another feature. */
export function workspaceDestination(
  path: string,
  projectId: string,
  currentSearch: string,
  currentPathname = "",
) {
  const [pathname, destinationSearch = ""] = path.split("?", 2);
  const query = new URLSearchParams(destinationSearch);
  query.set("project", projectId);
  const current = new URLSearchParams(currentSearch);
  if (current.get("chat") === "open") {
    query.set("chat", "open");
    const fromChatPage = currentPathname === "/chat" || current.get("chat") === "full";
    const sideThread = fromChatPage ? current.get("sideChatThread") : current.get("chatThread");
    if (sideThread) {
      if (pathname === "/chat") query.set("sideChatThread", sideThread);
      else query.set("chatThread", sideThread);
    }
  }
  return `${pathname}?${query}`;
}

export function workspaceSection(pathname: string) {
  return WORKSPACE_SECTIONS.find((section) =>
    section.pages.some((page) => pathMatches(pathname, page.path)),
  );
}

/** Header-reachable pages that are not sidebar destinations (like chat). */
const STANDALONE_PAGES = [
  { id: "flow-run", label: "Flow run", path: "/flows/runs" },
  { id: "notifications", label: "Notifications", path: "/notifications" },
] as const;

export function workspacePage(pathname: string) {
  const pages = [...(workspaceSection(pathname)?.pages ?? []), ...STANDALONE_PAGES];
  return pages
    .slice()
    .reverse()
    .find((page) => pathMatches(pathname, page.path));
}
