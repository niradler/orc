/**
 * Open file tabs, following VS Code: a single click opens a file in the one
 * preview tab, which the next single click replaces; a double click or an edit
 * pins it as a permanent tab.
 */
export type FileTabs = { open: string[]; preview: string | null };

export function openFileTab(tabs: FileTabs, path: string, pinned = false): FileTabs {
  if (tabs.open.includes(path)) return pinned ? pinFileTab(tabs, path) : tabs;
  if (pinned) return { open: [...tabs.open, path], preview: tabs.preview };
  const index = tabs.preview === null ? -1 : tabs.open.indexOf(tabs.preview);
  if (index === -1) return { open: [...tabs.open, path], preview: path };
  const open = [...tabs.open];
  open[index] = path;
  return { open, preview: path };
}

export function pinFileTab(tabs: FileTabs, path: string): FileTabs {
  return tabs.preview === path ? { ...tabs, preview: null } : tabs;
}

export function closeFileTab(tabs: FileTabs, path: string): FileTabs {
  return {
    open: tabs.open.filter((item) => item !== path),
    preview: tabs.preview === path ? null : tabs.preview,
  };
}
