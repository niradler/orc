import type { FactoryRun, FactoryStep } from "@orcai/core/factory";
import { managesItems } from "@orcai/core/flow";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Visit = FactoryStep & { loop: NonNullable<FactoryStep["loop"]> };
type Group = { check: Visit; workers: Visit[] };

function groupVisits(steps: FactoryStep[]) {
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
  run,
  select,
  selected,
}: {
  run: FactoryRun;
  select: (id: string) => void;
  selected?: string | undefined;
}) {
  const groups = groupVisits(run.steps);
  if (!groups.size) return null;
  return (
    <div data-testid="loop-progress" className="divide-y divide-border">
      {[...groups].reverse().map(([key, { check, workers }]) => {
        const { gate, total, index } = check.loop;
        const loop = run.definition.nodes[gate]?.loop;
        if (!loop) return null;
        const managed = managesItems(loop);
        const items = new Map<number, Visit>();
        for (const visit of workers) items.set(visit.loop.index, visit);
        const counts = new Map<string, number>();
        for (const visit of items.values()) {
          const repeat = managed && !!visit.outcome && loop.retry_on?.includes(visit.outcome);
          const active = ["running", "queued", "waiting"].includes(visit.status);
          const status = repeat
            ? "failed"
            : active && visit.loop.retry > 0
              ? "retrying"
              : visit.status;
          counts.set(status, (counts.get(status) ?? 0) + 1);
        }
        const complete = check.outcome === "done";
        const completed = complete ? index : managed ? (counts.get("succeeded") ?? 0) : index;
        const remaining = total === null ? 0 : Math.max(0, total - items.size);
        const parts = Array.from(counts, ([status, count]) =>
          status === "succeeded" ? "" : `${count} ${status}`,
        ).filter(Boolean);
        if (remaining > 0 && !complete)
          parts.push(`${remaining} ${run.status === "running" ? "pending" : "not started"}`);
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
                <progress
                  className="mt-1.5 block w-full h-1 accent-foreground"
                  aria-label={`${gate} progress`}
                  max={total}
                  value={completed}
                />
              )}
            </summary>
            <div className="max-h-60 overflow-y-auto py-1">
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
                    onClick={() => select(visit.id)}
                  >
                    <span>
                      {"for_each" in loop ? "Item" : "Pass"} {visit.loop.index + 1} ·{" "}
                      {visit.node_id}
                      {visit.loop.retry > 0 ? ` · retry ${visit.loop.retry}` : ""}
                    </span>
                    <span
                      className={visit.status === "failed" ? "text-error" : "text-muted-foreground"}
                    >
                      {visit.outcome ?? visit.status} · visit {visit.attempt}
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
