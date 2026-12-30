import { ChatModelSchema } from "@orcai/core/chat";
import { agentLabel } from "@orcai/core/coding-agents";
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Gauge,
  Settings,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Star,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { AgentIcon } from "@/components/AgentIcon";
import {
  ComposerAnchor,
  chipHeading,
  chipOption,
  composerChip,
  composerMenu,
  focusChipOption,
  onChipListKeyDown,
} from "@/components/ComposerChip";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import type { AgentEffortChoice } from "@/lib/composer-chips";
import { cn } from "@/lib/utils";

const rowAction =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-highest hover:text-on-surface focus-visible:outline-2 focus-visible:outline-focus max-sm:size-11 pointer-coarse:size-11";

/** Full label, raw id and description of one model, shown by the row hover. */
function ModelDetails({
  label,
  id,
  description,
}: {
  label: string;
  id?: string;
  description?: string;
}) {
  return (
    <>
      <span className="block wrap-break-word">{label}</span>
      {id && id !== label && (
        <span className="mt-0.5 block font-mono text-xs text-muted-foreground wrap-break-word">
          {id}
        </span>
      )}
      {description && (
        <span className="mt-1 block text-xs text-muted-foreground wrap-break-word">
          {description}
        </span>
      )}
    </>
  );
}

/** One model row: the provider's label only. The description it sends is help,
 *  not part of the name, so it lives behind the info button (and hover). */
