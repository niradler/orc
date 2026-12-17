import { PUSH_TOPICS, type PushDevice, type PushTopic } from "@orcai/core/push";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, BellOff, Send, Trash2, Volume2 } from "lucide-react";
import { useState } from "react";
import { api } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { useProjects } from "@/hooks/useProjects";
import {
  useDisablePush,
  useEnablePush,
  usePushDevices,
  useRemovePushDevice,
  useTestPush,
  useThisPushDevice,
  useUpdatePushTopics,
} from "@/hooks/usePush";
import {
  playNeedsYouSound,
  setNotificationPrefs,
  unlockNotificationSound,
  useNotificationPrefs,
} from "@/lib/notification-sound";
import { type PushSupport, pushSupport } from "@/lib/pwa";

const TOPIC_LABELS: Record<PushTopic, string> = {
  attention: "Human requests (approvals and questions from agents)",
  chat: "Chat replies and chat approvals",
  jobs: "Job results you asked to be notified about",
};

const UNSUPPORTED_REASONS: Record<Exclude<PushSupport, "supported">, string> = {
  insecure: "Push notifications need HTTPS. Open ORC through an https:// address to enable them.",
  "install-required":
    "On iPhone and iPad, add ORC to the Home Screen (Share → Add to Home Screen), then open it from there.",
  unsupported: "This browser does not support push notifications.",
};

function errorText(...errors: (Error | null)[]): string | undefined {
  return errors.find(Boolean)?.message;
}

function formatTime(timestamp: number | null): string {
  return timestamp ? new Date(timestamp).toLocaleString() : "never";
}

function TopicToggles({ device }: { device: PushDevice }) {
  const update = useUpdatePushTopics();
  const toggle = (topic: PushTopic, enabled: boolean) => {
    const topics = enabled
      ? [...device.topics, topic]
      : device.topics.filter((current) => current !== topic);
    update.mutate({ id: device.id, topics });
  };
  return (
    <fieldset className="space-y-0 sm:space-y-2" disabled={update.isPending}>
      <legend className="mb-1 text-sm font-medium">Notify this device about</legend>
      {PUSH_TOPICS.map((topic) => (
        <label
          key={topic}
          className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0 [@media(pointer:coarse)]:min-h-11"
        >
          <input
            type="checkbox"
            data-testid={`push-topic-${topic}`}
            checked={device.topics.includes(topic)}
            onChange={(event) => toggle(topic, event.target.checked)}
          />
          {TOPIC_LABELS[topic]}
        </label>
      ))}
    </fieldset>
  );
}

