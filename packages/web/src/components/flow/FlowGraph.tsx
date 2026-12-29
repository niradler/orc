import {
  Bot,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  GitBranch,
  List,
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  Scan,
  UserRound,
  Workflow,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { HelpPopover } from "@/components/HelpPopover";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  type FlowGraphDefinition,
  type LaidOutEdge,
  type LaidOutNode,
  layoutFlowGraph,
  NODE_H,
  NODE_W,
  type NodeLedgerState,
} from "@/lib/flow-graph";
import { cn } from "@/lib/utils";

/** How a node is drawn. Derived from the ledger, or `idle` with no ledger at all. */
export type NodeVisualState = "idle" | "active" | "awaiting_human" | "succeeded" | "failed";

const STATE_STYLE: Record<
  NodeVisualState,
  { box: string; title: string; icon?: typeof Bot; color: string }
> = {
  idle: {
    color: "text-on-surface-variant",
    box: "fill-surface stroke-outline-variant",
    title: "fill-on-surface-variant",
  },
  active: {
    icon: CircleDashed,
    color: "text-primary motion-safe:animate-pulse",
    box: "fill-primary/10 stroke-primary",
    title: "fill-primary",
  },
  awaiting_human: {
    icon: Clock,
    color: "text-tertiary",
    box: "fill-tertiary/10 stroke-tertiary",
    title: "fill-tertiary",
  },
  succeeded: {
    icon: CircleCheck,
    color: "text-secondary",
    box: "fill-secondary/5 stroke-secondary/60",
    title: "fill-secondary",
  },
  failed: {
    icon: CircleX,
    color: "text-error",
    box: "fill-error/10 stroke-error",
    title: "fill-error",
  },
};

export type GraphState = Pick<NodeLedgerState, "status" | "outcome" | "visits"> & {
  count?: number;
};

