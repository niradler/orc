import type {
  GithubIssueDiscussion,
  GithubIssueEdit,
  GithubIssueOptions,
  GithubIssueRelated,
} from "@orc/sdk/types";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, RefreshCw, Search } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { api } from "@/api/client";
import { GithubIssueSessions } from "@/components/GithubIssueSessions";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";

type Issue = GithubIssueDiscussion["issue"];
type Field = "assignees" | "labels" | "type" | "milestone";
const fields: { id: Field; label: string; action: string; search: string }[] = [
  { id: "assignees", label: "Assignees", action: "Assign people", search: "Search people" },
  { id: "labels", label: "Labels", action: "Add labels", search: "Search labels" },
  { id: "type", label: "Type", action: "Set type", search: "Search types" },
  { id: "milestone", label: "Milestone", action: "Set milestone", search: "Search milestones" },
];

export function GithubIssueDetail({
  url,
  projectId,
  active,
  onClose,
  returnFocus,
}: {
  url: string;
  projectId?: string | undefined;
  active: boolean;
  onClose: () => void;
  returnFocus: () => void;
}) {
  const [page, setPage] = useState(1);
  const heading = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const key = ["github-issue-detail", url];
  const detail = useQuery({
    queryKey: [...key, page],
    queryFn: ({ signal }) => api.git.issueDiscussion(url, page, signal),
    enabled: active,
    placeholderData: keepPreviousData,
    staleTime: 0,
    retry: false,
  });
  const current = detail.data?.issue;
  const edit = useMutation({
    mutationFn: ({ value, updatedAt }: { value: GithubIssueEdit; updatedAt: string }) =>
      api.git.editIssue(url, value, updatedAt),
    onSuccess: (issue) => {
      client.setQueriesData<GithubIssueDiscussion>({ queryKey: key }, (snapshot) =>
        snapshot ? { ...snapshot, issue } : snapshot,
      );
      void client.invalidateQueries({ queryKey: ["github"] });
    },
  });
  const comment = useMutation({
    mutationFn: (text: string) => api.git.postIssueComment(url, text),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: key });
    },
  });

  return (
    <Sheet
      open={active}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        data-testid="github-issue-detail"
        defaultWidth={680}
        resizeKey="github-issue-detail"
        aria-describedby={undefined}
        onEscapeKeyDown={(event) => {
          if (
            event.target instanceof HTMLElement &&
            event.target.closest("[data-issue-field-editor]")
          )
            event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus();
        }}
      >
        <SheetHeader>
          <div ref={heading} tabIndex={-1} className="outline-none">
            <p className="mb-1 text-xs text-outline">
              {current ? `${current.repo} #${current.number}` : "GitHub issue"}
            </p>
            <SheetTitle className="wrap-anywhere" data-testid="github-detail-title">
              {current?.title ?? "GitHub issue"}
            </SheetTitle>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
            {current && (
              <span className={current.state === "open" ? "text-secondary" : "text-outline"}>
                {current.state === "open" ? "Open" : "Closed"}
              </span>
            )}
            <Button variant="ghost" size="sm" className="max-md:min-h-11" asChild>
              <a href={url} target="_blank" rel="noreferrer">
                <ExternalLink size={14} aria-hidden /> GitHub
              </a>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="max-md:size-11"
              aria-label="Refresh issue"
              data-testid="github-detail-refresh"
              disabled={detail.isFetching}
              onClick={() => void detail.refetch()}
            >
              <RefreshCw size={15} aria-hidden />
            </Button>
          </div>
        </SheetHeader>
        <SheetBody className="space-y-4">
          {detail.isPending && (
            <p role="status" className="text-sm text-outline">
              Loading issue…
            </p>
          )}
          {detail.error && (
            <p role="alert" className="text-sm text-error">
              {detail.error.message}
            </p>
          )}
          {detail.data && current && (
            <>
              <IssueDescription
                issue={current}
                busy={edit.isPending}
                save={(value, updatedAt) => edit.mutateAsync({ value, updatedAt })}
              />
              <IssueFields
                issue={current}
                busy={edit.isPending}
                save={(value, updatedAt) => edit.mutateAsync({ value, updatedAt })}
              />
              <IssueRelated url={url} />
              <GithubIssueSessions url={url} title={current.title} projectId={projectId} />
              <IssueState
                issue={current}
                busy={edit.isPending}
                save={(value, updatedAt) => edit.mutateAsync({ value, updatedAt })}
              />
              {edit.error && (
                <p
                  role="alert"
                  data-testid="github-issue-edit-error"
                  className="text-sm text-error"
                >
                  {edit.error.message}
                </p>
              )}
              <section
                aria-label="GitHub issue discussion"
                className="space-y-3 border-t border-border pt-4"
              >
                <h3 className="text-sm font-medium">
                  Discussion <span className="text-outline">{current.comments}</span>
                </h3>
                {detail.data.comments.length === 0 && (
                  <p className="text-xs text-outline">No comments yet.</p>
                )}
                {detail.data.comments.map((entry) => (
                  <article key={entry.id} className="min-w-0 border-b border-border pb-3">
                    <div className="mb-1 flex items-center gap-2 text-xs">
                      <span className="font-medium">{entry.user?.login ?? "GitHub user"}</span>
                      <time dateTime={entry.created_at} className="text-outline">
                        {new Date(entry.created_at).toLocaleDateString()}
                      </time>
                    </div>
                    {entry.body && <Markdown readable>{entry.body}</Markdown>}
                  </article>
                ))}
                {page > 1 || detail.data.truncated ? (
                  <div className="flex items-center gap-2 text-xs">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={page === 1}
                      className="max-md:min-h-11"
                      onClick={() => setPage(page - 1)}
                    >
                      Previous
                    </Button>
                    <span className="text-outline">Page {page}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!detail.data.truncated || page === 100}
                      className="max-md:min-h-11"
                      onClick={() => setPage(page + 1)}
                    >
                      Next
                    </Button>
                  </div>
                ) : null}
                {!current.locked && (
                  <IssueComment
                    busy={comment.isPending}
                    post={async (text) => {
                      await comment.mutateAsync(text);
                    }}
                  />
                )}
                {current.locked && (
                  <p className="text-xs text-outline">Conversation locked on GitHub.</p>
                )}
                {comment.error && (
                  <p role="alert" className="text-sm text-error">
                    {comment.error.message}
                  </p>
                )}
              </section>
            </>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const relatedGroups: { key: Exclude<keyof GithubIssueRelated, "truncated">; label: string }[] = [
  { key: "pullRequests", label: "Pull requests" },
  { key: "subIssues", label: "Sub-issues" },
  { key: "blockedBy", label: "Blocked by" },
  { key: "blocking", label: "Blocking" },
  { key: "projects", label: "Projects" },
];

function IssueRelated({ url }: { url: string }) {
  const [open, setOpen] = useState(false);
  const related = useQuery({
    queryKey: ["github-issue-related", url],
    queryFn: ({ signal }) => api.git.issueRelated(url, signal),
    enabled: open,
    staleTime: 0,
    retry: false,
  });
  return (
    <details
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="border-b border-border"
    >
      <summary
        data-testid="github-issue-related"
        className="min-h-8 cursor-pointer py-1 text-sm font-medium max-md:min-h-11"
      >
        Related work
      </summary>
      {open && (
        <div className="space-y-2 px-2 py-2 text-sm">
          {related.isPending && (
            <p role="status" className="text-outline">
              Loading related work…
            </p>
          )}
          {related.error && (
            <p role="alert" className="text-error">
              {related.error.message}
            </p>
          )}
          {related.data &&
            relatedGroups.map(({ key, label }) => {
              const group = related.data[key];
              return (
                <div key={key}>
                  <p className="text-xs font-medium">{label}</p>
                  {group?.length ? (
                    <ul>
                      {group.map(({ title, url }) => (
                        <li key={url}>
                          <a
                            href={url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex max-w-full items-center wrap-anywhere hover:underline max-md:min-h-11"
                          >
                            {title}
                          </a>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-outline">
                      {group === null ? "Unavailable" : "None"}
                    </p>
                  )}
                </div>
              );
            })}
          {related.data?.truncated && (
            <p className="text-xs text-outline">Open on GitHub to see the remaining links.</p>
          )}
        </div>
      )}
    </details>
  );
}

type Save = (value: GithubIssueEdit, updatedAt: string) => Promise<Issue>;

function IssueDescription({ issue, save, busy }: { issue: Issue; save: Save; busy: boolean }) {
  const [draft, setDraft] = useState<{ title: string; body: string; updatedAt: string } | null>(
    null,
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy) return;
    try {
      const { updatedAt, ...content } = draft;
      await save(content, updatedAt);
      setDraft(null);
    } catch {
      // Keep the edit visible for recovery.
    }
  }
  return (
    <section aria-label="Issue description" className="space-y-2">
      {!draft ? (
        <>
          {issue.body ? (
            <Markdown readable>{issue.body}</Markdown>
          ) : (
            <p className="text-sm text-outline">No description.</p>
          )}
          <Button
            variant="ghost"
            size="sm"
            data-testid="github-edit-description"
            className="max-md:min-h-11"
            onClick={() =>
              setDraft({ title: issue.title, body: issue.body ?? "", updatedAt: issue.updated_at })
            }
          >
            Edit description
          </Button>
        </>
      ) : (
        <form onSubmit={submit} className="space-y-2">
          <label htmlFor="github-issue-title-input" className="block text-xs">
            Title
            <Input
              id="github-issue-title-input"
              required
              value={draft.title}
              maxLength={256}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
              className="mt-1 max-md:min-h-11 max-md:text-base"
            />
          </label>
          <label className="block text-xs">
            Description
            <textarea
              data-testid="github-edit-body"
              value={draft.body}
              onChange={(event) => setDraft({ ...draft, body: event.target.value })}
              maxLength={65_536}
              className="form-control mt-1 min-h-32 w-full p-2 max-md:text-base"
            />
          </label>
          <div className="flex gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={busy || !draft.title.trim()}
              className="max-md:min-h-11"
            >
              Save description
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              onClick={() => setDraft(null)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}

function selected(issue: Issue, field: Field): string[] {
  switch (field) {
    case "assignees":
      return issue.assignees.map(({ login }) => login);
    case "labels":
      return issue.labels.map(({ name }) => name);
    case "type":
      return issue.type ? [issue.type.name] : [];
    case "milestone":
      return issue.milestone ? [String(issue.milestone.number)] : [];
  }
}

function fieldPatch(field: Field, values: string[]): GithubIssueEdit {
  switch (field) {
    case "assignees":
      return { assignees: values };
    case "labels":
      return { labels: values };
    case "type":
      return { type: values[0] ?? null };
    case "milestone":
      return { milestone: values.length ? Number(values[0]) : null };
  }
}

function choices(
  options: GithubIssueOptions | undefined,
  field: Field,
): { id: string; name: string; color?: string }[] {
  if (!options) return [];
  switch (field) {
    case "assignees":
      return options.assignees.map(({ login }) => ({ id: login, name: login }));
    case "labels":
      return options.labels.map(({ name, color }) => ({ id: name, name, color }));
    case "type":
      return options.types.map(({ name }) => ({ id: name, name }));
    case "milestone":
      return options.milestones.map(({ number, title }) => ({ id: String(number), name: title }));
  }
}

function LabelDot({ color }: { color: string }) {
  return (
    <span
      aria-hidden
      className="size-2 shrink-0 rounded-full"
      style={{ backgroundColor: `#${color}` }}
    />
  );
}

function IssueFields({ issue, save, busy }: { issue: Issue; save: Save; busy: boolean }) {
  const [editing, setEditing] = useState<{
    field: Field;
    values: string[];
    updatedAt: string;
  } | null>(null);
  const [filter, setFilter] = useState("");
  const options = useQuery({
    queryKey: ["github-issue-options", issue.repo],
    queryFn: ({ signal }) => api.git.issueOptions(issue.url, signal),
    enabled: !!editing,
    staleTime: 60_000,
    retry: false,
  });
  return (
    <section
      aria-label="GitHub issue fields"
      className="divide-y divide-border border-y border-border"
    >
      {fields.map(({ id, label, action, search }) => {
        const values = selected(issue, id);
        const current = id === "milestone" ? issue.milestone?.title : values.join(", ");
        const editor = editing?.field === id ? editing : null;
        const items = choices(options.data, id);
        for (const value of editor?.values ?? []) {
          if (!items.some(({ id }) => id === value))
            items.push({
              id: value,
              name: id === "milestone" ? (issue.milestone?.title ?? value) : value,
            });
        }
        const multi = id === "assignees" || id === "labels";
        const query = editor ? filter.trim().toLowerCase() : "";
        const matches = editor
          ? items.filter(({ name }) => name.toLowerCase().includes(query))
          : [];
        const actionLabel =
          values.length && (id === "assignees" || id === "labels")
            ? `Manage ${label.toLowerCase()}`
            : action;
        return (
          <form
            key={id}
            aria-label={label}
            className="py-1.5"
            data-issue-field-editor={editor ? "" : undefined}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !editor) return;
              event.preventDefault();
              setEditing(null);
              event.currentTarget.querySelector<HTMLInputElement>("input[type=search]")?.focus();
            }}
            onSubmit={async (event) => {
              event.preventDefault();
              if (!editor || busy || !options.data) return;
              const input =
                event.currentTarget.querySelector<HTMLInputElement>("input[type=search]");
              try {
                await save(fieldPatch(id, editor.values), editor.updatedAt);
                setEditing(null);
                input?.focus();
              } catch {
                // Keep the field selections for recovery.
              }
            }}
          >
            <div className="flex min-w-0 items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium">{label}</p>
                {id === "labels" && issue.labels.length ? (
                  <ul className="mt-0.5 flex flex-wrap gap-x-3 gap-y-1 text-sm">
                    {issue.labels.map(({ name, color }) => (
                      <li key={name} className="flex min-w-0 items-center gap-1.5 wrap-anywhere">
                        <LabelDot color={color} />
                        <span className="min-w-0">{name}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="wrap-anywhere text-sm text-outline">{current || "None"}</p>
                )}
              </div>
              <div className="relative w-44 max-w-[55%] shrink-0 md:w-52">
                <Search
                  size={14}
                  aria-hidden
                  className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-outline"
                />
                <Input
                  type="search"
                  aria-label={editor ? search : actionLabel}
                  data-testid={`github-edit-${id}`}
                  placeholder={editor ? search : actionLabel}
                  value={editor ? filter : ""}
                  disabled={busy}
                  onClick={() => {
                    if (editor) return;
                    setFilter("");
                    setEditing({ field: id, values, updatedAt: issue.updated_at });
                  }}
                  onChange={(event) => {
                    if (!editor) setEditing({ field: id, values, updatedAt: issue.updated_at });
                    setFilter(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || (event.key === "ArrowDown" && !editor)) {
                      event.preventDefault();
                      if (!editor) {
                        setFilter("");
                        setEditing({ field: id, values, updatedAt: issue.updated_at });
                      }
                    }
                  }}
                  className={`w-full pl-8 max-md:min-h-11 max-md:text-base ${editor ? "" : "border-transparent bg-transparent hover:border-control-border"}`}
                />
              </div>
            </div>
            {editor && (
              <div className="mt-1 ml-auto w-44 max-w-[55%] space-y-2 pb-2 md:w-52">
                {options.isPending && (
                  <p role="status" className="text-xs text-outline">
                    Loading choices…
                  </p>
                )}
                {options.error && (
                  <p role="alert" className="text-sm text-error">
                    {options.error.message}
                  </p>
                )}
                {options.data && (
                  <fieldset disabled={busy} className="max-h-48 min-w-0 overflow-y-auto">
                    <legend className="sr-only">{label}</legend>
                    {!matches.length && (
                      <p role="status" className="py-1.5 text-sm text-outline">
                        {query ? "No matches" : "No choices available for this repository"}
                      </p>
                    )}
                    {!multi && !query && (items.length > 0 || editor.values.length > 0) && (
                      <label className="flex min-h-8 items-center gap-2 px-2.5 text-sm max-md:min-h-11">
                        <input
                          type="radio"
                          name={id}
                          checked={!editor.values.length}
                          onChange={() => setEditing({ ...editor, values: [] })}
                        />
                        None
                      </label>
                    )}
                    {matches.map(({ id: optionId, name, color }) => {
                      const checked = editor.values.includes(optionId);
                      return (
                        <label
                          key={optionId}
                          className="flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm hover:bg-surface-high max-md:min-h-11"
                        >
                          <input
                            type={multi ? "checkbox" : "radio"}
                            name={id}
                            checked={checked}
                            disabled={id === "assignees" && editor.values.length >= 10 && !checked}
                            onChange={() =>
                              setEditing({
                                ...editor,
                                values: !multi
                                  ? [optionId]
                                  : checked
                                    ? editor.values.filter((value) => value !== optionId)
                                    : [...editor.values, optionId],
                              })
                            }
                          />
                          {color && <LabelDot color={color} />}
                          <span className="wrap-anywhere">{name}</span>
                        </label>
                      );
                    })}
                  </fieldset>
                )}
                <div className="flex flex-wrap gap-1">
                  <Button
                    type="submit"
                    size="sm"
                    data-testid="github-field-save"
                    disabled={!options.data || busy}
                    className="max-md:min-h-11"
                  >
                    Save {label.toLowerCase()}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="max-md:min-h-11"
                    onClick={(event) => {
                      setEditing(null);
                      event.currentTarget.form
                        ?.querySelector<HTMLInputElement>("input[type=search]")
                        ?.focus();
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </form>
        );
      })}
    </section>
  );
}

function IssueState({ issue, save, busy }: { issue: Issue; save: Save; busy: boolean }) {
  const [closing, setClosing] = useState(false);
  async function change(value: GithubIssueEdit) {
    try {
      await save(value, issue.updated_at);
      setClosing(false);
    } catch {
      // The HTTP error is shown by the detail view.
    }
  }
  return issue.state === "closed" ? (
    <Button
      variant="outline"
      size="sm"
      disabled={busy}
      className="max-md:min-h-11"
      onClick={() => void change({ state: "open" })}
    >
      Reopen issue
    </Button>
  ) : (
    <div className="flex flex-wrap gap-2">
      {closing ? (
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            className="max-md:min-h-11"
            onClick={() => void change({ state: "closed", state_reason: "completed" })}
          >
            Close as completed
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            className="max-md:min-h-11"
            onClick={() => void change({ state: "closed", state_reason: "not_planned" })}
          >
            Close as not planned
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            onClick={() => setClosing(false)}
          >
            Cancel
          </Button>
        </>
      ) : (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          className="max-md:min-h-11"
          onClick={() => setClosing(true)}
        >
          Close issue
        </Button>
      )}
    </div>
  );
}

function IssueComment({ busy, post }: { busy: boolean; post: (text: string) => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  if (!open)
    return (
      <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={() => setOpen(true)}>
        Add comment
      </Button>
    );
  return (
    <form
      className="space-y-2"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!text.trim() || busy) return;
        try {
          await post(text);
          setText("");
          setOpen(false);
        } catch {
          // The draft stays in the composer if GitHub does not confirm the comment.
        }
      }}
    >
      <textarea
        aria-label="GitHub comment"
        data-testid="github-issue-comment"
        value={text}
        onChange={(event) => setText(event.target.value)}
        maxLength={65_536}
        className="form-control min-h-24 w-full p-2 max-md:text-base"
      />
      <div className="flex gap-2">
        <Button
          type="submit"
          size="sm"
          data-testid="github-issue-post"
          disabled={!text.trim() || busy}
          className="max-md:min-h-11"
        >
          Post comment
        </Button>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          className="max-md:min-h-11"
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