function ExternalSessions() {
  const [pending, setPending] = useState<boolean | null>(null);
  const client = useQueryClient();
  const preferences = useQuery({ queryKey: ["workspace-preferences"], queryFn: api.settings.get });
  const save = useMutation({
    mutationFn: (enabled: boolean) => api.settings.save({ notify_external_sessions: enabled }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["workspace-preferences"] }),
    onSettled: () => setPending(null),
  });
  return (
    <div className="mt-4">
      <div className="flex items-center gap-2">
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input
            type="checkbox"
            data-testid="notification-external"
            disabled={!preferences.data || save.isPending}
            checked={pending ?? preferences.data?.notify_external_sessions ?? false}
            onChange={(e) => {
              setPending(e.target.checked);
              save.mutate(e.target.checked);
            }}
          />
          Also notify for sessions started outside ORC
        </label>
        <HelpPopover label="External sessions" testId="notification-external-help">
          Applies to this workspace. By default only sessions started or resumed in ORC send alerts.
          External sessions remain visible in Sessions.
        </HelpPopover>
      </div>
      {(save.error || preferences.error) && (
        <p role="alert">{(save.error ?? preferences.error)?.message}</p>
      )}
    </div>
  );
}
function SoundSettings() {
  const prefs = useNotificationPrefs();
  const projects = useProjects({ status: "active" });
  const toggleProject = (id: string, muted: boolean) =>
    setNotificationPrefs({
      mutedProjects: muted
        ? [...prefs.mutedProjects, id]
        : prefs.mutedProjects.filter((current) => current !== id),
    });
  const preview = () => {
    unlockNotificationSound();
    window.setTimeout(() => playNeedsYouSound(prefs.volume), 50);
  };
  return (
    <div className="mt-6 space-y-3" data-testid="notification-sound-settings">
      <div className="flex items-center gap-1">
        <h3 className="text-sm font-medium">Sound</h3>
        <HelpPopover label="Sound" testId="notification-sound-help">
          Sound is off by default. Enable it to hear a short chime when work needs you. Completed
          work stays silent.
        </HelpPopover>
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0 [@media(pointer:coarse)]:min-h-11">
        <input
          type="checkbox"
          data-testid="notification-sound-enabled"
          checked={prefs.sound}
          onChange={(event) => setNotificationPrefs({ sound: event.target.checked })}
        />
        Play a sound for Needs-you notifications
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor="notification-volume" className="text-sm">
          Volume
        </label>
        <input
          id="notification-volume"
          type="range"
          min={0}
          max={100}
          step={5}
          data-testid="notification-sound-volume"
          disabled={!prefs.sound}
          value={Math.round(prefs.volume * 100)}
          onChange={(event) => setNotificationPrefs({ volume: Number(event.target.value) / 100 })}
          className="w-40 accent-primary"
        />
        <span className="w-10 text-sm tabular-nums text-outline">
          {Math.round(prefs.volume * 100)}%
        </span>
        <Button
          variant="outline"
          size="sm"
          data-testid="notification-sound-test"
          disabled={!prefs.sound || prefs.volume === 0}
          onClick={preview}
        >
          <Volume2 className="size-4" />
          Play test sound
        </Button>
      </div>
      {(projects.data?.length ?? 0) > 0 && (
        <fieldset className="space-y-0 sm:space-y-1.5" disabled={!prefs.sound}>
          <legend className="mb-1 text-sm font-medium">Mute projects</legend>
          {projects.data?.map((project) => (
            <label
              key={project.id}
              className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0 [@media(pointer:coarse)]:min-h-11"
            >
              <input
                type="checkbox"
                data-testid={`notification-mute-${project.id}`}
                checked={prefs.mutedProjects.includes(project.id)}
                onChange={(event) => toggleProject(project.id, event.target.checked)}
              />
              <span className="truncate">{project.name}</span>
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}

export function NotificationSettings() {
  const support = pushSupport();
  const thisDevice = useThisPushDevice();
  const devices = usePushDevices();
  const enable = useEnablePush();
  const disable = useDisablePush();
  const remove = useRemovePushDevice();
  const test = useTestPush();
  const current = thisDevice.data ?? null;
  const others = (devices.data ?? []).filter((device) => device.id !== current?.id);
  const error = errorText(enable.error, disable.error, remove.error, test.error);

  return (
    <section aria-labelledby="notifications-title">
      <div className="mb-2 flex items-center gap-1">
        <h2 id="notifications-title" className="text-base font-medium">
          Notifications
        </h2>
        <HelpPopover label="Notifications" testId="notifications-help">
          Choose alerts and sounds. Push stays quiet while ORC is focused.
        </HelpPopover>
      </div>
      <Separator className="mb-4" />
      {support !== "supported" ? (
        <p data-testid="push-unsupported" className="text-sm text-muted-foreground">
          {UNSUPPORTED_REASONS[support]}
        </p>
      ) : (
        <div className="space-y-4">
          {current ? (
            <>
              <TopicToggles device={current} />
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  data-testid="push-test"
                  disabled={test.isPending}
                  onClick={() => test.mutate(current.id)}
                >
                  <Send className="mr-2 size-4" />
                  {test.isPending ? "Sending…" : "Send test notification"}
                </Button>
                <Button
                  variant="outline"
                  data-testid="push-disable"
                  disabled={disable.isPending}
                  onClick={() => disable.mutate(current.id)}
                >
                  <BellOff className="mr-2 size-4" />
                  {disable.isPending ? "Turning off…" : "Turn off on this device"}
                </Button>
              </div>
            </>
          ) : (
            <Button
              data-testid="push-enable"
              disabled={enable.isPending || thisDevice.isLoading}
              onClick={() => enable.mutate()}
            >
              <Bell className="mr-2 size-4" />
              {enable.isPending ? "Enabling…" : "Enable notifications on this device"}
            </Button>
          )}
          {test.data && (
            <p role="status" className="text-sm text-muted-foreground">
              {test.data.sent
                ? "Test sent. Switch away from ORC to see it."
                : "Test not delivered."}
            </p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-error">
          {error}
        </p>
      )}
      <ExternalSessions />
      <SoundSettings />
      {others.length > 0 && (
        <div className="mt-6">
          <h3 className="mb-2 text-sm font-medium">Other devices</h3>
          <ul className="space-y-2" data-testid="push-devices">
            {others.map((device) => (
              <li key={device.id} className="flex items-center justify-between gap-2 text-sm">
                <span className="min-w-0">
                  <span className="block truncate">{device.label}</span>
                  <span className="block text-xs text-muted-foreground">
                    Last delivered {formatTime(device.last_success_at)}
                    {device.failure_count > 0 && ` · ${device.failure_count} failed`}
                  </span>
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${device.label}`}
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(device.id)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
