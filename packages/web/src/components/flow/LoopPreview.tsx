import type { FactoryTrace } from "@orcai/core/factory";
import { type FlowDefinition, managesItems } from "@orcai/core/flow";
import { useState } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { describeCondition } from "@/lib/flow-graph";

export function LoopSummary({ definition, gate }: { definition: FlowDefinition; gate: string }) {
  const loop = definition.nodes[gate]?.loop;
  if (!loop) return null;
  const managed = managesItems(loop);
  const description =
    "count" in loop
      ? `Repeat ${typeof loop.count === "number" ? loop.count : loop.count.var} times`
      : "while" in loop
        ? `While ${describeCondition(loop.while)}`
        : `For each item in ${loop.for_each}`;
  const width = managed ? Math.min(loop.max_parallel ?? 1, definition.limits.max_parallel) : 1;
  return (
    <div data-testid="loop-summary" className="space-y-1 text-sm">
      <p>{description}</p>
      <p className="text-xs text-muted-foreground">
        {width > 1 ? `Up to ${width} in parallel` : "Sequential"}
        {managed && (
          <>
            {" "}
            · {loop.max_retries ?? 0} {(loop.max_retries ?? 0) === 1 ? "retry" : "retries"} per item
            · Collect in <code>{loop.collect ?? `${gate}_results`}</code>
          </>
        )}
      </p>
      {managed && !!loop.max_retries && (
        <p className="text-xs text-muted-foreground">
          Retry on {["failed", "timeout", ...(loop.retry_on ?? [])].join(", ")}
        </p>
      )}
    </div>
  );
}

export function sampleInputs(definition: FlowDefinition) {
  const entries: [string, unknown][] = [];
  for (const { loop } of Object.values(definition.nodes)) {
    if (!loop) continue;
    if ("for_each" in loop) entries.push([loop.for_each, ["one", "two", "three"]]);
    if ("count" in loop && typeof loop.count !== "number") entries.push([loop.count.var, 2]);
    if ("while" in loop && "var" in loop.while)
      entries.push([loop.while.var, loop.while.eq ?? true]);
  }
  return Object.fromEntries(entries);
}

export function SampleInputs({
  initial,
  apply,
}: {
  initial: Record<string, unknown>;
  apply: (value: Record<string, unknown>) => void;
}) {
  const [text, setText] = useState(() => JSON.stringify(initial));
  const [error, setError] = useState("");
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <span>Sample inputs</span>
        <HelpPopover label="Sample inputs" testId="loop-input-help">
          Use a JSON object with sample variables, including any planned Job output. Simulation
          follows the outcomes you choose. Estimates count this loop’s gate and worker visits only.
          Child runs have separate budgets.
        </HelpPopover>
      </div>
      <Textarea
        data-testid="loop-input"
        aria-label="Sample inputs"
        className="min-h-14 font-mono text-base md:text-sm"
        rows={2}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError("");
        }}
      />
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-md:min-h-11"
        data-testid="loop-apply"
        onClick={() => {
          try {
            const value = JSON.parse(text);
            if (!value || Array.isArray(value) || typeof value !== "object") throw Error();
            setError("");
            apply(value);
          } catch {
            setError("Enter a JSON object with named inputs.");
          }
        }}
      >
        Apply and restart
      </Button>
    </div>
  );
}

export function LoopEstimate({ trace, limit }: { trace: FactoryTrace; limit: number }) {
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="loop-estimate">
      <p>
        {trace.executions} of {limit} executions used in simulation
      </p>
      {trace.loops.map(({ gate, total, base, retries, parallel, remaining }) => (
        <div key={`${gate}-${remaining}`}>
          <span className="font-medium text-foreground">{gate}</span> ·{" "}
          {total === null
            ? "Condition decides each pass"
            : `${total} ${total === 1 ? "pass" : "passes"}`}
          {parallel > 1 && total !== null && total > 1
            ? ` · up to ${Math.min(total, parallel)} in parallel`
            : ""}
          {base !== null && (
            <>
              {" "}
              · {base} loop executions{retries > 0 ? ` + up to ${retries} retries` : ""}
            </>
          )}
          {base !== null && base + retries > remaining && (
            <p className="text-error">
              {base > remaining ? "Loop exceeds" : "Retries could exceed"} the remaining budget of{" "}
              {remaining} executions.
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
