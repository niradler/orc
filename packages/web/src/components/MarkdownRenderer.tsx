import { previewLink } from "@orcai/core/desktop-preview";
import { code } from "@streamdown/code";
import { mermaid } from "@streamdown/mermaid";
import { ImageIcon } from "lucide-react";
import {
  type ComponentProps,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  type ReactElement,
  type ReactNode,
  useContext,
  useMemo,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { defaultComponents, defaultRemarkPlugins, Streamdown } from "streamdown";
import { chatUiHref } from "@/components/chat-ui/primitives";
import { MarkdownLinkDialog } from "@/components/MarkdownLinkDialog";
import { desktopBridge } from "@/lib/desktop-bridge";
import { ChatFilePreviewContext, useDesktopPreview } from "@/lib/desktop-preview-context";
import { imageRendering } from "@/lib/markdown-images";
import {
  appRouteDestination,
  previewFileDestination,
  remarkPreviewFiles,
} from "@/lib/markdown-preview-links";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { remarkWikiLinks, type WikiLinks, wikiLinkKey } from "@/lib/wiki-links";

const plugins = { code, mermaid };
const DefaultMarkdownLink = defaultComponents.a;
const MarkdownLinkContext = createContext<{
  wikiLinks: WikiLinks | undefined;
  previewLinks: boolean;
}>({ wikiLinks: undefined, previewLinks: false });

type ElementProps = ComponentProps<"img"> | Record<string, unknown>;

/** Remote images are links, never loads: see imageRendering. */
function MarkdownImage(props: ElementProps) {
  const alt = typeof props.alt === "string" ? props.alt : "";
  const shown = imageRendering(props.src);
  if (shown.kind === "inline") return <img src={shown.src} alt={alt} className="max-w-full" />;
  if (shown.kind === "text") return alt ? <span>[{alt}]</span> : null;
  return (
    <a
      href={shown.href}
      target="_blank"
      rel="noopener noreferrer nofollow"
      referrerPolicy="no-referrer"
      data-testid="markdown-remote-image"
      title={`Remote image, not loaded: ${shown.href}`}
      className="inline-flex items-center gap-1 text-primary underline"
    >
      <ImageIcon size={14} className="shrink-0" />
      {alt || shown.href}
    </a>
  );
}

/** Links and wiki links look alike: always underlined, since link colour alone matches body text. */
const LINK =
  "text-primary underline decoration-outline underline-offset-2 hover:decoration-current";

function PreviewMarkdownLink({
  href,
  files,
  children,
}: {
  href?: string;
  files: boolean;
  children?: ReactNode;
}) {
  const preview = useDesktopPreview();
  const navigate = useNavigate();
  const location = useLocation();
  const openChatFile = useContext(ChatFilePreviewContext);
  const [fileError, setFileError] = useState<string | null>(null);
  const file = href ? previewFileDestination(href) : null;
  const path = file ? previewLink(file) : null;
  if (openChatFile && files && path?.kind === "file") {
    return (
      <>
        <button
          type="button"
          data-testid="chat-file-link"
          className={cn(LINK, "inline text-left break-all")}
          onClick={() => {
            setFileError(null);
            void openChatFile(path.target, path.line).catch((error: unknown) =>
              setFileError(error instanceof Error ? error.message : "Could not open file"),
            );
          }}
        >
          {children}
        </button>
        {fileError && (
          <span role="alert" className="ml-2 text-xs text-error">
            {fileError}
          </span>
        )}
      </>
    );
  }
  if (!preview) return <DefaultMarkdownLink href={href}>{children}</DefaultMarkdownLink>;
  const destination = href ? (previewFileDestination(href) ?? href) : undefined;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={LINK}
      onClick={(event) => {
        if (!preview || !destination) return;
        const route = appRouteDestination(destination, window.location.origin);
        if (route) {
          event.preventDefault();
          if (event.ctrlKey || event.metaKey)
            void desktopBridge()?.preview?.externalUrl(new URL(route, window.location.origin).href);
          else navigate(chatUiHref(route, location.search, location.pathname));
          return;
        }
        const link = previewLink(destination);
        if (!link || (link.kind === "file" && !files)) return;
        event.preventDefault();
        if ((event.ctrlKey || event.metaKey) && /^https?:/i.test(destination))
          void desktopBridge()?.preview?.externalUrl(destination);
        else void preview.openLink(destination);
      }}
    >
      {children}
    </a>
  );
}

