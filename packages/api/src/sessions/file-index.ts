import { sep } from "node:path";
import { type HostFileInfo, type HostRuntime, LIST_FILES_LIMIT } from "@orcai/core/exec-host";

export class FileIndex {
  private readonly roots = new Map<string, Map<string, HostFileInfo>>();

  async list(
    runtime: HostRuntime,
    root: string,
    changed?: ReadonlySet<string>,
    maxFiles = LIST_FILES_LIMIT,
  ): Promise<HostFileInfo[]> {
    let files = this.roots.get(root);
    if (!files || !changed || runtime.host.kind !== "local" || changed.has(root)) {
      files = new Map((await runtime.listFiles(root, maxFiles)).map((file) => [file.path, file]));
      this.roots.set(root, files);
      return [...files.values()];
    }
    const prefix = root.endsWith(sep) ? root : root + sep;
    for (const path of changed) {
      if (!path.startsWith(prefix)) continue;
      const file = await runtime.stat(path);
      if (file) {
        files.set(path, file);
        continue;
      }
      files.delete(path);
      const below = path + sep;
      for (const key of files.keys()) if (key.startsWith(below)) files.delete(key);
      if (await runtime.isDirectory(path))
        for (const entry of await runtime.listFiles(path, Math.max(0, maxFiles - files.size)))
          files.set(entry.path, entry);
    }
    return [...files.values()];
  }
}
