import type { ChannelConnection, ChannelHistory } from "@orcai/core/channels";
import { ValidationError } from "@orcai/core/errors";
import { type ChannelConversation, type ChannelReading, ProviderFailure } from "./base.js";
import { githubRequest, record, threadNumber } from "./github-api.js";
import { truncateMessage } from "./slack-context.js";

type Entry = Record<string, unknown>;
type Message = ChannelHistory["messages"][number];

const PAGE_SIZE = 100;
const MESSAGE_LIMIT = 8000;
const EXCERPT_LIMIT = 1000;
const SEARCH_RESULTS = 1000;
const sections = ["description", "comments", "reviews", "inline"] as const;
const qualifiers = new Set(
  "is type state author assignee mentions commenter involves label milestone in created updated closed merged comments reason review reviewed-by review-requested draft head base no".split(
    " ",
  ),
);

const str = (value: unknown) => (typeof value === "string" ? value : "");
const repositoryOf = (connection: ChannelConnection) =>
  str(connection.config.repository).toLowerCase();

function sourceRepository(entry: Entry): string {
  const url = str(entry.repository_url ?? entry.issue_url ?? entry.pull_request_url);
  return url.match(/\/repos\/([^/]+\/[^/]+)(?:\/|$)/)?.[1]?.toLowerCase() ?? "";
}

function message(entry: Entry, thread: string, id: string, limit = MESSAGE_LIMIT): Message {
  return {
    id,
    chat_id: sourceRepository(entry),
    thread_id: thread,
    sender: str(record(entry.user).login) || "ghost",
    time: str(entry.created_at ?? entry.submitted_at),
    text: truncateMessage(str(entry.body), limit),
    ...(str(entry.html_url) ? { link: str(entry.html_url) } : {}),
  };
}

function itemMessage(item: Entry, limit?: number): Message {
  const pull = item.pull_request ? record(item.pull_request) : undefined;
  const number = String(item.number);
  return {
    ...message(item, number, number, limit),
    kind: pull ? "pull request" : "issue",
    title: str(item.title),
    state: pull?.merged_at ? "merged" : str(item.state),
    ...(typeof item.comments === "number" ? { reply_count: item.comments } : {}),
  };
}

function sectionMessage(
  section: (typeof sections)[number],
  entry: Entry,
  thread: string,
): Message | null {
  const id = String(entry.id);
  if (section === "comments")
    return { ...message(entry, thread, `issuecomment-${id}`), kind: "comment" };
  if (section === "reviews") {
    const state = str(entry.state).toLowerCase().replaceAll("_", " ");
    if (state === "pending" || (state === "commented" && !entry.body)) return null;
    return { ...message(entry, thread, `pullrequestreview-${id}`), kind: "review", state };
  }
  const line = entry.line ?? entry.original_line;
  return {
    ...message(entry, thread, `discussion_r${id}`),
    kind: "inline comment",
    title: `${str(entry.path)}${typeof line === "number" ? `:${line}` : ""}`,
  };
}

export function githubConversationFromLink(link: string): ChannelConversation | null {
  const url = URL.parse(link);
  if (url?.protocol !== "https:" || !["github.com", "www.github.com"].includes(url.hostname))
    return null;
  const [owner, name, view, number] = url.pathname.split("/").filter(Boolean);
  if (!owner || !name) return null;
  const chat_id = `${owner}/${name}`.toLowerCase();
  if (!view) return { chat_id };
  if (!["issues", "pull"].includes(view) || !number || !threadNumber.test(number)) return null;
  return { chat_id, thread_id: number };
}

export function githubSearchQuery(repository: string, query: string): string {
  const text = query.replace(/\s+/g, " ").trim();
  const outside = text.replace(/"[^"]*"/g, '""');
  if (outside.replaceAll('""', "").includes('"') || text.includes("\\"))
    throw new ValidationError("Close every quote and leave out backslashes in a GitHub search");
  if (/[()]/.test(outside) || /(^|\s)(AND|OR)(\s|$)/.test(outside))
    throw new ValidationError(
      'GitHub search here does not take AND, OR or parentheses. Put those words in quotes, such as "this or that"',
    );
  const rest = outside.replace(/(^|\s)-?([a-z-]+):/gi, (match, _space, name: string) =>
    qualifiers.has(name.toLowerCase()) ? " " : match,
  );
  if (rest.includes(":"))
    throw new ValidationError(
      `This search covers only ${repository}. Use qualifiers such as is:, state:, author: and label:, and put other text with a colon in quotes`,
    );
  return `repo:${repository} ${text}`;
}

const list = (value: unknown): Entry[] => {
  if (!Array.isArray(value)) throw new ProviderFailure("invalid_response");
  return value.map(record);
};

