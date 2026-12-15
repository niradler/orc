import {
  PortProxySettingsSchema,
  type PortProxySettings as ProxySettings,
} from "@orcai/core/port-proxy";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, getApiUrl } from "@/api/client";
import { HelpPopover } from "@/components/HelpPopover";
import { TagInput } from "@/components/TagInput";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Draft = {
  enabled: boolean;
  dashboard_origin: string;
  hostname_template: string;
  allowed_ports: string[];
  max_ttl_minutes: string;
  max_forwards: string;
};

function draftFrom(settings: ProxySettings): Draft {
  return {
    enabled: settings.enabled,
    dashboard_origin:
      settings.dashboard_origin ?? new URL(getApiUrl() || location.origin, location.origin).origin,
    hostname_template: settings.hostname_template ?? "",
    allowed_ports: settings.allowed_ports.map(String),
    max_ttl_minutes: String(settings.max_ttl_minutes),
    max_forwards: String(settings.max_forwards),
  };
}

export function PortProxySettings({ active }: { active: boolean }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["port-proxy-settings"],
    queryFn: api.settings.portProxy.get,
    enabled: active,
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const save = useMutation({
    mutationFn: async () => {
      if (!values) throw new Error("Settings have not loaded.");
      const parsed = PortProxySettingsSchema.safeParse({
        ...values,
        dashboard_origin: values.dashboard_origin.trim() || undefined,
        hostname_template: values.hostname_template.trim() || undefined,
        allowed_ports: values.allowed_ports.map(Number),
        max_ttl_minutes: Number(values.max_ttl_minutes),
        max_forwards: Number(values.max_forwards),
      });
      if (!parsed.success)
        throw new Error(
          parsed.error.issues
            .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
            .join("; "),
        );
      if (
        parsed.data.enabled &&
        (!parsed.data.dashboard_origin || !parsed.data.allowed_ports.length)
      )
        throw new Error("Set a dashboard URL and at least one allowed port to enable forwarding.");
      return api.settings.portProxy.save(parsed.data);
    },
    onSuccess: async (saved) => {
      client.setQueryData(["port-proxy-settings"], saved);
      setDraft(null);
      await client.invalidateQueries({ queryKey: ["port-forwards"] });
    },
  });
  const values = draft ?? (query.data ? draftFrom(query.data) : null);
  function change(patch: Partial<Draft>): void {
    if (values) setDraft({ ...values, ...patch });
    save.reset();
  }
  const fields = [
    {
      key: "dashboard_origin",
      label: "Dashboard URL",
      placeholder: "https://orc.example.com",
      help: "The public URL you use to open ORC. Agents use it for dashboard links even when forwarding is off. HTTPS is required outside local development. No path, query or fragment.",
      inputMode: "url",
    },
    {
      key: "allowed_ports",
      label: "Allowed ports",
      placeholder: "Type a port and press Space",
      help: "Press Space after each port or paste a list separated by spaces or commas. Only listed ports from 1024 to 65535 can be forwarded. ORC's own listeners stay blocked.",
      inputMode: "text",
    },
    {
      key: "max_ttl_minutes",
      label: "Maximum lifetime (minutes)",
      help: "Forwards expire automatically. Choose 1–1440 minutes; each forward can use a shorter lifetime.",
      min: 1,
      max: 1440,
    },
    {
      key: "max_forwards",
      label: "Maximum active forwards",
      help: "Server-wide limit, from 1 to 256. Each session can have at most eight active forwards.",
      min: 1,
      max: 256,
    },
  ] as const;
  return (
    <form
      className="space-y-5"
      data-testid="port-proxy-settings"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      <div className="flex items-center gap-1">
        <h2 className="text-base font-medium">Port proxy</h2>
        <HelpPopover label="Port proxy settings" testId="port-proxy-settings-help">
          Expose local dev servers through authenticated ORC links. Start a forward from the session
          inspector's Ports section or MCP. Saving changed settings stops existing forwards
          immediately.
        </HelpPopover>
      </div>
      {query.error && (
        <p role="alert" className="text-sm text-error">
          {query.error.message}
        </p>
      )}
      {query.isPending && <p className="text-sm text-muted-foreground">Loading settings…</p>}
      {values && (
        <fieldset disabled={save.isPending} className="space-y-5">
          <label
            className="flex min-h-11 items-center gap-3 text-sm md:min-h-8"
            htmlFor="proxy-enabled"
          >
            <input
              id="proxy-enabled"
              data-testid="proxy-enabled"
              type="checkbox"
              className="size-4 accent-primary"
              checked={values.enabled}
              onChange={(event) => change({ enabled: event.target.checked })}
            />
            Enable port forwarding
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            {fields.map((field) => (
              <div key={field.key} className="space-y-2">
                <div className="flex items-center gap-1">
                  <Label htmlFor={`proxy-${field.key}`}>{field.label}</Label>
                  <HelpPopover label={field.label} testId={`proxy-${field.key}-help`}>
                    {field.help}
                  </HelpPopover>
                </div>
                {field.key === "allowed_ports" ? (
                  <TagInput
                    id="proxy-allowed_ports"
                    data-testid="proxy-allowed_ports"
                    aria-label={field.label}
                    placeholder={field.placeholder}
                    value={values.allowed_ports}
                    onChange={(allowed_ports) => change({ allowed_ports })}
                  />
                ) : (
                  <Input
                    id={`proxy-${field.key}`}
                    data-testid={`proxy-${field.key}`}
                    value={values[field.key]}
                    type={"min" in field ? "number" : "text"}
                    min={"min" in field ? field.min : undefined}
                    max={"max" in field ? field.max : undefined}
                    step={1}
                    placeholder={"placeholder" in field ? field.placeholder : undefined}
                    required={"min" in field || values.enabled}
                    className="min-h-11 text-base md:min-h-8 md:text-sm"
                    onChange={(event) => change({ [field.key]: event.target.value })}
                  />
                )}
              </div>
            ))}
          </div>
          <details className="border-t border-border pt-3" data-testid="proxy-hostname-options">
            <summary className="min-h-11 cursor-pointer text-sm md:min-h-8">
              Hostname routing <span className="text-xs text-muted-foreground">(optional)</span>
            </summary>
            <div className="mt-3 space-y-2">
              <div className="flex items-center gap-1">
                <Label htmlFor="proxy-hostname_template">Preview hostname</Label>
                <HelpPopover label="Preview hostname" testId="proxy-hostname-help">
                  Use one {"{id}"} placeholder, for example https://p-{"{id}"}.example.com. Requires
                  wildcard DNS, TLS and ingress to ORC. Leave blank for path routing only.
                </HelpPopover>
              </div>
              <Input
                id="proxy-hostname_template"
                data-testid="proxy-hostname_template"
                placeholder="https://p-{id}.example.com"
                value={values.hostname_template}
                className="min-h-11 text-base md:min-h-8 md:text-sm"
                onChange={(event) => change({ hostname_template: event.target.value })}
              />
            </div>
          </details>
          {draft && (
            <p className="text-sm text-warning" data-testid="proxy-save-warning">
              Saving changes stops all existing forwards.
            </p>
          )}
          {save.error && (
            <p role="alert" className="break-words text-sm text-error">
              {save.error.message}
            </p>
          )}
          {save.isSuccess && (
            <p role="status" className="text-sm text-muted-foreground" data-testid="proxy-saved">
              Saved. Changes are active.
            </p>
          )}
          <Button
            type="submit"
            data-testid="proxy-save"
            disabled={save.isPending || !draft}
            className="min-h-11 md:min-h-8"
          >
            {save.isPending ? "Saving…" : "Save proxy settings"}
          </Button>
        </fieldset>
      )}
    </form>
  );
}
