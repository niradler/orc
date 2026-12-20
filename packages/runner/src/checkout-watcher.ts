import { relative, sep } from "node:path";
import chokidar from "chokidar";

const excluded = new Set(["node_modules", ".cache", "dist", ".next"]);

// Native recursive fs.watch walks the entire tree synchronously in Bun. Prune
// before descent, relative to this root so an opened worktree is still watched.
export function watchCheckoutTree(root: string, gitDirectory: boolean) {
  return chokidar.watch(root, {
    backend: "native",
    persistent: false,
    ignoreInitial: true,
    followSymlinks: false,
    ignored: (path) => {
      const parts = relative(root, path).split(sep);
      if (gitDirectory)
        return parts[0] === "objects" || parts[0] === "logs" || path.endsWith(".lock");
      // Git discovery subscribes to the metadata directories separately.
      return parts.some(
        (part, index) =>
          part === ".git" ||
          excluded.has(part) ||
          (part === "worktrees" && [".orc", ".claude"].includes(parts[index - 1] ?? "")),
      );
    },
  });
}