function position(cursor: string | undefined, pattern: RegExp): number[] | undefined {
  if (!cursor) return undefined;
  const match = cursor.match(pattern);
  if (!match) throw new ValidationError("Use the next_cursor from the previous page");
  return match.slice(1).map(Number);
}

export function githubReading(apiBase?: string): ChannelReading {
  const get = (credentials: Record<string, string>, path: string) =>
    githubRequest(credentials.token, apiBase)("GET", path, undefined, 15_000);
  return {
    chat: {
      label: "Repository",
      placeholder: "owner/repository",
      help: "A GitHub connection reads only its own repository, written as owner/repository. Each issue or pull request is a thread in it.",
      everything:
        "every issue and pull request in this connection's repository, and no other repository",
    },
    normalizeChat(chat, connection) {
      const repository = repositoryOf(connection);
      return repository && chat.trim().toLowerCase() === repository ? repository : null;
    },
    fromLink: githubConversationFromLink,
    read: {
      help: "Pass an issue or pull request link, or the repository as chat_id with its number as thread_id. Order: description, comments, reviews, then inline comments, each oldest first. A link to one comment opens the whole conversation from the start.",
      async run({ connection, credentials }, { thread_id, limit, cursor }) {
        if (!thread_id || !threadNumber.test(thread_id))
          throw new ValidationError(
            "Pass thread_id with an issue or pull request number, or use query to find one",
          );
        const [section = 0, offset = 0] = position(cursor, /^([1-3]):(\d{1,6})$/) ?? [];
        const repository = repositoryOf(connection);
        const root = `/repos/${repository}`;
        const item = record(await get(credentials, `${root}/issues/${thread_id}`));
        if (sourceRepository(item) !== repository) throw new ProviderFailure("conversation_moved");
        const paths = {
          comments: `${root}/issues/${thread_id}/comments`,
          reviews: `${root}/pulls/${thread_id}/reviews`,
          inline: `${root}/pulls/${thread_id}/comments`,
        };
        const messages: Message[] = section === 0 ? [itemMessage(item)] : [];
        const last = item.pull_request ? 3 : 1;
        for (let index = Math.max(section, 1); index <= last; index++) {
          const name = sections[index] as Exclude<(typeof sections)[number], "description">;
          let at = index === section ? offset : 0;
          while (true) {
            const page = Math.floor(at / PAGE_SIZE) + 1;
            const entries = list(
              await get(credentials, `${paths[name]}?per_page=${PAGE_SIZE}&page=${page}`),
            );
            for (const entry of entries.slice(at % PAGE_SIZE)) {
              const next = sectionMessage(name, entry, thread_id);
              if (next && messages.length >= limit)
                return { messages, next_cursor: `${index}:${at}` };
              if (next) messages.push(next);
              at++;
            }
            if (entries.length < PAGE_SIZE) break;
          }
        }
        return { messages, next_cursor: null };
      },
    },
    search: {
      help: "GitHub issue search words and qualifiers such as is:issue, is:pull-request, state:open, author:name and label:bug, most recently updated first. It finds issues and pull requests in this connection's repository; read one by its number for the whole conversation.",
      async run({ connection, credentials }, { query, limit, cursor }) {
        const [page = 1, size = limit] = position(cursor, /^(\d{1,4}):(\d{1,3})$/) ?? [];
        if (page < 1 || size < 1 || size > 100 || page * size > SEARCH_RESULTS + size)
          throw new ValidationError("Use the next_cursor from the previous page");
        const params = new URLSearchParams({
          q: githubSearchQuery(repositoryOf(connection), query),
          sort: "updated",
          order: "desc",
          per_page: String(size),
          page: String(page),
        });
        const result = record(await get(credentials, `/search/issues?${params}`));
        const items = list(result.items);
        const total = Math.min(Number(result.total_count) || 0, SEARCH_RESULTS);
        return {
          messages: items.map((item) => itemMessage(item, EXCERPT_LIMIT)),
          next_cursor: items.length && page * size < total ? `${page + 1}:${size}` : null,
        };
      },
    },
    failureMessage(code) {
      if (code === "http_403_code_0")
        return "GitHub denied the request. Check that the token can read issues and pull requests in this repository.";
      if (code === "http_404_code_0" || code === "http_410_code_0")
        return "GitHub could not find that issue or pull request with this token. Check the number, the repository and the token access.";
      if (code === "http_422_code_0")
        return "GitHub rejected the search. Add is:issue or is:pull-request, and check the other qualifiers.";
      if (code === "conversation_moved" || /^http_30[1278]_code_0$/.test(code))
        return "That conversation or repository has moved, so this connection cannot read it. If the repository was renamed, update it in Settings > Channels.";
      if (/^http_5\d\d_code_0$/.test(code))
        return "GitHub had a problem answering. Try again shortly.";
      return undefined;
    },
  };
}
