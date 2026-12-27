import type { ChatSettings } from "@orcai/core/chat";
import { agentLabel } from "@orcai/core/coding-agents";
import type { AgentCapabilities } from "@orcai/core/types";
import { Check } from "lucide-react";
import { chipOption, onChipListKeyDown } from "@/components/ComposerChip";
import { HelpPopover } from "@/components/HelpPopover";
import { MODE_ICONS } from "@/components/SessionRowContent";
import { useAgentCapabilities } from "@/hooks/useAgentCapabilities";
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

function PermissionIcon({ mode }: { mode: PermissionMode }) {
  const Icon = MODE_ICONS[mode];
  return <Icon size={15} aria-hidden className="shrink-0" />;
}
export function permissionMenu(
  config: ChatSettings,
  capabilities: AgentCapabilities | undefined,
  streaming: boolean,
  changePermissions: (config: ChatSettings) => unknown,
) {
  const modes = permissionModes(capabilities);
  const effective = effectivePermissionMode(config);
  if (modes.length < 2)
    return !capabilities && effective === "bypassPermissions"
      ? { mode: effective, label: permissionText(effective, capabilities).label }
      : undefined;
  const live = capabilities?.livePermissions === true;
  const mode = modes.includes(effective) ? effective : "default";
  return {
    mode,
    label: permissionText(mode, capabilities).label,
    render: (close: () => void) => (
      <div role="menu" aria-label="Permissions" onKeyDown={onChipListKeyDown}>
        {modes.map((option) => (
          <button
            type="button"
            key={option}
            role="menuitemradio"
            data-chip-option
            aria-checked={option === mode}
            data-testid={`chat-permission-option-${option}`}
            onClick={() => {
              close();
              void changePermissions(withPermissionMode(config, option));
            }}
            disabled={streaming && !live}
            className={cn(chipOption, option === "bypassPermissions" && "text-warning")}
          >
            <PermissionIcon mode={option} />
            <span className="flex min-w-0 flex-1 flex-col py-1">
              <span className="truncate">{permissionText(option, capabilities).label}</span>
              <span className="text-xs text-muted-foreground">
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
      </div>
    ),
  };
}