export function visualState(state: GraphState | undefined): NodeVisualState {
  if (!state) return "idle";
  if (state.status === "waiting") return "awaiting_human";
  if (state.status === "queued") return "active";
  if (state.status === "uncertain") return "failed";
  if (state.status === "awaiting_human") return "awaiting_human";
  if (state.status === "pending" || state.status === "running") return "active";
  if (state.status === "failed" || state.status === "cancelled") return "failed";
  if (state.status === "succeeded") return "succeeded";
  return "idle";
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function statusLabel(state?: GraphState) {
  if (!state) return "Not visited";
  if (state.count && state.count > 1) return `${state.count} active`;
  const status = state.status.replace(/_/g, " ");
  return status.charAt(0).toUpperCase() + status.slice(1);
}

interface FlowGraphProps {
  definition: FlowGraphDefinition;
  states?: Record<string, GraphState>;
  selectedNodeId?: string | null;
  onSelectNode?: (nodeId: string) => void;
  inspector?: React.ReactNode;
  progress?: React.ReactNode;
  log?: React.ReactNode;
  fullLog?: React.ReactNode;
}

const control =
  "inline-flex shrink-0 items-center justify-center gap-1 rounded-xs text-xs size-11 md:size-8 hover:bg-surface-highest aria-pressed:bg-surface-highest disabled:opacity-40";

export function FlowGraph(props: FlowGraphProps) {
  const [expanded, setExpanded] = useState(false);
  const [picked, pick] = useState<string>();
  const selectedNodeId = props.onSelectNode ? props.selectedNodeId : picked;
  const graphProps = {
    ...props,
    selectedNodeId: selectedNodeId ?? null,
    onSelectNode: props.onSelectNode ?? pick,
  };
  return (
    <Dialog open={expanded} onOpenChange={setExpanded}>
      <GraphView {...graphProps} full={false} />
      <DialogContent
        data-testid="flow-fullscreen"
        aria-describedby={undefined}
        showCloseButton={false}
        className="flex h-[var(--app-height,100dvh)] max-h-none max-w-none flex-col gap-0 overflow-hidden border-0 bg-surface p-0 sm:rounded-none"
      >
        <DialogTitle className="sr-only">{props.definition.name}</DialogTitle>
        <GraphView {...graphProps} log={props.log ?? props.fullLog} full />
      </DialogContent>
    </Dialog>
  );
}

function GraphView({
  definition,
  states,
  selectedNodeId,
  onSelectNode,
  full,
  progress,
  inspector,
  log,
}: FlowGraphProps & { full: boolean; onSelectNode: (id: string) => void }) {
  const arrows = useId();
  const drag = useRef<{ x: number; y: number } | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [size, resize] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>("graph");
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) resize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const vertical = size.width > 0 && size.width < 600;
  const layout = useMemo(() => layoutFlowGraph(definition, vertical), [definition, vertical]);
  const selected = layout.nodes.find((n) => n.id === selectedNodeId);
  const fit = Math.min(size.width / layout.width, size.height / layout.height, full ? 1.5 : 1.1);
  const scale = zoom === null ? fit || 1 : Math.max(zoom, fit);
  useEffect(() => {
    const el = viewport.current;
    if (!el || !zoom || mode !== "graph") return;
    el.scrollLeft =
      (selected ? selected.x + NODE_W / 2 : layout.width / 2) * scale - size.width / 2;
    el.scrollTop =
      (selected ? selected.y + NODE_H / 2 : layout.height / 2) * scale - size.height / 2;
  }, [selected, zoom, scale, mode, layout, size]);
  const detail =
    inspector ??
    (selected && (
      <div className="space-y-1">
        <strong>{selected.id}</strong> · {selected.kind}
        {selected.description && <p>{selected.description}</p>}
        {selected.skill && <p>{selected.skill}</p>}
        {layout.edges
          .filter((e) => e.from === selected.id)
          .map((e) => (
            <p key={e.index} className="text-muted-foreground">
              {e.text} → {e.to}
            </p>
          ))}
      </div>
    ));
  return (
    <div
      data-testid="flow-graph"
      data-flow-name={definition.name}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden text-sm text-on-surface",
        full ? "flex-1 min-h-0" : "rounded-md border border-border",
      )}
    >
      <GraphToolbar
        full={full}
        definition={definition}
        hasLog={!!log}
        mode={mode}
        setMode={setMode}
        scale={scale}
        fit={fit}
        setZoom={setZoom}
      />
      <div
        ref={viewport}
        data-testid="flow-viewport"
        className={cn(
          "relative min-w-0 overflow-auto overscroll-contain",
          full
            ? "flex-1 min-h-0"
            : mode === "graph"
              ? vertical
                ? "h-[44dvh] sm:h-[clamp(15rem,52dvh,32rem)]"
                : "h-[clamp(15rem,32dvh,30rem)]"
              : "max-h-[45dvh]",
        )}
      >
        {mode === "log" ? (
          log
        ) : mode === "steps" ? (
          <StepList
            layout={layout}
            selectedNodeId={selectedNodeId}
            states={states}
            onSelectNode={onSelectNode}
          />
        ) : (
          <div
            className={cn(
              "grid min-h-full min-w-full w-max place-items-center select-none",
              scale > fit && "cursor-grab active:cursor-grabbing",
            )}
            onPointerDown={(event) => {
              const el = viewport.current;
              if (
                !el ||
                event.pointerType !== "mouse" ||
                event.button !== 0 ||
                scale <= fit ||
                (event.target as Element).closest('[role="button"]')
              )
                return;
              drag.current = { x: event.clientX + el.scrollLeft, y: event.clientY + el.scrollTop };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!drag.current || !viewport.current) return;
              viewport.current.scrollLeft = drag.current.x - event.clientX;
              viewport.current.scrollTop = drag.current.y - event.clientY;
            }}
            onLostPointerCapture={() => {
              drag.current = null;
            }}
          >
            <svg
              data-testid="flow-diagram"
              aria-label={`Flow graph for ${definition.name}`}
              width={Math.floor(layout.width * scale)}
              height={Math.floor(layout.height * scale)}
              viewBox={`0 0 ${layout.width} ${layout.height}`}
            >
              <defs>
                <marker
                  id={`${arrows}-arrow`}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 8 4 L 0 8 z" className="fill-outline" />
                </marker>
                <marker
                  id={`${arrows}-loop`}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="7"
                  markerHeight="7"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 8 4 L 0 8 z" className="fill-tertiary" />
                </marker>
              </defs>

              {layout.edges.map((edge) => (
                <EdgePath
                  key={`${edge.index}-${edge.from}-${edge.to}`}
                  edge={edge}
                  arrows={arrows}
                  vertical={vertical}
                  highlighted={edge.from === selectedNodeId || edge.to === selectedNodeId}
                />
              ))}

              {layout.nodes.map((node) => (
                <NodeBox
                  key={node.id}
                  node={node}
                  state={states?.[node.id]}
                  isEntry={node.id === definition.entry}
                  selected={selectedNodeId === node.id}
                  onSelect={onSelectNode}
                  live={!!states}
                />
              ))}
            </svg>
          </div>
        )}
      </div>
      {progress}
      {detail && (full || (!inspector && !states)) && (
        <div className="max-h-[32dvh] shrink-0 overflow-auto border-t border-border px-4 py-3 [overflow-wrap:anywhere]">
          {detail}
        </div>
      )}
    </div>
  );
}

