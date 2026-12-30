import { existsSync, statSync, watch } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { getUserAgentsDir } from "@orcai/core/agent-service";
import { type ChangeResource, changes } from "@orcai/core/changes";
import { globalConfigPath, resetConfig } from "@orcai/core/config";
import { type ExecHost, hostExec } from "@orcai/core/exec-host";
import { getUserFlowsDir, reloadFlows } from "@orcai/core/flow-service";
import { userHome } from "@orcai/core/home";
import { createLogger } from "@orcai/core/logger";
import { getPackagesDir } from "@orcai/core/package-service";
import { getBuiltinSkillsDir, getUserSkillsDir, reloadCache } from "@orcai/core/skill-service";
import { getDb } from "@orcai/db/client";
import { ignoreCheckoutPath, watchCheckoutTree } from "@orcai/runner/checkout-watcher";
import { watchRemotePaths } from "./host-watch.js";

const WATCH_SETTLE_MS = 100;
const logger = createLogger("api:realtime");
/**
 * A working folder is watched shallowly until Git confirms it belongs to a work tree; only the
 * work tree and its Git folders are watched recursively. On platforms without native
 * subtree watches, registering a recursive watch can block the API during traversal.
 */
interface WatchedCheckout {
  host: ExecHost;
  cwd: string;
  recursive: boolean;
  gitDirectory?: boolean;
  discovery?: Promise<void>;
}
const checkouts = new Map<string, WatchedCheckout>();
const active = new Map<string, () => void>();
const rechecks = new Map<string, ReturnType<typeof setTimeout>[]>();
let clients = 0;
let generation = 0;

function checkoutKey(host: ExecHost, path: string): string {
  if (host.kind === "ssh") return `checkout:${host.alias}:${path}`;
  const local = resolve(path);
  return `checkout:local:${process.platform === "win32" ? local.toLowerCase() : local}`;
}

export function watchResourcePath(
  path: string,
  onChange: (paths: string[]) => void,
  recursive = true,
  checkout?: "tree" | "git",
): () => void {
  const target = resolve(path);
  let watcher: ReturnType<typeof watch> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let registration: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let pending: string[] = [];
  const notify = (): void => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      const paths = pending;
      pending = [];
      if (!existsSync(target)) attach();
      onChange(paths);
    }, WATCH_SETTLE_MS);
    timer.unref();
  };
  // Bun may rebuild the native event stream for a batch of registrations.
  // Start the debounce after the registration turn, even if it took >100 ms.
  const handoff = () => {
    attach();
    setImmediate(() => {
      if (!closed) notify();
    });
  };
  const recover = (): void => {
    clearTimeout(registration);
    watcher?.close();
    watcher = undefined;
    clearTimeout(retry);
    if (closed) return;
    retry = setTimeout(() => {
      attach();
    }, 1000);
    retry.unref();
  };
  const attach = (): void => {
    clearTimeout(registration);
    watcher?.close();
    if (closed) return;
    let root = target;
    while (!existsSync(root) && dirname(root) !== root) root = dirname(root);
    const exact = root === target;
    const directory = statSync(root, { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (!directory) root = dirname(root);
    try {
      const current = watch(
        root,
        { recursive: exact && directory && recursive, persistent: false },
        async (event, name) => {
          if (closed || current !== watcher) return;
          const changed = name ? resolve(root, String(name)) : root;
          const inside = relative(target, changed);
          const parent = relative(changed, target);
          if (inside.startsWith("..") && parent.startsWith("..")) return;
          const parts = inside.replace(/\\/g, "/").split("/");
          if (checkout) {
            if (ignoreCheckoutPath(parts, checkout === "git")) return;
          } else if (
            parts.some((part) => ["node_modules", ".cache", "dist", ".next"].includes(part)) ||
            (parts.includes(".git") &&
              (parts.includes("objects") ||
                parts.includes("logs") ||
                parts.at(-1)?.endsWith(".lock")))
          )
            return;
          // Windows reports descendant writes as changes to ancestor directories
          // even on shallow watches. Keep rename events for directory creation/removal.
          if ((checkout || !recursive) && name && event === "change") {
            const stats = await lstat(changed).catch(() => undefined);
            if (closed || current !== watcher || stats?.isDirectory()) return;
          }
          pending.push(parts.join("/"));
          // Arm the new watch before the debounce window. A subscriber may
          // immediately write to the discovered directory from onChange.
          if (!exact) handoff();
          else notify();
        },
      );
      watcher = current;
      // Check same-turn creation before yielding to native events. If the path
      // is still absent, check once more for changes during native startup.
      if (!exact) {
        queueMicrotask(() => {
          if (closed || watcher !== current) return;
          if (existsSync(target)) return handoff();
          registration = setTimeout(() => {
            if (!closed && watcher === current && existsSync(target)) handoff();
          }, WATCH_SETTLE_MS);
          registration.unref();
        });
      }
      watcher.on("error", (error) => {
        if (current !== watcher) return;
        logger.error("Resource watcher failed", error);
        recover();
      });
      if (retry) {
        retry = undefined;
        notify();
      }
    } catch (error) {
      logger.error("Cannot watch resource", error);
      recover();
    }
  };
  attach();
  return () => {
    closed = true;
    clearTimeout(registration);
    clearTimeout(timer);
    clearTimeout(retry);
    watcher?.close();
  };
}

export function scheduleGithubRechecks(
  key: string,
  delays: number[] = [180_000, 360_000, 540_000],
): void {
  for (const timer of rechecks.get(key) ?? []) clearTimeout(timer);
  rechecks.set(
    key,
    delays.map((delay, index) => {
      const timer = setTimeout(() => {
        if (index === delays.length - 1) rechecks.delete(key);
        changes.publish("github");
      }, delay);
      timer.unref();
      return timer;
    }),
  );
}

function startCheckout(key: string, checkout: WatchedCheckout): Promise<void> | undefined {
  if (active.has(key)) return;
  const notify = (): void => changes.publish("git", "files");
  if (checkout.host.kind === "ssh") {
    active.set(key, watchRemotePaths(checkout.host, [checkout.cwd], notify));
    return;
  }
  if (!checkout.recursive) {
    active.set(key, watchResourcePath(checkout.cwd, notify, false));
    return;
  }
  const recheck = (path: string): boolean =>
    !!checkout.gitDirectory && /(^|\/)refs\/remotes\//.test(path);
  // Windows and macOS watch the whole subtree with one handle. Scanning every directory
  // here can block the event loop for seconds even when registration is async.
  if (process.platform === "win32" || process.platform === "darwin") {
    const stop = watchResourcePath(
      checkout.cwd,
      (paths) => {
        notify();
        if (paths.some(recheck)) scheduleGithubRechecks(key);
      },
      true,
      checkout.gitDirectory ? "git" : "tree",
    );
    active.set(key, stop);
    // Native watches have no ready event. Reconcile edits during startup
    // after the batch has had one debounce window to register.
    return new Promise<void>((resolve) => {
      setImmediate(() => {
        setTimeout(() => {
          if (active.get(key) === stop && !checkout.gitDirectory) notify();
          resolve();
        }, WATCH_SETTLE_MS);
      });
    });
  }
  const watcher = watchCheckoutTree(checkout.cwd, !!checkout.gitDirectory);
  const ready = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = (): void => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      notify();
    }, WATCH_SETTLE_MS);
    timer.unref();
  };
  // Reconcile edits made during the asynchronous initial scan.
  watcher.once("ready", () => {
    notify();
    ready.resolve();
  });
  watcher.on("all", (_event, path) => {
    refresh();
    if (recheck(relative(checkout.cwd, path))) scheduleGithubRechecks(key);
  });
  watcher.on("error", (error) => {
    logger.error("Checkout watcher failed", error);
    ready.resolve();
  });
  active.set(key, () => {
    ready.resolve();
    clearTimeout(timer);
    watcher.close().catch((error) => logger.error("Cannot close checkout watcher", error));
  });
  return ready.promise;
}

