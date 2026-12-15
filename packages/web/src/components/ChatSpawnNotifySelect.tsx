import type { ChatSettings } from "@orcai/core/chat";
import { DEFAULT_SESSION_NOTIFY } from "@orcai/core/session-messages";
import { HelpPopover } from "@/components/HelpPopover";

/**
 * What a session forwards from the sessions it starts. `auto` reports lifecycle
 * events always but replies only for turns this session started.
 */
export function ChatSpawnNotifySelect({
  config,
  onChange,
  disabled = false,
}: {
  config: ChatSettings;
  onChange: (config: ChatSettings) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-1">
        <span>Child sessions report</span>
        <HelpPopover label="Child sessions report" testId="chat-spawn-notify-help">
          What sessions started from this one forward back. Auto sends lifecycle cards always and
          replies only for turns this session started, so a human-facing child never floods it.
        </HelpPopover>
      </div>
      <select
        data-testid="chat-spawn-notify"
        aria-label="Child sessions report"
        disabled={disabled}
        value={config.spawnNotify ?? DEFAULT_SESSION_NOTIFY}
        onChange={(event) =>
          onChange({
            ...config,
            spawnNotify: event.target.value as ChatSettings["spawnNotify"],
          })
        }
        className="min-h-8 w-full rounded-md border border-control-border bg-background px-3 text-base sm:text-sm disabled:opacity-50"
      >
        <option value="auto">Auto: lifecycle cards, plus replies for my turns</option>
        <option value="all">All: every reply and lifecycle event</option>
        <option value="final">Final: one compact report when the child ends</option>
        <option value="none">None: forward nothing</option>
      </select>
    </div>
  );
}
