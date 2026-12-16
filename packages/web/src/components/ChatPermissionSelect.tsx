import type { ChatSettings } from "@orcai/core/chat";
import { agentLabel } from "@orcai/core/coding-agents";
import { Check, ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import {
  chipHeading,
  chipOption,
  composerChip,
  focusChipOption,
  onChipListKeyDown,
} from "@/components/ComposerChip";
import { HelpPopover } from "@/components/HelpPopover";
import { MODE_ICONS } from "@/components/SessionRowContent";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAgentCapabilities } from "@/hooks/useAgentCapabilities";
import { useChat } from "@/hooks/useChat";
import {
  effectivePermissionMode,
  type PermissionMode,
  permissionModes,
  permissionText,
  withPermissionMode,
} from "@/lib/composer-chips";
import { cn } from "@/lib/utils";

export function ChatPermissionSelect({
  config,
  onChange,
  disabled = false,
}: {
  config: ChatSettings;
  onChange: (config: ChatSettings) => void;
  disabled?: boolean;
}) {
  const capabilities = useAgentCapabilities(config.agent);
  const modes = permissionModes(capabilities);
  const supported = modes.length > 1;
  const effective = effectivePermissionMode(config);
  const mode = modes.includes(effective) ? effective : "default";
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-1">
        <span>Permissions</span>
        <HelpPopover label="Permissions">
          {!supported
            ? "This backend does not expose live permission modes. ACP approvals appear individually; ACPX uses Advanced launch options."
            : mode === "bypassPermissions"
              ? "Allows actions without permission prompts. Codex also runs without a sandbox. Workspace rules still apply."
              : "Ask in chat keeps approval prompts. Workspace edits allow changes within the agent’s workspace policy."}
        </HelpPopover>
      </div>
      <select
        data-testid="chat-permission-mode"
        aria-label="Agent permissions"
        disabled={disabled || !supported}
        value={mode}
        onChange={(event) =>
          onChange(withPermissionMode(config, event.target.value as PermissionMode))
        }
        className="min-h-8 w-full rounded-md border border-control-border bg-background px-3 text-base sm:text-sm disabled:opacity-50"
      >
        {modes.map((option) => (
          <option key={option} value={option}>
            {permissionText(option, capabilities).label}
          </option>
        ))}
      </select>
      <p data-testid="chat-permission-description" className="text-xs text-muted-foreground">
        {supported && permissionText(mode, capabilities).description}
        {supported && !modes.includes("plan") && " · "}
        {!modes.includes("plan") && `No Plan mode for ${agentLabel(config.agent)}`}
      </p>
    </div>
  );
}

export function ChatPermissionChip() {
  const { config, changePermissions, ready, thread, streaming } = useChat();
  const capabilities = useAgentCapabilities(config.agent, thread);
  const modes = permissionModes(capabilities);
  const live = capabilities?.livePermissions === true;
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const effective = effectivePermissionMode(config);
  const mode = modes.includes(effective) ? effective : "default";
  // New chats keep the default quiet; an open session always shows its mode so
  // the current permissions stay visible and changeable beside the composer.
  if (modes.length < 2 || (mode === "default" && !thread)) return null;
  const Icon = MODE_ICONS[mode];
  const label = permissionText(mode, capabilities).label;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="chat-permission-chip"
          data-mode={mode}
          aria-label={`Permissions: ${label}`}
          title={`Permissions: ${label}`}
          disabled={!ready || (streaming && !live)}
          className={cn(composerChip, mode === "bypassPermissions" && "text-warning")}
        >
          <Icon size={14} aria-hidden="true" />
          <span data-chip-label className="truncate">
            {label}
          </span>
          <ChevronDown
            data-chip-label
            size={12}
            aria-hidden="true"
            className="shrink-0 opacity-60"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        aria-label="Permissions"
        className="w-64 p-1.5"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          focusChipOption(list.current);
        }}
      >
        <div ref={list} role="menu" aria-label="Permissions" onKeyDown={onChipListKeyDown}>
          <p className={chipHeading}>Permissions</p>
          {modes.map((option) => (
            <button
              type="button"
              key={option}
              role="menuitemradio"
              data-chip-option
              aria-checked={option === mode}
              data-testid={`chat-permission-option-${option}`}
              onClick={() => {
                setOpen(false);
                void changePermissions(withPermissionMode(config, option));
              }}
              className={chipOption}
            >
              <span className="flex min-w-0 flex-1 flex-col py-1">
                <span className="truncate">{permissionText(option, capabilities).label}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {permissionText(option, capabilities).description}
                </span>
              </span>
              {option === mode && <Check size={14} aria-hidden="true" />}
            </button>
          ))}
          {!modes.includes("plan") && (
            <p className="px-2 pt-1 text-xs text-muted-foreground">
              No Plan mode for {agentLabel(config.agent)}
            </p>
          )}
          {live && (
            <p className="px-2 pt-1 text-xs text-muted-foreground">
              Loosening applies right away; stricter permissions apply to your next message.
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
