import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { userHome } from "@orcai/core/home";
import { parseMarkdownFrontmatter } from "@orcai/core/markdown-frontmatter";
import { claudeConfigDirectory, isMemoryFile } from "@orcai/db/agent-memory";

export function revision(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

function git(cwd: string, args: string[]) {
  const result = spawnSync("git", ["--no-optional-locks", ...args], {
    cwd,
    timeout: 2000,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 262144,
    env: {
      ...process.env,
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_INDEX_FILE: undefined,
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function repository(scope: string) {
  const folder = realpathSync(scope);
  const top = git(folder, ["rev-parse", "--show-toplevel"]);
  const common = git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!top || !common || relative(folder, top) || basename(common) !== ".git") return;
  const root = dirname(realpathSync(common));
  const trees = git(root, ["worktree", "list", "--porcelain", "-z"]);
  if (
    !trees
      ?.split("\0")
      .some((entry) => entry.startsWith("worktree ") && !relative(folder, entry.slice(9)))
  )
    return;
  return root;
}

export function safeFile(path: string, limit: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || relative(realpathSync(path), path))
    return;
  const data = readFileSync(path);
  if (data.length > limit || !data.equals(Buffer.from(data.toString("utf8")))) return;
  return data.toString("utf8");
}

export type Source = {
  provider: "claude" | "codex";
  id: string;
  revision: string;
  path: string;
  body: string;
  offset: number;
};

function belongsTo(cwd: string, root: string) {
  const path = cwd.trim().replace(/^[\x60"']|[\x60"']$/g, "");
  return isAbsolute(path) && !relative(root, path);
}

function projectBody(raw: string, root: string, provider: Source["provider"]) {
  const { fields, body } =
    provider === "codex" && !raw.trimStart().startsWith("---")
      ? { fields: {} as Record<string, unknown>, body: raw }
      : parseMarkdownFrontmatter(raw);
  if (fields.type && !["project", "reference"].includes(String(fields.type))) return;
  // Claude's directory encoding collapses distinct paths such as shop-api and shop_api.
  // The directory locates candidates, but only an explicit cwd establishes ownership.
  if ("cwd" in fields && (typeof fields.cwd !== "string" || !belongsTo(fields.cwd, root))) return;
  const scopes = [...body.matchAll(/^[ \t]*cwd[ \t]*[:=][ \t]*(.*)$/gim)];
  if (!fields.cwd && !scopes.length) return;
  if (scopes.some((m) => !belongsTo(m[1] ?? "", root))) return;
  return body;
}

function scopedIndex(raw: string, root: string) {
  // Codex indexes combine projects. A heading, a repository name or a path mention
  // alone is never attribution. Keep only single-repository task groups.
  return raw
    .split(/^# Task Group:/m)
    .slice(1)
    .filter((group) => {
      const scopes = [...group.matchAll(/\bcwd=([^,\r\n)]+)/gi)];
      return scopes.length && scopes.every((match) => belongsTo(match[1] ?? "", root));
    })
    .join("\n");
}

function markdown(folder: string) {
  if (!existsSync(folder) || relative(realpathSync(folder), folder)) return [];
  const entries = readdirSync(folder, { withFileTypes: true });
  if (entries.length > 512) throw new Error("Native memory directory exceeds review limit");
  return entries
    .filter((entry) => entry.isFile() && isMemoryFile(entry.name))
    .map((entry) => join(folder, entry.name))
    .sort();
}

export function collectSources(scope: string) {
  const repositoryRoot = repository(scope);
  if (!repositoryRoot)
    throw new Error("Native review needs a local Git project root or registered worktree");
  const root = repositoryRoot;
  const sources: Source[] = [];
  let skipped = 0;
  let remaining = 4 * 1024 * 1024;
  function add(path: string, provider: Source["provider"], index = false) {
    const raw = safeFile(path, index ? 2097152 : 65536);
    if (!raw) {
      skipped++;
      return;
    }
    remaining -= Buffer.byteLength(raw);
    if (remaining < 0) throw new Error("Native memory review exceeds byte limit");
    let body: string | undefined;
    try {
      body = index ? scopedIndex(raw, root) : projectBody(raw, root, provider);
    } catch {
      skipped++;
      return;
    }
    if (
      !body ||
      /(?:\b(?:password|secret|token|credential|private key|personal|preference|api[_ -]?key)\b|:\/\/\S+@|-----BEGIN |[\w.+-]+@[\w.-]+\.\w+)/i.test(
        index ? body : raw,
      )
    ) {
      skipped++;
      return;
    }
    const offset = raw.lastIndexOf(body);
    if (provider === "claude" && offset < 0) {
      skipped++;
      return;
    }
    sources.push({
      provider,
      path,
      id: `${provider}-${revision(path).slice(0, 16)}`,
      revision: revision(index ? body : raw),
      body,
      offset,
    });
  }
  const folder = join(
    claudeConfigDirectory(),
    "projects",
    root.replace(/[^a-zA-Z0-9]/g, "-"),
    "memory",
  );
  for (const path of markdown(folder)) add(path, "claude");
  const home = resolve(process.env.CODEX_HOME ?? join(userHome(), ".codex"));
  for (const name of ["memories", "memories_v2"]) {
    const store = join(home, name);
    const index = join(store, "MEMORY.md");
    if (existsSync(index)) add(index, "codex", true);
    for (const path of markdown(join(store, "extensions", "ad_hoc", "notes"))) add(path, "codex");
  }
  // Only committed evidence from the primary checkout. Never execute project scripts.
  const head = git(root, ["rev-parse", "--verify", "HEAD"]);
  if (!head || !/^[a-f0-9]{40,64}$/.test(head)) throw new Error("Missing committed evidence");
  const manifest = git(root, ["show", `${head}:package.json`]);
  const example = git(root, ["show", `${head}:.env.example`]);
  return { root, sources, skipped, manifest, example, head };
}
