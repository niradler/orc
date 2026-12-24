import { queryOptions } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { api, type HostDirectoryListing } from "@/api/client";

export const FOLDER_FRESH_MS = 30_000;

export function folderQuery(host: string | null, path = "", filter = "", offset = 0) {
  return queryOptions({
    queryKey: ["terminals", "browse", host, path, filter, offset],
    queryFn: ({ signal }) =>
      api.terminals.browse(path || undefined, host, { filter, offset, signal }),
    staleTime: FOLDER_FRESH_MS,
    gcTime: 60_000,
    refetchOnMount: true,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

function initialSession(initial: string) {
  return {
    request: { path: initial } as { path: string; historyIndex?: number },
    history: { paths: [] as string[], index: -1 },
    lastGood: undefined as HostDirectoryListing | undefined,
    selected: null as string | null,
    filter: "",
    offset: 0,
    editingAddress: false,
    address: initial,
  };
}

export function useFolderPickerSession(initial = "") {
  const [state, setState] = useState(() => initialSession(initial));
  const reset = useCallback((path: string) => setState(initialSession(path)), []);
  return { state, setState, reset };
}

export type FolderPickerSession = ReturnType<typeof useFolderPickerSession>;