// A stable component type keeps Streamdown's open dialog mounted through chat/context updates.
function MarkdownAnchor(props: ComponentProps<"a"> | Record<string, unknown>) {
  const { wikiLinks, previewLinks } = useContext(MarkdownLinkContext);
  const href = typeof props.href === "string" ? props.href : undefined;
  const children = props.children as ReactNode;
  if (href?.startsWith("#wiki-")) {
    const slug = wikiLinkKey(decodeURIComponent(href.slice(6)));
    return wikiLinks?.slugs.includes(slug) ? (
      <button
        type="button"
        data-testid={`wiki-link-${slug}`}
        className={LINK}
        onClick={() => wikiLinks?.select(slug)}
      >
        {children}
      </button>
    ) : (
      <span>{children}</span>
    );
  }
  return (
    <PreviewMarkdownLink href={href} files={previewLinks}>
      {children}
    </PreviewMarkdownLink>
  );
}

type ChildProps = { children?: ReactNode; node?: { tagName?: string } };

/** The item's own text, without nested lists, to name its checkbox. */
function itemText(children: ReactNode): string {
  const parts: string[] = [];
  const walk = (node: ReactNode): boolean => {
    if (typeof node === "string" || typeof node === "number") parts.push(String(node));
    else if (Array.isArray(node)) return node.every(walk);
    else if (isValidElement<ChildProps>(node)) {
      const tag = node.props.node?.tagName;
      if (tag === "ul" || tag === "ol") return false;
      walk(node.props.children);
    }
    return true;
  };
  walk(children);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** A task item's checkbox is named by the item, so it is not announced as an unlabeled control. */
function MarkdownListItem({
  children,
  className,
  node: _node,
  ...props
}: ComponentProps<"li"> & { node?: unknown }) {
  const task = typeof className === "string" && className.includes("task-list-item");
  const label = task ? itemText(children) : "";
  return (
    <li className={cn("py-1 [&>p]:inline", className)} data-streamdown="list-item" {...props}>
      {task
        ? (Array.isArray(children) ? children : [children]).map((child, index) =>
            isValidElement(child) && child.type === "input"
              ? cloneElement(child as ReactElement<ComponentProps<"input">>, {
                  // biome-ignore lint/suspicious/noArrayIndexKey: markdown children are static
                  key: index,
                  "aria-label": label || "Task",
                })
              : child,
          )
        : children}
    </li>
  );
}

/** Shared by both densities: underlined links, and task items show a checkbox instead of a bullet. */
const PROSE =
  "[&_a]:text-primary [&_a]:underline [&_a]:decoration-outline [&_a]:underline-offset-2 [&_a:hover]:decoration-current [&_.contains-task-list]:list-none [&_.contains-task-list]:pl-0 [&_li_.contains-task-list]:pl-6 [&_.task-list-item>input]:mr-2 [&_.task-list-item>input]:align-middle";

export const MarkdownRenderer = memo(function MarkdownRenderer({
  children,
  wikiLinks,
  readable = false,
  chat = false,
  previewLinks = false,
}: {
  children: string;
  wikiLinks?: WikiLinks;
  readable?: boolean;
  chat?: boolean;
  previewLinks?: boolean;
}) {
  const { theme } = useTheme();
  const preview = useDesktopPreview();
  const filePreview = useContext(ChatFilePreviewContext);
  const linkPreview = preview || filePreview;
  const linkSettings = useMemo(() => ({ wikiLinks, previewLinks }), [wikiLinks, previewLinks]);
  const mermaidOptions = useMemo(
    () => ({ config: { theme: theme === "dark" ? ("dark" as const) : ("default" as const) } }),
    [theme],
  );
  return (
    <MarkdownLinkContext.Provider value={linkSettings}>
      <Streamdown
        mode="static"
        lineNumbers={!chat}
        plugins={plugins}
        linkSafety={{
          enabled: true,
          renderModal: (props) => (props.isOpen ? <MarkdownLinkDialog {...props} /> : null),
        }}
        components={{
          img: MarkdownImage,
          li: MarkdownListItem,
          ...(wikiLinks || linkPreview ? { a: MarkdownAnchor } : {}),
        }}
        {...(wikiLinks || linkPreview
          ? {
              remarkPlugins: [
                ...(linkPreview && previewLinks ? [remarkPreviewFiles] : []),
                ...Object.values(defaultRemarkPlugins),
                ...(wikiLinks ? [remarkWikiLinks] : []),
              ],
            }
          : {})}
        shikiTheme={["github-light", "github-dark"]}
        mermaid={mermaidOptions}
        controls={{
          table: false,
          code: { copy: true, download: false },
          mermaid: {
            copy: true,
            download: false,
            fullscreen: true,
            panZoom: true,
          },
        }}
        className={cn(
          PROSE,
          readable
            ? // A document page's own title is larger than any content heading. Headings sit
              // closer to the section they open than to the one before; lists stay compact.
              // Streamdown spaces its blocks with space-y, whose sibling selector outranks plain
              // descendant rules, so block spacing here is marked important.
              "text-base leading-[1.65] text-on-surface *:my-4! [&_pre]:max-w-full [&_pre]:overflow-auto [&_pre]:text-sm [&_:is(h1,h2,h3,h4,h5,h6)]:mb-2! [&_:is(h1,h2,h3,h4,h5,h6)]:font-medium [&_:is(h1,h2,h3,h4,h5,h6)]:leading-snug [&_h1]:mt-10! [&_h1]:text-2xl [&_h2]:mt-8! [&_h2]:text-xl [&_h3]:mt-6! [&_h3]:text-lg [&_:is(h4,h5,h6)]:mt-5! [&_:is(h4,h5,h6)]:text-base [&>:is(ul,ol)]:my-3! [&_:is(ul,ol)]:list-outside [&_:is(ul,ol)]:pl-6 [&_li]:py-0.5 [&_li>:is(ul,ol)]:my-1 [&_img]:max-w-full [&_table]:text-sm [&>*:first-child]:mt-0! [&>*:last-child]:mb-0!"
            : chat
              ? "text-on-surface [&_p]:my-3 [&_pre]:max-w-full [&_pre]:overflow-auto [&_pre]:text-[0.8125em] [&_:is(h1,h2,h3,h4)]:mt-6 [&_:is(h1,h2,h3,h4)]:mb-2 [&_:is(h1,h2,h3,h4)]:font-semibold [&_:is(h1,h2,h3,h4)]:leading-snug [&_h1]:text-[1.375em] [&_h2]:text-[1.25em] [&_h3]:text-[1.125em] [&_h4]:text-[1em] [&_:is(ul,ol)]:my-3 [&_li]:py-0.5 [&_table]:text-[0.875em] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0"
              : "text-sm leading-relaxed text-on-surface [&_p]:my-2 [&_pre]:max-w-full [&_pre]:overflow-auto [&_pre]:text-xs [&_h1]:text-xl [&_h2]:text-lg [&_h3]:text-base [&_ul]:my-2 [&_ol]:my-2",
        )}
      >
        {children}
      </Streamdown>
    </MarkdownLinkContext.Provider>
  );
});
