import { type AgentDefinition, AgentDefinitionSchema } from "@orc/core/agent-instances";
import { AgentInstanceIdSchema, AssistantSettingsSchema } from "@orc/core/chat";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "@/api/client";
import { AgentSettingsFields } from "@/components/AssistantSettingsForm";
import { FormDialog } from "@/components/FormDialog";
import { HelpPopover } from "@/components/HelpPopover";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type EditorProps = {
  profile: string;
  previous?: AgentDefinition;
  template?: AgentDefinition;
  instances: AgentDefinition[];
  onClose: () => void;
  onSaved: () => void;
};

function toggle<T extends string>(values: T[], value: T): T[] {
  return values.includes(value) ? values.filter((id) => id !== value) : [...values, value];
}

export function AgentInstanceEditor({
  profile,
  previous,
  template,
  instances,
  onClose,
  onSaved,
}: EditorProps) {
  const cache = useQueryClient();
  const [original] = useState<AgentDefinition>(
    () =>
      previous ??
      template ?? {
        version: 1,
        id: "",
        profile,
        settings: AssistantSettingsSchema.parse({}),
        allowedPeers: [],
        routines: [],
        rules: [],
      },
  );
  const [draft, setDraft] = useState(original);
  const dirty = JSON.stringify(draft) !== JSON.stringify(original);
  const save = useMutation({ mutationFn: api.agentInstances.save });
  const peers = Array.from(new Set([...instances.map((i) => i.id), ...draft.allowedPeers])).filter(
    (id) => id !== draft.id,
  );
  const idError = !AgentInstanceIdSchema.safeParse(draft.id).success
    ? "Use a lowercase letter first, then lowercase letters, digits or hyphens. Avoid reserved names."
    : !previous && (draft.id === "assistant" || instances.some((i) => i.id === draft.id))
      ? "This ID is already in use. Choose another."
      : null;
  const parsed = AgentDefinitionSchema.safeParse(draft);
  return (
    <FormDialog open testId="instance-editor" dirty={dirty} busy={save.isPending} onClose={onClose}>
      {(requestClose, closeAfterSave) => (
        <>
          <DialogHeader>
            <DialogTitle>
              {previous ? `Edit ${previous.id}` : "Create persistent agent"}
            </DialogTitle>
            <DialogDescription className="break-all">Profile · {profile}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!parsed.success || idError || save.isPending) return;
              save.mutate(
                { definition: parsed.data, ...(previous ? { previous: original } : {}) },
                {
                  onSuccess: () => {
                    void cache.invalidateQueries({ queryKey: ["agent-instances"] });
                    if (draft.id === "assistant")
                      void cache.invalidateQueries({ queryKey: ["assistant-settings"] });
                    closeAfterSave();
                    onSaved();
                  },
                },
              );
            }}
          >
            <div className="work-form-body grid gap-6 md:grid-cols-2">
              <div className="min-w-0 space-y-4">
                {!previous && (
                  <div>
                    <div className="flex items-center gap-1">
                      <Label htmlFor="instance-id">Instance ID</Label>
                      <HelpPopover label="Instance ID" testId="instance-id-help">
                        This permanent ID names a separate conversation, private notes and routines.
                        Use agent: followed by this ID to address it.
                      </HelpPopover>
                    </div>
                    <Input
                      autoComplete="off"
                      id="instance-id"
                      data-testid="instance-id"
                      value={draft.id}
                      onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                      required
                      maxLength={48}
                      placeholder="e.g. release-reviewer"
                    />
                    {draft.id && idError && (
                      <p className="mt-1 text-sm text-error" role="alert">
                        {idError}
                      </p>
                    )}
                  </div>
                )}
                <fieldset>
                  <legend className="flex items-center gap-1 text-sm font-medium">
                    Routine presets
                    <HelpPopover label="Routine presets" testId="instance-routines-help">
                      Selected routines are set up once. Change schedules and pause existing
                      routines in Jobs. Clearing a preset leaves existing jobs unchanged.
                    </HelpPopover>
                  </legend>
                  {(["morning-brief", "memory-digest"] as const).map((routine) => (
                    <label
                      key={routine}
                      className="flex min-h-11 items-center gap-2 text-sm md:min-h-8"
                    >
                      <input
                        type="checkbox"
                        data-testid={`instance-${routine}`}
                        checked={draft.routines.includes(routine)}
                        onChange={() =>
                          setDraft({ ...draft, routines: toggle(draft.routines, routine) })
                        }
                      />
                      {routine === "morning-brief" ? "Morning brief" : "Memory digest"}
                    </label>
                  ))}
                </fieldset>
                <details>
                  <summary className="cursor-pointer py-2 text-sm font-medium">
                    Approval presets · {draft.rules.length}
                  </summary>
                  <p className="py-1 text-xs text-muted-foreground">
                    Rules apply once. Manage active approvals in Rules. Codex requires the default
                    permission mode to ask before ORC calls.
                  </p>
                  {AgentDefinitionSchema.shape.rules.removeDefault().element.options.map((rule) => (
                    <label
                      key={rule}
                      className="flex min-h-11 items-center gap-2 text-sm md:min-h-8"
                    >
                      <input
                        type="checkbox"
                        data-testid={`instance-${rule}`}
                        checked={draft.rules.includes(rule)}
                        onChange={() => setDraft({ ...draft, rules: toggle(draft.rules, rule) })}
                      />
                      {
                        {
                          "assistant-approve-delete": "Deletion",
                          "assistant-approve-channel-send": "Channel sends",
                          "assistant-approve-bypass-worker": "Workers with bypass permissions",
                          "assistant-approve-skill-write": "Skill and agent changes",
                          "assistant-approve-codex": "High-risk ORC calls from Codex",
                        }[rule]
                      }
                    </label>
                  ))}
                </details>
                <fieldset>
                  <legend className="flex items-center gap-1 text-sm font-medium">
                    Agents allowed to wake this instance
                    <HelpPopover label="Peer permissions" testId="instance-peers-help">
                      Allow the selected agents to start a turn here through session_send. Grant
                      access only to trusted agents.
                    </HelpPopover>
                  </legend>
                  {peers.length === 0 && (
                    <p className="text-sm text-muted-foreground">No other agents available.</p>
                  )}
                  {peers.map((id) => (
                    <label
                      key={id}
                      className="flex min-h-11 items-center gap-2 break-all text-sm md:min-h-8"
                    >
                      <input
                        type="checkbox"
                        data-testid={`instance-peer-${id}`}
                        checked={draft.allowedPeers.includes(id)}
                        onChange={() =>
                          setDraft({ ...draft, allowedPeers: toggle(draft.allowedPeers, id) })
                        }
                      />
                      {id}
                      {!instances.some((i) => i.id === id) && " (unavailable)"}
                    </label>
                  ))}
                </fieldset>
              </div>
              <div className="min-w-0 space-y-3">
                <AgentSettingsFields
                  settings={draft.settings}
                  setDraft={(settings) => setDraft({ ...draft, settings })}
                />
                {draft.settings.permissionMode === "bypassPermissions" && (
                  <p className="text-sm text-error">
                    Bypass permissions can allow an unsandboxed shell.
                  </p>
                )}
              </div>
              {save.error && (
                <p className="text-sm text-error md:col-span-2" role="alert">
                  {save.error.message}
                </p>
              )}
              {!parsed.success && !idError && (
                <p className="text-sm text-error md:col-span-2" role="alert">
                  {parsed.error.issues[0]?.message}
                </p>
              )}
            </div>
            <DialogFooter className="work-form-footer flex-row justify-end">
              <Button
                type="button"
                variant="ghost"
                disabled={save.isPending}
                onClick={requestClose}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                data-testid="instance-save"
                disabled={save.isPending || !parsed.success || !!idError || (!!previous && !dirty)}
              >
                {save.isPending ? "Saving…" : previous ? "Save changes" : "Create agent"}
              </Button>
            </DialogFooter>
          </form>
        </>
      )}
    </FormDialog>
  );
}
