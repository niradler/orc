import type { AttachmentLink } from "@orcai/core/session-messages";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Plus } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { ResourceLink } from "@/components/ResourceLink";
import { TaskPicker } from "@/components/TaskPicker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useScratchpads } from "@/hooks/useScratchpads";

type Props = { id: string; projectId: string };
export function PadTasks({ id, projectId }: Props) {
  const query = useQuery({
    queryKey: ["pad-links", id],
    queryFn: () => api.scratchpads.listLinks(id),
  });
  if (query.error) return <p role="alert">Could not load attached tasks.</p>;
  return query.data ? (
    <TaskAttachments id={id} projectId={projectId} kind="pad" links={query.data.attachments} />
  ) : null;
}

export function TaskAttachments({
  id,
  projectId,
  kind,
  links,
}: { kind: "task" | "pad"; links: AttachmentLink[] } & Props) {
  const [expanded, setExpanded] = useState(false);
  const [picking, setPicking] = useState(false);
  const client = useQueryClient();
  const fromTask = kind === "task";
  const name = fromTask ? "pad" : "task";
  const change = useMutation({
    mutationFn: ({ other, attach }: { other: string; attach: boolean }) =>
      api.tasks.setAttachment(
        fromTask ? id : other,
        { kind: "pad", id: fromTask ? other : id },
        attach,
      ),
    onSuccess: async () => {
      await Promise.all(
        ["task-links", "pad-links"].map((key) => client.invalidateQueries({ queryKey: [key] })),
      );
      setPicking(false);
      setExpanded(true);
    },
  });
  const ids = links.map((link) => link.id);
  const attach = async (other: string) => {
    await change.mutateAsync({ other, attach: true });
  };
  return (
    <div data-testid="task-attachments" className="min-w-0 text-sm">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="attachment-toggle"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded(!expanded);
            setPicking(false);
          }}
          className="inline-flex items-center gap-1 min-h-8 max-md:min-h-11 text-on-surface-variant hover:text-on-surface"
        >
          <ChevronRight size={14} aria-hidden className={expanded ? "rotate-90" : ""} />
          {fromTask ? "Pads" : "Tasks"} · {links.length}
        </button>
        <Button
          size="sm"
          variant="ghost"
          data-testid="attachment-add"
          className="max-md:min-h-11"
          aria-expanded={picking}
          onClick={() => {
            change.reset();
            setExpanded(true);
            setPicking(!picking);
          }}
        >
          {!picking && <Plus size={14} aria-hidden />}
          {picking ? "Cancel" : `Attach ${name}`}
        </Button>
      </div>
      {expanded &&
        links.map((link) => (
          <div key={link.id} className="flex min-w-0 items-center justify-between gap-2 pl-4">
            <ResourceLink plain testId="attachment-link" link={link} />
            <Button
              size="sm"
              variant="ghost"
              className="shrink-0 max-md:min-h-11 text-muted-foreground"
              aria-label={`Detach ${link.label}`}
              data-testid="attachment-detach"
              disabled={change.isPending}
              onClick={() => change.mutate({ other: link.id, attach: false })}
            >
              Detach
            </Button>
          </div>
        ))}
      {change.error && (!picking || fromTask) && (
        <p role="alert" className="text-error">
          {change.error.message}
        </p>
      )}
      {picking &&
        (fromTask ? (
          <PadPicker
            projectId={projectId}
            attachedIds={ids}
            pending={change.isPending}
            select={(other) => change.mutate({ other, attach: true })}
          />
        ) : (
          <TaskPicker
            sameProjectOnly
            projectId={projectId}
            pending={change.isPending}
            attachedIds={ids}
            onSelect={attach}
          />
        ))}
    </div>
  );
}

function PadPicker({
  projectId,
  attachedIds,
  pending,
  select,
}: {
  projectId: string;
  attachedIds: string[];
  pending: boolean;
  select: (id: string) => void;
}) {
  const [q, setQuery] = useState("");
  const pads = useScratchpads({ project_id: projectId, q, limit: 100 });
  const choices = pads.data?.scratchpads.filter(
    (p) =>
      !attachedIds.includes(p.id) &&
      !p.archived_at &&
      (!p.expires_at || p.expires_at > Date.now() / 1000 || p.pinned),
  );
  return (
    <div className="space-y-2">
      <Input
        data-testid="pad-search"
        aria-label="Search pads"
        placeholder="Search pads"
        value={q}
        onChange={(e) => setQuery(e.target.value)}
      />
      {pads.error ? (
        <p role="alert">{pads.error.message}</p>
      ) : pads.isLoading ? (
        <p role="status">Loading pads…</p>
      ) : !choices?.length ? (
        <p>No available pads</p>
      ) : (
        <div className="max-h-60 overflow-y-auto divide-y divide-border">
          {choices.map((p) => (
            <button
              key={p.id}
              type="button"
              data-testid="pad-option"
              disabled={pending}
              onClick={() => select(p.id)}
              className="block w-full min-h-11 text-left hover:bg-surface-highest"
            >
              <span className="block truncate">{p.title}</span>
              <span className="text-xs text-muted-foreground">
                {p.kind} · {p.id}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
