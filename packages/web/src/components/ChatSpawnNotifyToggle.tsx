import type { ChatSettings } from "@orcai/core/chat";
import { DEFAULT_SESSION_NOTIFY } from "@orcai/core/session-messages";
import { HelpPopover } from "@/components/HelpPopover";

export function ChatSpawnNotifyToggle({
  config,
  onChange,
  disabled = false,
}: {
  config: ChatSettings;
  onChange: (config: ChatSettings) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-center gap-1">
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-foreground"
          checked={config.spawnNotify ?? DEFAULT_SESSION_NOTIFY}
          disabled={disabled}
          data-testid="chat-spawn-notify"
          onChange={(event) => onChange({ ...config, spawnNotify: event.target.checked })}
        />
        Child sessions report back
      </label>
      <HelpPopover label="Child sessions report back" testId="chat-spawn-notify-help">
        When a session starts another one and gives it work, it gets the answer, or one note if the
        child ends, fails or needs you without answering. Turns you start in the child yourself are
        not sent. A session can still check a child's status when this is off.
      </HelpPopover>
    </div>
  );
}
