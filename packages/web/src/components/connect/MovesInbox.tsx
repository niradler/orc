import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, getApiUrl } from "@/api/client";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useKnowledgeBases } from "@/hooks/useKnowledge";
import { errorText, isWaiting, useMoves, usePeers } from "@/hooks/usePeers";
import { useProjects } from "@/hooks/useProjects";
import { formatRelative } from "@/lib/relative-time";

type Move = Awaited<ReturnType<typeof api.peers.moves>>["items"][number];

const KIND: Record<Move["kind"], string> = {
  task: "Task",
  project: "Project",
  skill: "Skill",
  rule: "Rule",
  memory: "Memory",
  memories: "Memories",
  document: "Document",
};
const ON_ARRIVAL: Partial<Record<Move["kind"], string>> = {
  skill: "Arrives switched off.",
  rule: "Arrives switched off.",
  project: "Its scheduled jobs arrive switched off.",
};
const SENT: Record<Move["state"], string> = {
  queued: "Trying to deliver",
  waiting: "Waiting for their answer",
  saved: "Accepted, finishing",
  done: "Done",
  kept: "Accepted; your copy changed meanwhile, so it stays here",
  declined: "Declined. Nothing changed",
  failed: "Not sent. Nothing changed",
};

function Review({ move, onClose }: { move: Move; onClose: () => void }) {
  const client = useQueryClient();
  const preview = useQuery({
    queryKey: ["peer-moves", getApiUrl(), move.id],
    queryFn: () => api.peers.move(move.id),
  });
  const needsKb = move.kind === "document";
  const needsProject = ["task", "memory", "memories", "rule"].includes(move.kind);
  const projectList = useProjects().data;
  const knowledgeBases = useKnowledgeBases(undefined).data;
  const shareable = usePeers().data?.projects;
  const allowed = shareable && new Set(shareable.map((project) => project.id));
  const projects =
    allowed &&
    projectList?.filter(
      (project) =>
        allowed.has(project.id) &&
        project.status === "active" &&
        (move.kind !== "rule" || project.scope),
    );
  const bases =
    allowed && knowledgeBases?.filter((base) => !base.project_id || allowed.has(base.project_id));
  const choices = needsKb ? bases : projects;
  const suggested = choices?.find((item) => item.name === preview.data?.project)?.id;
  const [picked, setPicked] = useState<string>();
  const target = picked ?? suggested ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function answer(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await action();
      onClose();
      await client.invalidateQueries();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-w-2xl" data-testid="move-review">
        <DialogHeader>
          <DialogTitle>
            {KIND[move.kind]}: {move.title}
          </DialogTitle>
          <DialogDescription>
            From {move.peer.name}. {ON_ARRIVAL[move.kind]}
          </DialogDescription>
        </DialogHeader>
        {preview.error && (
          <p role="alert" className="text-sm text-error">
            {preview.error.message}
          </p>
        )}
        {preview.data && (
          <div className="min-w-0 space-y-3">
            {preview.data.facts.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-sm" data-testid="move-facts">
                {preview.data.facts.map((fact) => (
                  <li key={fact} className="wrap-anywhere">
                    {fact}
                  </li>
                ))}
              </ul>
            )}
            <pre
              data-testid="move-text"
              className="max-h-[40vh] overflow-auto rounded-md border border-border bg-surface p-3 text-xs whitespace-pre-wrap wrap-anywhere"
            >
              {preview.data.text}
            </pre>
            {preview.data.truncated && (
              <p role="alert" className="text-sm text-tertiary">
                This is too long to show whole. Accept it only if you trust {move.peer.name}.
              </p>
            )}
          </div>
        )}
        {(needsKb || needsProject) && (
          <div className="space-y-2">
            <label htmlFor="move-target" className="text-sm">
              {needsKb ? "Put it in knowledge base" : "Put it in project"}
            </label>
            <select
              id="move-target"
              data-testid="move-target"
              className="form-control form-control-single"
              value={target}
              disabled={busy}
              onChange={(event) => setPicked(event.target.value)}
            >
              <option value="">Choose…</option>
              {choices?.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            {choices?.length === 0 && (
              <p data-testid="move-target-empty" className="text-sm text-muted-foreground">
                {needsKb
                  ? "Create a knowledge base first."
                  : move.kind === "rule"
                    ? "A rule needs a project with a folder. Set a folder on a project first."
                    : "Create a project first."}
              </p>
            )}
          </div>
        )}
        {error && (
          <p role="alert" data-testid="move-error" className="text-sm text-error">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button
            variant="outline"
            data-testid="move-decline"
            disabled={busy}
            onClick={() => void answer(() => api.peers.decline(move.id))}
          >
            Decline
          </Button>
          <Button
            data-testid="move-accept"
            disabled={busy || !preview.data || ((needsKb || needsProject) && !target)}
            onClick={() =>
              void answer(() =>
                api.peers.accept(
                  move.id,
                  needsKb ? { kb_id: target } : needsProject ? { project_id: target } : {},
                ),
              )
            }
          >
            Accept
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Row({ move, children }: { move: Move; children?: React.ReactNode }) {
  return (
    <li
      className="flex min-h-12 flex-wrap items-center gap-2 py-3"
      data-testid={`move-${move.id}`}
      data-state={move.state}
    >
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">
          {KIND[move.kind]}: {move.title}
        </div>
        <div className="text-xs text-muted-foreground wrap-anywhere">
          {move.direction === "in"
            ? `From ${move.peer.name}. ${ON_ARRIVAL[move.kind] ?? ""}`
            : `${move.mode === "move" ? "Move" : "Copy"} to ${move.peer.name}. ${SENT[move.state]}${
                move.note ? `: ${move.note}` : "."
              }`}
        </div>
      </div>
      <time
        className="text-xs text-muted-foreground"
        title={new Date(move.updated_at * 1000).toLocaleString()}
      >
        {formatRelative(move.updated_at * 1000)}
      </time>
      {children}
    </li>
  );
}

/** What other ORCs sent here and is waiting, then what this ORC sent out. */
export function MovesInbox() {
  const { data } = useMoves();
  const [review, setReview] = useState<Move | null>(null);
  const waiting = data?.filter(isWaiting) ?? [];
  const sent = data?.filter((move) => move.direction === "out").slice(0, 20) ?? [];
  const open = sent.filter((move) => ["queued", "waiting", "saved"].includes(move.state)).length;
  if (!waiting.length && !sent.length) return null;
  return (
    <section aria-label="Sent between ORCs" data-testid="moves" className="space-y-4">
      {waiting.length > 0 && (
        <div>
          <h2 className="text-base font-medium" data-testid="moves-waiting">
            Waiting for you · {waiting.length}
          </h2>
          <ul className="mt-2 divide-y divide-border border-y border-border">
            {waiting.map((move) => (
              <Row key={move.id} move={move}>
                <Button
                  size="sm"
                  className="min-h-11 md:min-h-8"
                  data-testid={`move-review-${move.id}`}
                  onClick={() => setReview(move)}
                >
                  Review
                </Button>
              </Row>
            ))}
          </ul>
        </div>
      )}
      {sent.length > 0 && (
        <details open={open > 0} data-testid="moves-sent">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm">
            Sent by you · {sent.length}
          </summary>
          <ul className="divide-y divide-border border-y border-border">
            {sent.map((move) => (
              <Row key={move.id} move={move} />
            ))}
          </ul>
        </details>
      )}
      {review && <Review key={review.id} move={review} onClose={() => setReview(null)} />}
    </section>
  );
}
