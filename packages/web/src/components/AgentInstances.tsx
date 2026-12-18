import { type AgentDefinition, AgentDefinitionSchema } from "@orcai/core/agent-instances";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, PackagePlus, Settings2, Upload } from "lucide-react";
import { useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { type AgentSetup, api } from "@/api/client";
import { AgentInstanceEditor } from "@/components/AgentInstanceEditor";
import { PackageRunDialog } from "@/components/PackageRunDialog";
import { Button } from "@/components/ui/button";
import { saveFile } from "@/lib/save-file";
import { useViewParam } from "@/lib/view-params";

export function AgentInstances({
  newProfile,
  clearProfile,
}: {
  newProfile: string | undefined;
  clearProfile: () => void;
}) {
  const location = useLocation();
  const [editing, setEditing] = useViewParam<string>("instanceSettings", "");
  const [expanded, setExpanded] = useState(Boolean(editing));
  const [install, setInstall] = useState<AgentSetup>();
  const [template, setTemplate] = useState<AgentDefinition>();
  const input = useRef<HTMLInputElement>(null);
  const inventory = useQuery({ queryKey: ["agent-instances"], queryFn: api.agentInstances.list });
  const instances = inventory.data?.instances ?? [];
  const previous = instances.find((item) => item.id === editing);
  const profile = newProfile ?? template?.profile ?? previous?.profile;
  const download = useMutation({
    mutationFn: api.agentInstances.export,
    onSuccess: (definition) => {
      saveFile(
        new Blob([JSON.stringify(definition, null, 2)], { type: "application/json" }),
        `${definition.id}.instance.json`,
      );
    },
  });
  const loadTemplate = useMutation({
    mutationFn: async (file: File) => {
      if (file.size > 65536) throw new Error("Choose a definition smaller than 64 KB.");
      let raw: unknown;
      try {
        raw = JSON.parse(await file.text());
      } catch {
        throw new Error("Choose a readable instance JSON file.");
      }
      const data = AgentDefinitionSchema.safeParse(raw);
      if (!data.success)
        throw new Error("Invalid instance definition. Choose an exported instance JSON file.");
      // A portable definition cannot grant local access or select a provider.
      return {
        ...data.data,
        allowedPeers: [],
        settings: {
          ...data.data.settings,
          permissionMode: "default" as const,
          providerId: null,
          model: "",
        },
      };
    },
    onSuccess: setTemplate,
  });
  const error = inventory.error ?? download.error ?? loadTemplate.error;
  return (
    <>
      <div className="text-sm">
        <div className="flex items-center gap-1 border-b border-outline-variant">
          <Button
            variant="ghost"
            size="sm"
            data-testid="instances-toggle"
            aria-expanded={expanded}
            aria-controls="instance-list"
            onClick={() => setExpanded(!expanded)}
          >
            <ChevronRight aria-hidden className={expanded ? "rotate-90" : ""} />
            Persistent agents <span className="text-muted-foreground">{instances.length}</span>
          </Button>
          <div className="ml-auto">
            <input
              hidden
              ref={input}
              type="file"
              accept=".json,application/json"
              data-testid="instance-import-file"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) loadTemplate.mutate(file);
                e.target.value = "";
              }}
            />
            <Button
              size="sm"
              variant="ghost"
              data-testid="instance-import"
              disabled={loadTemplate.isPending}
              aria-label="Import persistent agent"
              onClick={() => input.current?.click()}
            >
              <Upload />
              <span className="hidden sm:inline">Import</span>
            </Button>
          </div>
        </div>
        {error && (
          <p role="alert" className="py-1 text-error">
            {error.message}
          </p>
        )}
        {inventory.data?.invalid.map((id) => (
          <p key={id} role="alert" className="break-all py-1 text-error">
            {id} is unavailable. Check its definition and installed profile.
          </p>
        ))}
        {inventory.data && editing && !previous && (
          <p role="alert" className="py-1 text-error">
            Agent unavailable.{" "}
            <Button size="sm" variant="ghost" onClick={() => setEditing("", { replace: true })}>
              Dismiss
            </Button>
          </p>
        )}
        <div id="instance-list" hidden={!expanded}>
          {instances.map((instance) => {
            const { id } = instance;
            const folder = inventory.data?.folders[id];
            const params = new URLSearchParams({
              assistant: "1",
              project: new URLSearchParams(location.search).get("project") ?? "all",
            });
            if (id !== "assistant") params.set("agentInstance", id);
            const channelSessions = inventory.data?.channelSessions[id] ?? [];
            return (
              <div key={id} className="border-b border-outline-variant">
                <div
                  data-testid="instance-row"
                  data-instance-id={id}
                  className="flex items-center gap-1 py-1"
                >
                  <Link
                    data-testid="instance-open"
                    className="flex min-h-11 min-w-0 flex-1 flex-col justify-center rounded-md px-2 hover:bg-surface"
                    to={`/chat?${params}`}
                    state={{ chatSource: location.pathname + location.search }}
                  >
                    <span className="truncate font-medium">{id}</span>
                    <span className="truncate text-xs text-muted-foreground">
                      {instance.profile} · {instance.settings.model || "Provider default"}
                    </span>
                  </Link>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Edit ${id}`}
                    data-testid="instance-edit"
                    onClick={() => setEditing(id)}
                  >
                    <Settings2 />
                  </Button>
                  {folder && (
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`Install package for ${id}`}
                      data-testid="instance-install"
                      onClick={() =>
                        setInstall({
                          name: id,
                          packages: [],
                          backend: "codex",
                          tool: "apm",
                          cwd: folder,
                          host: null,
                          prompt: "",
                          operation: "install",
                        })
                      }
                    >
                      <PackagePlus />
                    </Button>
                  )}
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`Export ${id}`}
                    data-testid="instance-export"
                    disabled={download.isPending}
                    onClick={() => download.mutate(id)}
                  >
                    <Download />
                  </Button>
                </div>
                {channelSessions.map((session) => (
                  <Link
                    key={session.id}
                    data-testid="instance-channel-session"
                    className="flex min-h-9 items-center gap-2 rounded-md py-1 pr-2 pl-6 text-xs hover:bg-surface"
                    to={`/chat?sessionLive=${encodeURIComponent(session.id)}`}
                    state={{ chatSource: location.pathname + location.search }}
                  >
                    <span className="truncate">{session.title}</span>
                    <span className="ml-auto shrink-0 text-muted-foreground">
                      {session.platform} · {session.status}
                    </span>
                  </Link>
                ))}
              </div>
            );
          })}
        </div>
      </div>
      {install && <PackageRunDialog initial={install} onClose={() => setInstall(undefined)} />}
      {profile && (
        <AgentInstanceEditor
          key={newProfile ?? template?.id ?? editing}
          profile={profile}
          {...(previous && !newProfile && !template ? { previous } : {})}
          {...(template ? { template } : {})}
          instances={instances}
          onClose={() => {
            clearProfile();
            setTemplate(undefined);
            if (editing) setEditing("", { replace: true });
          }}
          onSaved={() => setExpanded(true)}
        />
      )}
    </>
  );
}