function EdgePath({
  edge,
  arrows,
  vertical,
  highlighted,
}: {
  edge: LaidOutEdge;
  arrows: string;
  vertical: boolean;
  highlighted: boolean;
}) {
  if (!edge.path) return null;
  const isLoop = edge.kind !== "forward";
  return (
    <g
      data-testid="flow-graph-edge"
      data-edge-from={edge.from}
      data-edge-to={edge.to}
      data-edge-kind={edge.kind}
    >
      <path
        transform={vertical ? "matrix(0 1 1 0 0 0)" : undefined}
        d={edge.path}
        fill="none"
        strokeWidth={highlighted ? 1.8 : 1.25}
        className={
          isLoop ? "stroke-tertiary/70" : highlighted ? "stroke-on-surface" : "stroke-outline"
        }
        {...(isLoop ? { strokeDasharray: "4 3" } : {})}
        markerEnd={`url(#${arrows}-${isLoop ? "loop" : "arrow"})`}
      />
      {edge.text && (
        <text
          transform={
            vertical && (isLoop || edge.longRoute)
              ? `rotate(-90 ${edge.labelX} ${edge.labelY})`
              : undefined
          }
          x={edge.labelX}
          y={edge.labelY}
          textAnchor="middle"
          paintOrder="stroke"
          strokeWidth={4}
          className={`font-label text-xs stroke-surface ${isLoop ? "fill-tertiary/90" : "fill-outline"}`}
        >
          {truncate(edge.text.replace(/^outcome /, ""), isLoop && !vertical ? 20 : 11)}
        </text>
      )}
    </g>
  );
}

function NodeBox({
  node,
  state,
  live,
  isEntry,
  selected,
  onSelect,
}: {
  node: LaidOutNode;
  state: GraphState | undefined;
  live: boolean;
  isEntry: boolean;
  selected: boolean;
  onSelect?: (nodeId: string) => void;
}) {
  const visual = visualState(state);
  const style = STATE_STYLE[visual];
  const radius = node.kind === "terminal" ? 14 : 4;
  const budget = node.max_visits ? `${state?.visits ?? 0}/${node.max_visits}` : null;
  const Icon =
    style.icon ?? (node.kind === "agent" ? Bot : node.kind === "human" ? UserRound : GitBranch);
  const caption = live ? statusLabel(state) : (node.skill ?? node.role ?? node.kind);
  const meta = [
    isEntry ? "Entry" : null,
    live ? node.kind : node.task_status,
    budget ? `visits ${budget}` : state && state.visits > 1 ? `×${state.visits}` : null,
    state?.outcome,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <g
      data-testid="flow-graph-node"
      data-node-id={node.id}
      data-node-kind={node.kind}
      data-node-state={visual}
      transform={`translate(${node.x} ${node.y})`}
      className={onSelect ? "cursor-pointer" : undefined}
      {...(onSelect
        ? {
            role: "button",
            "aria-pressed": selected,
            tabIndex: 0,
            "aria-label": `Node ${node.id} (${node.kind}) ${caption}`,
            onClick: () => onSelect(node.id),
            onKeyDown: (e: React.KeyboardEvent<SVGGElement>) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(node.id);
              }
            },
          }
        : {})}
    >
      <rect width={NODE_W} height={NODE_H} rx={radius} className="fill-surface" />
      <rect
        width={NODE_W}
        height={NODE_H}
        rx={radius}
        strokeWidth={selected ? 2 : 1.25}
        className={`${style.box} ${selected ? "stroke-on-surface" : ""}`}
      />
      <title>
        {node.id} · {caption} · {meta}
      </title>
      <Icon x={12} y={12} size={16} className={style.color} />
      <text x={35} y={25} className="text-sm font-medium fill-on-surface">
        {truncate(node.id, 16)}
      </text>
      <text x={12} y={46} className={`text-[13px] ${style.title}`}>
        {truncate(caption, 21)}
      </text>
      <text x={12} y={64} className="text-xs fill-on-surface-variant">
        {truncate(meta, 23)}
      </text>
    </g>
  );
}

