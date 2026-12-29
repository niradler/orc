import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchCheckoutTree } from "./checkout-watcher.js";

test("checkout subscriptions prune before descent and watch explicitly opened worktrees and refs", async () => {
  const root = mkdtempSync(join(tmpdir(), "orc-checkout-watch-"));
  const nested = join(root, ".orc", "worktrees", "feature");
  const git = join(root, ".git");
  const refs = join(git, "refs", "remotes", "origin");
  const excluded = [
    "node_modules",
    ".next",
    ".cache",
    "dist",
    ".claude/worktrees",
    ".orc/worktrees",
    ".git",
  ];
  try {
    for (const dir of [
      ...excluded.map((name) => join(root, name, "deep")),
      join(nested, "src"),
      join(git, "objects"),
      join(git, "logs"),
      refs,
      join(root, "src"),
    ])
      mkdirSync(dir, { recursive: true });
    const signal = AbortSignal.timeout(12_000);
    for (const [index, path] of [root, nested, git, root].entries()) {
      const watcher = watchCheckoutTree(path, path === git);
      try {
        await once(watcher, "ready", { signal });
        // Chokidar reports scan completion before Bun finishes registering
        // macOS native watches. Let the registration turn and debounce window
        // finish before testing a single write to the subscribed tree.
        if (process.platform === "darwin") {
          await new Promise<void>((resolve) => setImmediate(resolve));
          await Bun.sleep(100);
        }
        const directories = watcher.getWatched();
        if (path === root) {
          for (const name of excluded) expect(directories[join(root, name)]).toBeUndefined();
        }
        if (path === git) {
          expect(directories[join(git, "objects")]).toBeUndefined();
          expect(directories[join(git, "logs")]).toBeUndefined();
        }
        const file = path === git ? join(refs, "main") : join(path, "src", `file-${index}.ts`);
        const changed = once(watcher, "all", { signal });
        writeFileSync(file, "test");
        expect((await changed)[1]).toBe(file);
      } finally {
        await watcher.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
