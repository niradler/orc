import { relative, sep } from "node:path";
import chokidar from "chokidar";

const excluded = new Set(["node_modules", ".cache", "dist", ".next"]);

// Match relative to the subscribed root so explicitly opened worktrees still work.
export function ignoreCheckoutPath(parts: string[], gitDirectory: boolean): boolean {
  if (gitDirectory)
    return parts[0] === "objects" || parts[0] === "logs" || !!parts.at(-1)?.endsWith(".lock");
  return parts.some(
    (part, index) =>
      part === ".git" ||
      excluded.has(part) ||
      (part === "worktrees" && [".orc", ".claude"].includes(parts[index - 1] ?? "")),
  );
}

export function watchCheckoutTree(root: string, gitDirectory: boolean) {
  return chokidar.watch(root, {
    backend: "native",
    persistent: false,
    ignoreInitial: true,
    followSymlinks: false,
    ignored: (path) => ignoreCheckoutPath(relative(root, path).split(sep), gitDirectory),
  });
}
