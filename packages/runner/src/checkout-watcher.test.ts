import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchCheckoutTree } from "./checkout-watcher.js";

test("checkout subscriptions prune before descent and watch explicitly opened worktrees and refs", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orc-checkout-watch-")));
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
    for (const [index, path] of [root, nested, git, root].entries()) {
      const watcher = watchCheckoutTree(path, path === git);
      try {
        await once(watcher, "ready");
        const directories = watcher.getWatched();
        if (path === root) {
          for (const name of excluded) expect(directories[join(root, name)]).toBeUndefined();
        }
        if (path === git) {
          expect(directories[join(git, "objects")]).toBeUndefined();
          expect(directories[join(git, "logs")]).toBeUndefined();
        }
        const file = path === git ? join(refs, "main") : join(path, "src", `file-${index}.ts`);
        // Let the native watcher enter the event loop after the initial directory scan.
        const changed = once(watcher, "add", { signal: AbortSignal.timeout(3000) });
        await new Promise<void>((resolve) => setImmediate(resolve));
        await writeFile(file, "test");
        expect((await changed)[0]).toBe(file);
      } finally {
        await watcher.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);