export function observeCheckout(host: ExecHost, cwd: string): Promise<void> {
  const key = checkoutKey(host, cwd);
  if (!checkouts.has(key)) {
    if (checkouts.size >= 128) {
      logger.warn("Checkout watcher capacity reached; reconnect to renew subscriptions");
      return Promise.resolve();
    }
    const pending: WatchedCheckout = { host, cwd, recursive: false };
    checkouts.set(key, pending);
    const currentGeneration = generation;
    pending.discovery = hostExec(
      host,
      [
        "git",
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      ],
      { cwd, timeoutMs: 5000 },
    )
      .then(async (result) => {
        if (generation !== currentGeneration) return;
        if (result.code !== 0) return;
        const scans: Promise<void>[] = [];
        for (const [index, path] of result.stdout.trim().split(/\r?\n/).entries()) {
          if (!path) continue;
          const relatedKey = checkoutKey(host, path);
          if (checkouts.get(relatedKey)?.recursive) continue;
          const checkout = { host, cwd: path, recursive: true, gitDirectory: index > 0 };
          checkouts.set(relatedKey, checkout);
          active.get(relatedKey)?.();
          active.delete(relatedKey);
          if (clients) {
            const scan = startCheckout(relatedKey, checkout);
            if (scan) scans.push(scan);
          }
        }
        await Promise.all(scans);
      })
      .catch((error) => logger.error("Cannot watch repository metadata", error));
  }
  const checkout = checkouts.get(key);
  if (clients && checkout) startCheckout(key, checkout);
  return checkout?.discovery ?? Promise.resolve();
}

export function retainChangeSources(): () => void {
  getDb();
  if (clients++ === 0) {
    const register = (path: string, resources: ChangeResource[], refresh?: () => unknown): void => {
      const key = `resource:${path}`;
      if (active.has(key)) return;
      active.set(
        key,
        watchResourcePath(path, () => {
          try {
            refresh?.();
          } catch (error) {
            logger.error("Resource refresh failed", error);
          }
          changes.publish(...resources);
        }),
      );
    };
    for (const path of [
      getUserSkillsDir(),
      getBuiltinSkillsDir(),
      join(process.cwd(), ".orc", "skills"),
      join(process.cwd(), ".apm", "skills"),
    ])
      register(path, ["skills"], reloadCache);
    for (const path of [
      getUserAgentsDir(),
      join(process.cwd(), "agents"),
      join(process.cwd(), ".orc", "agents"),
      join(process.cwd(), ".apm", "agents"),
    ])
      register(path, ["agents"]);
    register(getUserFlowsDir(), ["flows"], reloadFlows);
    register(getPackagesDir(), ["packages", "agents", "skills"], reloadCache);
    register(
      globalConfigPath(),
      ["settings", "ssh", "terminals", "backends", "health"],
      resetConfig,
    );
    register(
      join(process.cwd(), ".orc", "config.json"),
      ["settings", "ssh", "terminals", "backends", "health"],
      resetConfig,
    );
    register(join(userHome(), ".ssh", "config"), ["ssh"]);
    for (const [key, checkout] of checkouts) startCheckout(key, checkout);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--clients === 0) {
      for (const stop of active.values()) stop();
      active.clear();
      for (const timers of rechecks.values()) for (const timer of timers) clearTimeout(timer);
      rechecks.clear();
      checkouts.clear();
      generation++;
    }
  };
}
