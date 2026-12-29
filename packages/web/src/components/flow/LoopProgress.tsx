import { type LoopPosition, managesItems } from "@orcai/core/flow";
import { Button } from "@/components/ui/button";
import type { FlowGraphDefinition } from "@/lib/flow-graph";
import { cn } from "@/lib/utils";

type Row = {
  id: string;
  node_id: string;
  attempt: number;
  status: string;
  outcome: string | null;
  loop?: LoopPosition;
  retry?: number;
};
type Visit = Row & { loop: LoopPosition };
type Group = { check: Visit; workers: Visit[] };

function visitStatus(visit: Visit, rejections: Set<string> | undefined) {
  if (
    rejections &&
    visit.status === "succeeded" &&
    (!visit.outcome || rejections.has(visit.outcome))
  )
    return "failed";
  if (visit.status === "awaiting_human") return "waiting";
  if (visit.status === "pending") return "queued";
  return visit.status;
}

function groupVisits(steps: Row[]) {
  const groups = new Map<string, Group>();
  for (const step of steps) {
    if (!step.loop) continue;
    const visit = { ...step, loop: step.loop };
    const key = JSON.stringify([step.loop.gate, step.loop.first_visit]);
    const group = groups.get(key);
    if (step.node_id === step.loop.gate) {
      groups.set(key, { check: visit, workers: group?.workers ?? [] });
    } else group?.workers.push(visit);
  }
  return groups;
}

export function LoopProgress({
  steps,
  graph,
  running,
  select,
  selected,
}: {
  steps: Row[];
  graph: FlowGraphDefinition;
  running: boolean;
  select: (id: string, nodeId: string) => void;
  selected?: string | undefined;
}) {
  const groups = groupVisits(steps);
  if (!groups.size) return null;
  return (
    <div
      data-testid="loop-progress"
      className="divide-y divide-border border-t border-border px-3 max-h-[32dvh] shrink-0 overflow-y-auto"
    >
      {[...groups].reverse().map(([key, { check, workers }]) => {
        const { gate, total, index } = check.loop;
        const loop = graph.nodeById[gate]?.loop;
        if (!loop) return null;
        const managed = managesItems(loop);
        const rejections = managed
          ? new Set(["failed", "timeout", ...(loop.retry_on ?? [])])
          : undefined;
        const items = new Map<number, Visit>();
        for (const visit of workers) items.set(visit.loop.index, visit);
        const counts = new Map<string, number>();
        const complete = check.outcome === "done";
        for (const item of items.values()) {
          if (!managed && (complete || item.loop.index !== index)) continue;
          const status = visitStatus(item, rejections);
          const label =
            item.loop.retry > 0 && ["running", "queued", "waiting"].includes(status)
              ? "retrying"
              : status;
          counts.set(label, (counts.get(label) ?? 0) + 1);
        }
        const completed = complete ? index : managed ? (counts.get("succeeded") ?? 0) : index;
        // Outer passes can contain only nested gates, without direct worker rows.
        const issued = index + (check.outcome === "body" ? 1 : 0);
        const remaining = total === null ? 0 : Math.max(0, total - issued);
        if (running && !managed && !complete && !items.has(index)) counts.set("in progress", 1);
        const parts = Array.from(counts, ([status, count]) =>
          status === "succeeded" ? "" : `${count} ${status}`,
        ).filter(Boolean);
        if (remaining > 0 && !complete)
          parts.push(`${remaining} ${running ? "pending" : "not started"}`);
        return (
          <details key={key} className="py-1 text-sm" data-testid="loop-group">
            <summary className="cursor-pointer py-2 max-md:min-h-11" data-testid="loop-toggle">
              <span className="font-medium">{gate}</span>
              {" · "}
              <span className="tabular-nums">
                {check.outcome === "invalid"
                  ? "Invalid input"
                  : total === 0
                    ? "Empty loop"
                    : `${completed}${total === null ? "" : `/${total}`} completed`}
              </span>
              {parts.length > 0 && (
                <span className="text-xs text-muted-foreground"> · {parts.join(" · ")}</span>
              )}
              {total !== null && total > 0 && (
                <span
                  role="progressbar"
                  className="mt-1.5 block w-full h-1 bg-muted rounded-sm overflow-hidden"
                  aria-label={`${gate} progress`}
                  aria-valuemin={0}
                  aria-valuemax={total}
                  aria-valuenow={Math.min(total, completed)}
                >
                  <span
                    className="block h-full bg-progress"
                    style={{ width: `${Math.min(100, (100 * completed) / total)}%` }}
                  />
                </span>
              )}
            </summary>
            <div className="py-1">
              {workers.length === 0 && (
                <p className="text-xs text-muted-foreground">No worker visits.</p>
              )}
              {workers
                .sort((a, b) => a.loop.index - b.loop.index)
                .map((visit) => (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    key={visit.id}
                    aria-pressed={selected === visit.id}
                    className={cn(
                      "w-full justify-between flex-wrap gap-x-2 h-auto min-h-8 max-md:min-h-11 whitespace-normal text-left font-normal",
                      selected === visit.id && "bg-muted",
                    )}
                    data-testid="loop-visit"
                    onClick={() => select(visit.id, visit.node_id)}
                  >
                    <span>
                      {"for_each" in loop ? "Item" : "Pass"} {visit.loop.index + 1} ·{" "}
                      {visit.node_id}
                      {!!visit.retry && ` · session retry ${visit.retry}`}
                      {visit.loop.retry > 0 ? ` · retry ${visit.loop.retry}` : ""}
                    </span>
                    <span
                      className={
                        visitStatus(visit, rejections) === "failed"
                          ? "text-error"
                          : "text-muted-foreground"
                      }
                    >
                      {visit.outcome ?? visitStatus(visit, rejections)} · visit {visit.attempt}
                    </span>
                  </Button>
                ))}
            </div>
          </details>
        );
      })}
    </div>
  );
}
