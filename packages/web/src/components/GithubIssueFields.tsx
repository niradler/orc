import type { GithubIssueDiscussion, GithubIssueEdit, GithubIssueOptions } from "@orcai/sdk/types";
import { useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type GithubIssueFieldValues = Pick<
  GithubIssueDiscussion["issue"],
  "repo" | "updated_at" | "assignees" | "labels" | "type" | "milestone"
>;
type Issue = GithubIssueFieldValues;

type Field = "assignees" | "labels" | "type" | "milestone";
const fields: { id: Field; label: string; action: string; search: string }[] = [
  { id: "assignees", label: "Assignees", action: "Assign people", search: "Search people" },
  { id: "labels", label: "Labels", action: "Add labels", search: "Search labels" },
  { id: "type", label: "Type", action: "Set type", search: "Search types" },
  { id: "milestone", label: "Milestone", action: "Set milestone", search: "Search milestones" },
];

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

export function GithubIssueFields({
  issue,
  save,
  busy,
  fetchOptions,
  draft = false,
}: {
  issue: Issue;
  save: (
    value: GithubIssueEdit,
    updatedAt: string,
    options: GithubIssueOptions,
  ) => Promise<unknown>;
  busy: boolean;
  fetchOptions: (signal: AbortSignal) => Promise<GithubIssueOptions>;
  draft?: boolean;
}) {
  const [editing, setEditing] = useState<{
    field: Field;
    values: string[];
    updatedAt: string;
  } | null>(null);
  const [filter, setFilter] = useState("");
  const options = useQuery({
    queryKey: ["github-issue-options", issue.repo, draft],
    queryFn: ({ signal }) => fetchOptions(signal),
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
        const picked = draft ? values : (editor?.values ?? []);
        const items = choices(options.data, id);
        for (const value of picked) {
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
        function choose(next: string[]) {
          if (!editor || !options.data || busy) return;
          if (draft) void save(fieldPatch(id, next), editor.updatedAt, options.data);
          else setEditing({ ...editor, values: next });
        }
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
              if (draft || !editor || busy || !options.data) return;
              const input =
                event.currentTarget.querySelector<HTMLInputElement>("input[type=search]");
              try {
                await save(fieldPatch(id, editor.values), editor.updatedAt, options.data);
                setEditing(null);
                input?.focus();
              } catch {
                // Keep the field selections for recovery.
              }
            }}
          >
            <div
              className={
                draft ? "flex min-w-0 flex-col gap-1.5" : "flex min-w-0 items-center gap-3"
              }
            >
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
                  (current || !draft) && (
                    <p className="wrap-anywhere text-sm text-outline">{current || "None"}</p>
                  )
                )}
              </div>
              <div
                className={draft ? "relative w-full" : "relative w-44 max-w-[55%] shrink-0 md:w-52"}
              >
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
              <div
                className={
                  draft
                    ? "mt-1 space-y-2 pb-2"
                    : "mt-1 ml-auto w-44 max-w-[55%] space-y-2 pb-2 md:w-52"
                }
              >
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
                    {!multi && !query && (items.length > 0 || picked.length > 0) && (
                      <label className="flex min-h-8 items-center gap-2 px-2.5 text-sm max-md:min-h-11">
                        <input
                          type="radio"
                          name={id}
                          checked={!picked.length}
                          onChange={() => choose([])}
                        />
                        None
                      </label>
                    )}
                    {matches.map(({ id: optionId, name, color }) => {
                      const checked = picked.includes(optionId);
                      return (
                        <label
                          key={optionId}
                          className="flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2.5 text-sm hover:bg-surface-high max-md:min-h-11"
                        >
                          <input
                            type={multi ? "checkbox" : "radio"}
                            name={id}
                            checked={checked}
                            disabled={id === "assignees" && picked.length >= 10 && !checked}
                            onChange={() =>
                              choose(
                                !multi
                                  ? [optionId]
                                  : checked
                                    ? picked.filter((value) => value !== optionId)
                                    : [...picked, optionId],
                              )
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
                  {!draft && (
                    <Button
                      type="submit"
                      size="sm"
                      data-testid="github-field-save"
                      disabled={!options.data || busy}
                      className="max-md:min-h-11"
                    >
                      Save {label.toLowerCase()}
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="max-md:min-h-11"
                    data-testid="github-field-dismiss"
                    onClick={(event) => {
                      setEditing(null);
                      event.currentTarget.form
                        ?.querySelector<HTMLInputElement>("input[type=search]")
                        ?.focus();
                    }}
                  >
                    {draft ? "Done" : "Cancel"}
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
