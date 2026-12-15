import { previewLink, previewWebUrl } from "@orcai/core/desktop-preview";
import { workspacePage } from "./workspace-navigation";

const PREFIX = "#orc-preview-file=";
const appSection =
  /^\/(?:tasks|sessions|terminals|knowledge|projects|jobs|scratchpad|skills)(?:\/|$)/;

function isAppRoute(href: string): boolean {
  if (!href.startsWith("/")) return false;
  const path = href.split(/[?#]/, 1)[0].replace(/\/$/, "");
  if (!path) return false;
  if (appSection.test(path) || workspacePage(path)?.path === path) return true;
  return (
    /^\/audit\/[^/]+$/.test(path) ||
    /^\/flows\/(?:tasks\/[^/]+\/)?runs\/[^/]+$/.test(path) ||
    /^\/packages\/(?:agents|item)(?:\/[^/]+)?$/.test(path)
  );
}

const pathPattern =
  /(?<![\w.:/\\@])(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/)?[\w.%~+-][\w.@%~+\\/-]*\.(?=[A-Za-z0-9]{0,11}[A-Za-z])[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?(?![\w/\\@])/g;
type MarkdownNode = {
  type: string;
  url?: string;
  alt?: string;
  value?: string;
  children?: MarkdownNode[];
};

function fileAnchor(path: string): string | null {
  if (isAppRoute(path) || previewLink(path)?.kind !== "file") return null;
  try {
    return PREFIX + encodeURIComponent(path);
  } catch {
    return null;
  }
}

function autoLinkText(node: MarkdownNode): MarkdownNode[] {
  if (!node.value) return [node];
  const parts: MarkdownNode[] = [];
  let end = 0;
  for (const match of node.value.matchAll(pathPattern)) {
    const path = match[0];
    const url = fileAnchor(path);
    if (!url) continue;
    if (match.index > end) parts.push({ type: "text", value: node.value.slice(end, match.index) });
    parts.push({ type: "link", url, children: [{ type: "text", value: path }] });
    end = match.index + path.length;
  }
  if (!parts.length) return [node];
  if (end < node.value.length) parts.push({ type: "text", value: node.value.slice(end) });
  return parts;
}

/** The preview browser has no app auth, so links to the app's own origin belong in the router. */
export function appRouteDestination(href: string, origin: string): string | null {
  const web = previewWebUrl(href.startsWith("/") && !href.startsWith("//") ? origin + href : href);
  if (!web) return null;
  const url = new URL(web);
  if (url.origin !== origin) return null;
  const route = `${url.pathname}${url.search}${url.hash}`;
  return isAppRoute(route) ? route : null;
}

export function previewFileDestination(href: string): string | null {
  if (!href.startsWith(PREFIX)) return null;
  try {
    return decodeURIComponent(href.slice(PREFIX.length));
  } catch {
    return null;
  }
}

export function checkoutRelativeFile(cwd: string, root: string, target: string): string | null {
  const normalize = (path: string) => path.replace(/\\/g, "/").replace(/\/$/, "");
  const folder = normalize(cwd);
  const checkout = normalize(root);
  let input = normalize(target);
  if (input.startsWith("file:")) {
    try {
      const url = new URL(input);
      if (url.hostname || url.search || url.hash) return null;
      input = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, "");
    } catch {
      return null;
    }
  }
  if (input.startsWith("//") || input.includes("\0")) return null;
  const path = /^(?:[a-z]:)?\//i.test(input) ? input : `${folder}/${input}`;
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      if (segments.length < 2) return null;
      segments.pop();
    } else if (part !== ".") segments.push(part);
  }
  const resolved = segments.join("/");
  const prefix = `${checkout}/`;
  const windows = /^[a-z]:\//i.test(prefix);
  const inside = windows
    ? resolved.toLowerCase().startsWith(prefix.toLowerCase())
    : resolved.startsWith(prefix);
  return inside && resolved.length > prefix.length ? resolved.slice(prefix.length) : null;
}

/** File destinations become inert internal anchors before URL hardening runs. */
export function remarkPreviewFiles() {
  return (tree: MarkdownNode): void => {
    function visit(node: MarkdownNode): MarkdownNode[] {
      if (node.type === "text") return autoLinkText(node);
      if (node.type === "inlineCode" && node.value) {
        const match = node.value.matchAll(pathPattern).next().value;
        const url = match?.[0] === node.value ? fileAnchor(node.value) : null;
        if (url) return [{ type: "link", url, children: [node] }];
      }
      if (node.url && ["link", "definition", "image"].includes(node.type)) {
        const url = fileAnchor(node.url);
        if (url) {
          node.url = url;
          if (node.type === "image") {
            node.type = "link";
            node.children = [{ type: "text", value: node.alt || "Open image" }];
          }
        }
      }
      if (node.children && !["link", "linkReference"].includes(node.type))
        node.children = node.children.flatMap(visit);
      return [node];
    }
    visit(tree);
  };
}