function ModelRow({
  id,
  label,
  description,
  selected,
  disabled,
  testIdPrefix,
  onChoose,
  favorite,
  onFavorite,
}: {
  id: string;
  label: string;
  description?: string | undefined;
  selected: boolean;
  disabled: boolean;
  testIdPrefix: string;
  onChoose: (id: string) => void;
  favorite: boolean;
  onFavorite?: ((model: string) => void) | undefined;
}) {
  const [hovered, setHovered] = useState(false);
  const detailed = !!description;
  const row = (
    <div
      className="flex min-w-0 items-center"
      onPointerEnter={
        detailed
          ? (event) => {
              if (event.pointerType === "mouse") setHovered(true);
            }
          : undefined
      }
      onPointerLeave={detailed ? () => setHovered(false) : undefined}
    >
      <button
        type="button"
        role="menuitemradio"
        data-chip-option
        aria-checked={selected}
        aria-label={detailed ? `${label}. ${description}` : undefined}
        data-testid={
          id ? `${testIdPrefix}-model-option-${id}` : `${testIdPrefix}-model-option-default`
        }
        disabled={disabled}
        onClick={() => onChoose(id)}
        className={chipOption}
      >
        <span className="flex min-w-0 flex-1 flex-col py-1">
          <span
            data-chip-scroll
            data-testid={`${testIdPrefix}-model-label-${id || "default"}`}
            className="min-w-0 truncate"
          >
            {label}
          </span>
        </span>
        {selected && <Check size={14} aria-hidden="true" />}
      </button>
      {id && onFavorite && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-model-favorite-${id}`}
          aria-pressed={favorite}
          aria-label={`Favorite ${label}`}
          title={favorite ? "Unpin" : "Pin to top"}
          onClick={() => onFavorite(id)}
          className={cn(rowAction, favorite && "text-warning")}
        >
          <Star size={14} aria-hidden="true" fill={favorite ? "currentColor" : "none"} />
        </button>
      )}
    </div>
  );
  if (!detailed) return row;
  return (
    <Tooltip
      open={hovered}
      // Escape must dismiss the tooltip; otherwise the still-hovered row keeps
      // it open and swallows the key instead of closing the model panel.
      onOpenChange={(next) => {
        if (!next) setHovered(false);
      }}
    >
      <TooltipTrigger asChild>{row}</TooltipTrigger>
      <TooltipContent
        side="right"
        align="center"
        data-testid={`${testIdPrefix}-model-tooltip-${id || "default"}`}
        className="max-w-[min(24rem,calc(100vw-1.5rem))]"
      >
        <ModelDetails label={label} id={id} description={description} />
      </TooltipContent>
    </Tooltip>
  );
}

export function AgentModelPicker({
  composer = false,
  preferenceError,
  permissions,
  agent,
  selectedModel,
  agents,
  choices,
  descriptions,
  onAgent,
  onModel,
  hasEfforts,
  efforts,
  effort,
  onEffort,
  ready = true,
  streaming = false,
  modelsDisabled = false,
  allowCustomModel = true,
  defaultModelLabel = "Agent default",
  onOpen,
  fetching = false,
  warning,
  note,
  started = false,
  testIdPrefix = "chat",
  showAgent = false,
  wide = false,
  providers,
  providerId,
  onProvider,
  agentName,
  profileName,
  displayModelLabel,
  accessibleSummary,
  favorites,
  onFavorite,
  onProviderSettings,
  footer,
}: {
  composer?: boolean;
  preferenceError?: string | undefined;
  permissions?:
    | { mode: string; label: string; render?: (close: () => void) => ReactNode }
    | undefined;
  agent: string;
  selectedModel: string;
  agents: string[];
  choices: Map<string, string>;
  descriptions?: ReadonlyMap<string, string>;
  onAgent: (agent: string) => boolean;
  onModel: (model: string) => void;
  hasEfforts?: (model: string) => boolean;
  efforts?: AgentEffortChoice[] | undefined;
  effort?: string | undefined;
  onEffort?: ((value: string) => void) | undefined;
  ready?: boolean;
  streaming?: boolean;
  modelsDisabled?: boolean;
  defaultModelLabel?: string;
  allowCustomModel?: boolean;
  onOpen?: () => void;
  fetching?: boolean;
  warning?: string | null | undefined;
  note?: string | undefined;
  started?: boolean;
  testIdPrefix?: string;
  /** Keep the agent name in the chip when nothing else in that surface names it
   *  (the job action form); the composer chip focuses on the model alone. */
  showAgent?: boolean;
  /** Let the chip fill its container instead of the compact composer width. */
  wide?: boolean;
  providers?: { id: string; name: string; agent: string }[];
  providerId?: string | undefined;
  onProvider?: (id: string) => boolean;
  agentName?: string | undefined;
  /** Name of the saved composer profile the current settings match; the chip
   *  shows it instead of the model while the profile is still exact. */
  profileName?: string | undefined;
  displayModelLabel?: string;
  accessibleSummary?: string;
  favorites?: ReadonlySet<string>;
  onFavorite?: (model: string) => void;
  onProviderSettings?: (id: string) => void;
  footer?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const [model, setModel] = useState("");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<
    "main" | "agent" | "model" | "effort" | "permissions" | "profiles"
  >("model");
  const back = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const phone = useMediaQuery("(max-width: 520px)");
  const agentList = useRef<HTMLDivElement>(null);
  const modelList = useRef<HTMLDivElement>(null);
  const effortList = useRef<HTMLDivElement>(null);
  const name = agentName ?? agentLabel(agent);
  const modelName =
    displayModelLabel || choices.get(selectedModel) || selectedModel || defaultModelLabel;
  const effortChoices = efforts ?? [];
  const shown = tab === "effort" && !effortChoices.length ? "model" : tab;
  const effortLabel = effortChoices.find((choice) => choice.value === (effort ?? ""))?.label;

  const sections = (
    [
      {
        key: "agent",
        label: composer ? "Provider" : "Agent",
        value: name,
        icon: <AgentIcon agent={agent} decorative size={17} />,
      },
      { key: "model", label: "Model", value: modelName, icon: <SlidersHorizontal size={15} /> },
      {
        key: "effort",
        label: "Effort",
        value: effortLabel ?? "Default",
        icon: <Gauge size={15} />,
        hidden: !effortChoices.length,
      },
      {
        key: "permissions",
        label: "Permissions",
        value: permissions?.label,
        icon: <Shield size={15} />,
        hidden: !permissions?.render,
      },
      {
        key: "profiles",
        label: "Saved profiles",
        value: profileName,
        icon: <Bookmark size={15} />,
        hidden: !composer || !footer,
      },
    ] as const
  ).filter((item) => !("hidden" in item && item.hidden));
  const current = sections.find((item) => item.key === shown);
  useLayoutEffect(() => {
    if (!composer || !open || !panel.current) return;
    if (!focusChipOption(panel.current, shown !== "main")) back.current?.focus();
  }, [composer, open, shown]);
  const search = query.trim().toLowerCase();
  // Accept names like "Astra6.3" even when the CLI puts the version first.
  const terms = search.split(/\s+|(?<=[a-z])(?=\d)/);
  const modelRows = [["", defaultModelLabel] as const, ...choices]
    .filter(([id, label]) => {
      const name = `${id} ${label}`.toLowerCase();
      return (
        terms.every((term) => name.includes(term)) ||
        descriptions?.get(id)?.toLowerCase().includes(search)
      );
    })
    .sort(([a], [b]) => Number(!!favorites?.has(b)) - Number(!!favorites?.has(a)));
  function reset(): void {
    setCustom(false);
    setError("");
    setQuery("");
  }
  function chooseAgent(next: string): void {
    reset();
    if (onAgent(next)) setOpen(false);
    else showModels();
  }
  function showModels(): void {
    setTab("model");
    if (!composer) focusChipOption(modelList.current);
  }
  function chooseModel(next: string): void {
    onModel(next);
    reset();
    if (phone && hasEfforts?.(next)) setTab("effort");
    else setOpen(false);
  }
  function columns(event: KeyboardEvent<HTMLElement>): void {
    if (event.target instanceof HTMLInputElement) return;
    if (composer) {
      if (event.key === "ArrowLeft" && shown !== "main") {
        event.preventDefault();
        reset();
        setTab("main");
      }
      return;
    }
    const target = event.target as Node;
    if (event.key === "ArrowRight" && agentList.current?.contains(target)) {
      event.preventDefault();
      focusChipOption(modelList.current);
    } else if (
      event.key === "ArrowRight" &&
      effortList.current &&
      modelList.current?.contains(target)
    ) {
      event.preventDefault();
      focusChipOption(effortList.current);
    } else if (event.key === "ArrowLeft" && effortList.current?.contains(target)) {
      event.preventDefault();
      focusChipOption(modelList.current);
    } else if (event.key === "ArrowLeft" && modelList.current?.contains(target)) {
      event.preventDefault();
      focusChipOption(agentList.current);
    }
  }
  const trigger = (
    <button
      type="button"
      data-mode={permissions?.mode}
      data-chip-main
      data-testid={`${testIdPrefix}-agent-model-button`}
      aria-label={`Agent and model: ${name}, ${accessibleSummary ?? modelName}${permissions && permissions.mode !== "default" ? `, Permissions: ${permissions.label}` : ""}${profileName ? `, profile ${profileName}` : ""}`}
      disabled={!ready}
      className="inline-flex min-w-0 flex-1 self-stretch items-center gap-1.5 focus-visible:outline-hidden"
    >
      <span className="relative shrink-0">
        <AgentIcon agent={agent} decorative size={composer ? 17 : 14} />
        {permissions?.mode === "bypassPermissions" && (
          <ShieldAlert
            data-testid="chat-full-access"
            className="absolute -bottom-1 -right-1.5 rounded-full bg-surface text-warning"
            size={12}
            aria-hidden
          />
        )}
      </span>
      {showAgent && (
        <>
          <span
            data-chip-label
            data-testid={`${testIdPrefix}-agent-current`}
            className="min-w-0 max-w-32 truncate"
          >
            {name}
          </span>
          <span data-chip-label aria-hidden="true" className="text-muted-foreground">
            ·
          </span>
        </>
      )}
      <span data-chip-label className="flex min-w-0 items-center gap-1">
        <span data-testid={`${testIdPrefix}-model-current`} className="min-w-0 truncate">
          {profileName ?? modelName}
        </span>
        {effortLabel && (
          <span
            data-testid={`${testIdPrefix}-model-effort`}
            className="shrink-0 text-muted-foreground"
          >
            · {effortLabel}
          </span>
        )}
      </span>
      <ChevronDown
        data-chip-label
        size={12}
        aria-hidden="true"
        className={cn("shrink-0 opacity-60 transition-transform", open && "rotate-180")}
      />
    </button>
  );
  return (
    <span
      className={cn(
        composerChip,
        wide ? "max-w-full" : "max-w-[min(16rem,100%)]",
        "gap-1 text-on-surface max-[767px]:min-h-[44px] max-[767px]:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] any-pointer-coarse:min-h-[44px] any-pointer-coarse:min-w-[44px] has-[:focus-visible]:-outline-offset-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-focus has-[:disabled]:opacity-40 has-[[data-state=open]]:bg-surface-highest has-[[data-state=open]]:text-on-surface",
      )}
    >
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            setTab(composer ? "main" : "model");
            onOpen?.();
          } else reset();
        }}
      >
        {composer && <ComposerAnchor />}
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          data-testid={`${testIdPrefix}-agent-model-picker`}
          aria-label="Choose agent and model"
          {...composerMenu}
          ref={panel}
          className={cn(composerMenu.className, !composer && "w-fit")}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            focusChipOption(
              composer ? panel.current : started || phone ? modelList.current : agentList.current,
            );
          }}
          onKeyDown={columns}
        >
          {composer &&
            (shown === "main" ? (
              <div role="menu" aria-label="Agent settings" onKeyDown={onChipListKeyDown}>
                {sections.map(({ key, label, value, icon }) => (
                  <button
                    key={key}
                    aria-label={value ? `${label}: ${value}` : label}
                    data-testid={`chat-picker-tab-${key}`}
                    data-chip-option
                    role="menuitem"
                    type="button"
                    onClick={() => setTab(key)}
                    className={cn(
                      chipOption,
                      "min-h-10 gap-3",
                      key === "profiles" && "mt-1 border-t border-border",
                      key === "permissions" &&
                        permissions?.mode === "bypassPermissions" &&
                        "text-warning",
                    )}
                  >
                    {icon}
                    <span className="shrink-0">{label}</span>
                    <span
                      className="min-w-0 flex-1 truncate text-right text-xs text-muted-foreground"
                      title={value}
                    >
                      {value}
                    </span>
                    <ChevronRight size={14} className="shrink-0 text-muted-foreground" />
                  </button>
                ))}
              </div>
            ) : (
              <button
                type="button"
                ref={back}
                data-testid="chat-picker-back"
                className={cn(chipOption, "mb-1 border-b border-border font-medium")}
                onClick={() => {
                  reset();
                  setTab("main");
                }}
                aria-label="Back to agent settings"
              >
                <ChevronLeft size={16} />
                {current?.label}
              </button>
            ))}
          {phone && !composer && (
            <Tabs value={shown} onValueChange={(value) => setTab(value as typeof tab)}>
              <TabsList
                aria-label="Agent, model and effort"
                className={cn(
                  "mb-1.5 grid w-full p-0",
                  effortChoices.length ? "grid-cols-3" : "grid-cols-2",
                )}
              >
                {sections.map(({ key: value, label, value: pick }) => (
                  <TabsTrigger
                    key={value}
                    value={value}
                    aria-label={`${label}: ${pick}`}
                    data-testid={`${testIdPrefix}-picker-tab-${value}`}
                    className="min-w-0 px-2"
                  >
                    <span className="truncate">{pick}</span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          )}
          <div
            className={cn(
              composer ? "block" : "grid items-start gap-1.5 max-[520px]:grid-cols-1",
              effortChoices.length ? "grid-cols-[auto_auto_auto]" : "grid-cols-[auto_auto]",
            )}
          >
            <div
              ref={agentList}
              role="menu"
              aria-label="Agent"
              data-testid={`${testIdPrefix}-agent-select`}
              onKeyDown={onChipListKeyDown}
              className={cn(
                !composer &&
                  "min-w-0 max-w-[12rem] border-border min-[521px]:border-r min-[521px]:pr-1.5",
                (composer || phone) && shown !== "agent" && "hidden",
              )}
            >
              {!composer && !phone && <p className={chipHeading}>Agent</p>}
              {(providers?.length
                ? providers
                : agents.map((id) => ({ id, name: agentLabel(id), agent: id }))
              ).map((entry) => (
                <div key={entry.id} className="group flex min-w-0 items-center">
                  <button
                    type="button"
                    role="menuitemradio"
                    data-chip-option
                    aria-checked={entry.id === (providerId ?? agent)}
                    data-testid={
                      entry.id === entry.agent
                        ? `${testIdPrefix}-agent-option-${entry.id}`
                        : `${testIdPrefix}-provider-option-${entry.id}`
                    }
                    disabled={!ready || (streaming && entry.id !== (providerId ?? agent))}
                    onClick={() => {
                      if (providers?.length && onProvider) {
                        reset();
                        if (onProvider(entry.id)) setOpen(false);
                        else showModels();
                      } else chooseAgent(entry.agent);
                    }}
                    className={chipOption}
                  >
                    <AgentIcon agent={entry.agent} decorative size={14} />
                    <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    {entry.id === (providerId ?? agent) && <Check size={14} aria-hidden="true" />}
                  </button>
                  {onProviderSettings && (
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}-provider-settings-${entry.id}`}
                      aria-label={`${entry.name} settings`}
                      title={`${entry.name} settings`}
                      onClick={() => {
                        setOpen(false);
                        onProviderSettings(entry.id);
                      }}
                      className={cn(
                        rowAction,
                        entry.id !== (providerId ?? agent) &&
                          "hidden group-focus-within:inline-flex group-hover:inline-flex max-sm:inline-flex pointer-coarse:inline-flex",
                      )}
                    >
                      <Settings size={14} aria-hidden="true" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div
              ref={modelList}
              role="menu"
              aria-label={`${name} model`}
              data-testid={`${testIdPrefix}-model-select`}
              onKeyDown={onChipListKeyDown}
              className={cn(
                !composer && "min-w-[11rem] max-w-[20rem]",
                !composer &&
                  effortChoices.length &&
                  "border-border min-[521px]:border-r min-[521px]:pr-1.5",
                (composer || phone) && shown !== "model" && "hidden",
              )}
            >
              {!composer && !phone && <p className={chipHeading}>Model</p>}
              {(choices.size > 6 || query) && (
                <Input
                  data-testid={`${testIdPrefix}-model-search`}
                  aria-label="Search models"
                  placeholder="Search models"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    const first = modelRows[0];
                    if (event.key === "Enter" && query.trim() && first && !modelsDisabled) {
                      event.preventDefault();
                      chooseModel(first[0]);
                    } else if (event.key === "ArrowDown") {
                      event.preventDefault();
                      focusChipOption(modelList.current, false);
                    }
                  }}
                  className="mb-1 min-w-0"
                />
              )}
              <div className="max-h-64 overflow-y-auto">
                {modelRows.length === 0 && (
                  <p className="px-2 py-1 text-xs text-muted-foreground">No models match</p>
                )}
                <TooltipProvider>
                  {modelRows.map(([id, label]) => (
                    <ModelRow
                      key={id}
                      id={id}
                      label={label}
                      description={descriptions?.get(id)}
                      selected={selectedModel === id}
                      disabled={modelsDisabled}
                      testIdPrefix={testIdPrefix}
                      onChoose={chooseModel}
                      favorite={!!favorites?.has(id)}
                      onFavorite={onFavorite}
                    />
                  ))}
                </TooltipProvider>
              </div>
              {!allowCustomModel ? null : custom ? (
                <form
                  className="flex min-w-0 gap-1 px-1 py-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const parsed = ChatModelSchema.safeParse(model);
                    if (!parsed.success) {
                      setError("Enter a valid model ID (up to 200 characters).");
                      return;
                    }
                    chooseModel(parsed.data);
                  }}
                >
                  <Input
                    data-testid={`${testIdPrefix}-custom-model`}
                    aria-label="Custom model ID"
                    autoFocus
                    value={model}
                    disabled={streaming}
                    onChange={(event) => setModel(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      event.preventDefault();
                      event.stopPropagation();
                      reset();
                    }}
                    className="min-w-0"
                  />
                  <Button
                    type="submit"
                    data-testid={`${testIdPrefix}-custom-model-apply`}
                    disabled={streaming}
                    className="min-h-8 px-2"
                  >
                    Use
                  </Button>
                </form>
              ) : (
                <button
                  type="button"
                  data-chip-option
                  data-testid={`${testIdPrefix}-model-option-custom`}
                  disabled={modelsDisabled}
                  onClick={() => {
                    setModel(selectedModel);
                    setError("");
                    setCustom(true);
                  }}
                  className={cn(chipOption, "text-on-surface-variant")}
                >
                  Custom model…
                </button>
              )}
              {error && (
                <p role="alert" className="px-2 py-1 text-xs text-error wrap-break-word">
                  {error}
                </p>
              )}
              {fetching && (
                <p className="px-2 py-1 text-xs text-muted-foreground">Loading models…</p>
              )}
              {warning && (
                <p
                  data-testid={`${testIdPrefix}-model-warning`}
                  role="status"
                  className="px-2 py-1 text-xs text-muted-foreground wrap-break-word"
                >
                  {warning}
                </p>
              )}
            </div>
            {effortChoices.length > 0 && (
              <div
                ref={effortList}
                role="menu"
                aria-label={`${name} effort`}
                data-testid={`${testIdPrefix}-effort-select`}
                onKeyDown={onChipListKeyDown}
                className={cn(
                  !composer && "min-w-[8.5rem] max-w-[10rem]",
                  (composer || phone) && shown !== "effort" && "hidden",
                )}
              >
                {!composer && !phone && <p className={chipHeading}>Effort</p>}
                <div className="max-h-64 overflow-y-auto">
                  {[{ value: "", label: "Default" }, ...effortChoices].map((choice) => (
                    <button
                      type="button"
                      key={choice.value || "default"}
                      role="menuitemradio"
                      data-chip-option
                      aria-checked={(effort ?? "") === choice.value}
                      data-testid={`${testIdPrefix}-effort-option-${choice.value || "default"}`}
                      disabled={modelsDisabled || streaming}
                      onClick={() => {
                        onEffort?.(choice.value);
                        if (phone || composer) setOpen(false);
                      }}
                      className={chipOption}
                    >
                      <span className="min-w-0 flex-1 truncate">{choice.label}</span>
                      {(effort ?? "") === choice.value && <Check size={14} aria-hidden="true" />}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          {preferenceError && (
            <p role="alert" className="px-2 py-1 text-xs text-error">
              {preferenceError}
            </p>
          )}
          {shown === "permissions" && permissions?.render?.(() => setOpen(false))}
          {(!composer || shown === "profiles") && footer?.(() => setOpen(false))}
          {note && (!composer || shown === "model" || shown === "agent") && (
            <div className="mt-1.5 flex items-center gap-1 border-t border-border px-2 pt-1.5 text-xs text-muted-foreground">
              Selection guidance
              <HelpPopover
                label="Agent and model selection"
                testId={`${testIdPrefix}-agent-model-help`}
              >
                <span data-testid={`${testIdPrefix}-agent-model-note`}>{note}</span>
              </HelpPopover>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </span>
  );
}