function StepList({
  layout,
  selectedNodeId,
  states,
  onSelectNode,
}: {
  layout: ReturnType<typeof layoutFlowGraph>;
  selectedNodeId: string | null | undefined;
  states: FlowGraphProps["states"];
  onSelectNode: (nodeId: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const matches = layout.nodes.filter((node) =>
    [node.id, node.kind, node.skill, states && statusLabel(states[node.id])]
      .join(" ")
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  );
  return (
    <>
      <div className="sticky top-0 bg-surface p-2">
        <Input
          type="search"
          aria-label="Filter steps"
          data-testid="flow-filter"
          className="text-base md:text-sm"
          placeholder="Find a step"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>
      {!matches.length && <p className="p-3 text-muted-foreground">No matching steps</p>}
      <div className="divide-y divide-border">
        {matches.map((node) => (
          <button
            key={node.id}
            type="button"
            data-testid="flow-step-row"
            aria-pressed={node.id === selectedNodeId}
            className="block min-h-11 w-full px-3 py-2 text-left hover:bg-surface-low aria-pressed:bg-surface-highest [overflow-wrap:anywhere]"
            onClick={() => onSelectNode(node.id)}
          >
            <span className="font-medium">{node.id}</span> · {node.kind}{" "}
            {states && statusLabel(states[node.id])}
            {layout.edges
              .filter((edge) => edge.from === node.id)
              .map((edge) => (
                <span key={edge.index} className="block text-xs text-muted-foreground">
                  {edge.text} → {edge.to}
                </span>
              ))}
          </button>
        ))}
      </div>
    </>
  );
}
type Mode = "graph" | "steps" | "log";
function GraphToolbar({
  full,
  definition,
  hasLog,
  mode,
  setMode,
  scale,
  fit,
  setZoom,
}: {
  full: boolean;
  definition: FlowGraphDefinition;
  hasLog: boolean;
  mode: Mode;
  setMode: (mode: Mode) => void;
  scale: number;
  fit: number;
  setZoom: (value: number | null) => void;
}) {
  return (
    <div className="flex flex-wrap items-center md:gap-x-1 border-b border-border py-1 md:px-1">
      {full && (
        <span className="hidden truncate px-3 font-medium md:block max-w-[30%]">
          {definition.name}
        </span>
      )}
      <button
        type="button"
        className={control}
        data-testid="flow-map"
        title="Graph"
        aria-label="Graph"
        aria-pressed={mode === "graph"}
        onClick={() => setMode("graph")}
      >
        <Workflow size={16} />
      </button>
      <button
        type="button"
        className={control}
        data-testid="flow-steps"
        title="Steps"
        aria-label="Steps"
        aria-pressed={mode === "steps"}
        onClick={() => setMode("steps")}
      >
        <List size={16} />
      </button>
      {hasLog && (
        <button
          type="button"
          className={cn(control, "md:w-auto md:px-2")}
          data-testid="flow-log"
          aria-pressed={mode === "log"}
          onClick={() => setMode("log")}
        >
          Log
        </button>
      )}
      <span className="hidden sm:block px-1 text-xs text-muted-foreground">
        {definition.nodes.length} steps · {definition.edges.length} routes
      </span>
      <HelpPopover label="flow graph" testId="flow-graph-help">
        Fit shows the whole flow. Zoom centers on the selected step. Drag or scroll to explore or
        switch to Steps for full names and routes. Dashed arrows return to earlier steps.
      </HelpPopover>
      <div className="ml-auto flex items-center">
        {mode === "graph" && (
          <>
            <button
              type="button"
              className={control}
              aria-label="Zoom out"
              disabled={scale <= fit}
              onClick={() => setZoom(scale / 1.3 <= fit ? null : scale / 1.3)}
            >
              <Minus size={16} />
            </button>
            <span className="hidden sm:block text-center text-xs tabular-nums w-12">
              {Math.round(scale * 100)}%
            </span>
            <button
              type="button"
              className={control}
              data-testid="flow-zoom-in"
              aria-label="Zoom in"
              disabled={scale >= 3}
              onClick={() => setZoom(Math.min(3, scale * 1.3))}
            >
              <Plus size={16} />
            </button>
            <button
              type="button"
              className={control}
              title="Fit to view"
              data-testid="flow-fit"
              aria-label="Fit to view"
              onClick={() => setZoom(null)}
            >
              <Scan size={16} />
            </button>
          </>
        )}
        {full ? (
          <DialogClose
            className={control}
            aria-label="Exit full screen"
            data-testid="flow-collapse"
          >
            <Minimize2 size={16} />
          </DialogClose>
        ) : (
          <DialogTrigger
            className={control}
            title="Full screen"
            aria-label="Full screen"
            data-testid="flow-expand"
          >
            <Maximize2 size={16} />
          </DialogTrigger>
        )}
      </div>
    </div>
  );
}
