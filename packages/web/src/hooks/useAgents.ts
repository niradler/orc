import { enabledAgents } from "@orcai/core/coding-agents";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/client";
import type { WorkspacePreferences } from "@/lib/api-credentials";

export const WORKSPACE_PREFERENCES_KEY = ["workspace-preferences"] as const;
export const PROVIDER_SETTINGS_KEY = ["provider-settings"] as const;
// Settings events invalidate these immediately. Bound reuse during rapid tab switches.
const sharedPreferences = { staleTime: 5_000, refetchOnMount: true } as const;
export function useProviders() {
  return useQuery({
    queryKey: PROVIDER_SETTINGS_KEY,
    queryFn: api.settings.providers.get,
    ...sharedPreferences,
  });
}

export function useEnabledAgents(): string[] {
  const { data } = useQuery({
    queryKey: WORKSPACE_PREFERENCES_KEY,
    queryFn: api.settings.get,
    ...sharedPreferences,
  });
  return enabledAgents(data?.agents);
}

type ComposerPatch = Pick<WorkspacePreferences, "favorite_models" | "composer_profiles">;

export function useComposerPreferences() {
  const client = useQueryClient();
  const { data } = useQuery({
    queryKey: WORKSPACE_PREFERENCES_KEY,
    queryFn: api.settings.get,
    ...sharedPreferences,
  });
  const save = useMutation({
    scope: { id: "composer-preferences" },
    mutationFn: async (change: (current: WorkspacePreferences) => ComposerPatch) => {
      const current =
        client.getQueryData<WorkspacePreferences>(WORKSPACE_PREFERENCES_KEY) ??
        (await api.settings.get());
      return api.settings.save({
        ...change(current),
        composer_revision: current.composer_revision,
      });
    },
    onSuccess: (saved) => client.setQueryData(WORKSPACE_PREFERENCES_KEY, saved),
    onError: () => client.invalidateQueries({ queryKey: WORKSPACE_PREFERENCES_KEY }),
  });
  return {
    favorites: data?.favorite_models ?? [],
    profiles: data?.composer_profiles ?? [],
    save: save.mutate,
    error: save.error,
  };
}
