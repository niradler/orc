import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ConflictError, NotFoundError, ValidationError } from "@orcai/core/errors";
import {
  type ExecHost,
  hostExec,
  remoteTempPath,
  removeHostFile,
  type SshExecHost,
  writeHostFile,
} from "@orcai/core/exec-host";
import { userHome } from "@orcai/core/home";
import { gitStatus } from "./panel.js";

const LIMIT = 200_000;

interface CheckoutEntry {
  name: string;
  path: string;
  directory: boolean;
  /** Hidden by default: a heavy or tool-owned folder, or matched by .gitignore. */
  ignored?: boolean;
}

/** Entries a VS Code-style explorer hides by default: dependencies, caches and VCS internals. */
const HIDDEN_NAMES = new Set([
  "node_modules",
  ".cache",
  "__pycache__",
  ".venv",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".turbo",
  ".next",
  ".nuxt",
  ".gradle",
  ".svn",
  ".hg",
  ".DS_Store",
  "Thumbs.db",
]);
const HIDDEN_PATHS = new Set([".orc/worktrees", ".claude/worktrees"]);

/**
 * Marks one directory's entries as ignored: the default hidden set, plus what
 * .gitignore excludes when the root is a Git work tree. Only the listed
 * directory is examined, so browsing never walks a tree.
 */
async function markIgnored(
  host: ExecHost,
  root: string,
  entries: CheckoutEntry[],
): Promise<CheckoutEntry[]> {
  const ignored = new Set(
    entries
      .filter((entry) => HIDDEN_NAMES.has(entry.name) || HIDDEN_PATHS.has(entry.path))
      .map((entry) => entry.path),
  );
  const rest = entries.filter((entry) => !ignored.has(entry.path));
  if (rest.length) {
    const result = await hostExec(host, ["git", "-C", root, "check-ignore", "-z", "--stdin"], {
      input: `${rest.map((entry) => (entry.directory ? `${entry.path}/` : entry.path)).join("\0")}\0`,
      login: false,
      timeoutMs: 10_000,
    }).catch(() => null);
    // Exit 0: some paths are ignored. 1: none. 128: not a Git work tree.
    if (result?.code === 0)
      for (const path of result.stdout.split("\0")) if (path) ignored.add(path.replace(/\/$/, ""));
  }
  return entries.map((entry) => ({ ...entry, ignored: ignored.has(entry.path) }));
}

async function directoryView(
  host: ExecHost,
  root: string,
  path: string,
  listed: CheckoutEntry[],
  showIgnored: boolean,
): Promise<CheckoutView> {
  const marked = await markIgnored(host, root, listed);
  const entries = sortEntries(showIgnored ? marked : marked.filter((entry) => !entry.ignored));
  return {
    root,
    path,
    entries: entries.slice(0, 500),
    content: null,
    binary: false,
    truncated: entries.length > 500,
  };
}

interface CheckoutView {
  root: string;
  path: string;
  entries: CheckoutEntry[] | null;
  content: string | null;
  binary: boolean;
  truncated: boolean;
}

function assertCheckoutPath(path: string): void {
  if (
    isAbsolute(path) ||
    path.startsWith("/") ||
    path.split(/[\\/]/).some((part) => part === ".." || part.toLowerCase() === ".git") ||
    path.includes("\0")
  )
    throw new ValidationError("Choose a path inside this checkout");
}

function decodeText(bytes: Uint8Array, partial: boolean): string | null {
  if (bytes.includes(0)) return null;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: partial,
    });
  } catch {
    return null;
  }
  return Buffer.from(bytes).toString("utf8");
}

function sortEntries(entries: CheckoutEntry[]): CheckoutEntry[] {
  return entries.sort(
    (a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name),
  );
}

async function checkoutRoot(host: ExecHost, cwd: string): Promise<string> {
  return (await gitStatus(host, cwd)).root ?? cwd;
}

async function resolveCheckoutPath(
  root: string,
  path: string,
): Promise<{ root: string; canonical: string; inside: string }> {
  const canonicalRoot = await realpath(root);
  const target = resolve(canonicalRoot, path);
  let canonical: string;
  try {
    canonical = await realpath(target);
  } catch {
    throw new ValidationError("File or folder no longer exists");
  }
  const inside = relative(canonicalRoot, canonical);
  if (
    inside.startsWith("..") ||
    isAbsolute(inside) ||
    inside.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")
  )
    throw new ValidationError("Path leaves this checkout");
  return { root: canonicalRoot, canonical, inside };
}

export async function checkoutFiles(
  host: ExecHost,
  cwd: string,
  path: string,
  showIgnored = false,
): Promise<CheckoutView> {
  assertCheckoutPath(path);
  const root = await checkoutRoot(host, cwd);
  if (host.kind === "ssh") return remoteCheckoutFiles(host, root, path, showIgnored);
  const { root: canonicalRoot, canonical, inside } = await resolveCheckoutPath(root, path);
  const info = await lstat(canonical);
  if (info.isDirectory())
    return directoryView(
      host,
      canonicalRoot,
      inside.replace(/\\/g, "/"),
      (await readdir(canonical, { withFileTypes: true }))
        .filter((entry) => entry.name.toLowerCase() !== ".git" && !entry.isSymbolicLink())
        .map((entry) => ({
          name: entry.name,
          path: relative(canonicalRoot, join(canonical, entry.name)).replace(/\\/g, "/"),
          directory: entry.isDirectory(),
        })),
      showIgnored,
    );
  if (!info.isFile()) throw new ValidationError("Only regular files can be previewed");
  const handle = await open(canonical, "r");
  try {
    const buffer = Buffer.alloc(LIMIT);
    const { bytesRead } = await handle.read(buffer, 0, LIMIT, 0);
    const content = decodeText(buffer.subarray(0, bytesRead), info.size > LIMIT);
    return {
      root: canonicalRoot,
      path: inside.replace(/\\/g, "/"),
      entries: null,
      content,
      binary: content === null,
      truncated: info.size > LIMIT,
    };
  } finally {
    await handle.close();
  }
}

const REMOTE_READ = `
cd -P -- "$1" 2>/dev/null || { echo missing; exit 0; }
root=$(pwd -P); t=$root; [ -n "$2" ] && t=$root/$2
[ -L "$t" ] && { echo link; exit 0; }
if [ -d "$t" ]; then
  c=$(cd -P -- "$t" && pwd -P) || { echo missing; exit 0; }
  case "$c/" in "$root"/*) ;; *) echo escape; exit 0 ;; esac
  printf 'dir\\n%s\\n%s\\n' "$root" "\${c#"$root"}"
  cd -- "$t" || exit 0
  for f in * .[!.]* ..?*; do
    [ -L "$f" ] && continue
    if [ -d "$f" ]; then printf 'd/%s\\n' "$f"; elif [ -e "$f" ]; then printf 'f/%s\\n' "$f"; fi
  done
elif [ -f "$t" ]; then
  d=$(cd -P -- "$(dirname -- "$t")" && pwd -P) || { echo missing; exit 0; }
  case "$d/" in "$root"/*) ;; *) echo escape; exit 0 ;; esac
  printf 'file\\n%s\\n%s\\n%s\\n' "$root" "\${d#"$root"}/\${t##*/}" "$(wc -c < "$t" | tr -d ' ')"
  head -c "$3" < "$t"
elif [ -e "$t" ]; then echo special
else echo missing
fi
`;

function remoteFailure(status: string): Error {
  if (status === "escape" || status === "link")
    return new ValidationError("Path leaves this checkout");
  if (status === "special") return new ValidationError("Only regular files can be previewed");
  return new ValidationError("File or folder no longer exists");
}

function takeLines(bytes: Uint8Array, count: number): { lines: string[]; rest: Uint8Array } {
  const lines: string[] = [];
  let start = 0;
  while (lines.length < count) {
    const end = bytes.indexOf(10, start);
    if (end < 0) break;
    lines.push(Buffer.from(bytes.subarray(start, end)).toString("utf8"));
    start = end + 1;
  }
  return { lines, rest: bytes.subarray(start) };
}

async function remoteCheckoutFiles(
  host: SshExecHost,
  root: string,
  path: string,
  showIgnored: boolean,
): Promise<CheckoutView> {
  const result = await hostExec(
    host,
    ["/bin/sh", "-c", REMOTE_READ, "sh", root, path, String(LIMIT)],
    {
      login: false,
      timeoutMs: 30_000,
    },
  );
  if (result.code !== 0) throw new ValidationError(result.stderr.trim() || "Cannot read checkout");
  const bytes = result.bytes ?? new Uint8Array();
  const [kind] = takeLines(bytes, 1).lines;
  if (kind === "dir") {
    const { lines } = takeLines(bytes, Number.POSITIVE_INFINITY);
    const [, canonicalRoot = root, inside = ""] = lines;
    const prefix = inside.replace(/^\//, "");
    return directoryView(
      host,
      canonicalRoot,
      prefix,
      lines
        .slice(3)
        .filter((line) => line.length > 2 && line.slice(2).toLowerCase() !== ".git")
        .map((line) => ({
          name: line.slice(2),
          path: prefix ? `${prefix}/${line.slice(2)}` : line.slice(2),
          directory: line.startsWith("d/"),
        })),
      showIgnored,
    );
  }
  if (kind === "file") {
    const { lines, rest } = takeLines(bytes, 4);
    const [, canonicalRoot = root, inside = path, size = "0"] = lines;
    const truncated = Number(size) > LIMIT;
    const content = decodeText(rest, truncated);
    return {
      root: canonicalRoot,
      path: inside.replace(/^\//, ""),
      entries: null,
      content,
      binary: content === null,
      truncated,
    };
  }
  throw remoteFailure(kind ?? "missing");
}

interface ResolvedCheckoutFile {
  path: string;
  directory: boolean;
}

function insideCheckout(path: string): boolean {
  return !path.split("/").some((part) => part.toLowerCase() === ".git");
}

/** Decode once for the session host. URL parsing alone normalizes away traversal segments. */
export function fileUrlPath(value: string, local: boolean): string | null {
  // Some Windows tools prepend file:// directly to a drive path.
  if (local && process.platform === "win32" && /^file:\/\/\/?[a-z]:[\\/]/i.test(value))
    value = value.replaceAll("\\", "/").replace(/^file:\/\/([a-z]:)/i, "file:///$1");
  if (
    !/^file:(?:\/\/(?:localhost)?)?\/(?!\/)/i.test(value) ||
    /[\\?#\r\n\t]|%(?:2f|5c|00)|\/(?:\.|%2e){2}(?:\/|$)/i.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    if (url.hostname) return null;
    return local ? fileURLToPath(url) : decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
}

function normalizeTarget(target: string, local: boolean): string {
  const raw = target.trim();
  const input = /^file:/i.test(raw) ? fileUrlPath(raw, local) : raw;
  if (input === null) throw new ValidationError("Invalid file URL for this checkout");
  if (!input || input.includes("\0") || input.startsWith("//") || input.startsWith("\\\\"))
    throw new ValidationError("Choose a file inside this checkout");
  return input;
}

function searchSuffix(input: string): string | null {
  if (input === "~" || /^~[\\/]/.test(input) || /^(?:[a-z]:)?[\\/]/i.test(input)) return null;
  const parts = input
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== "." && part !== "..");
  if (!parts.length || parts.some((part) => part.toLowerCase() === ".git")) return null;
  return parts.join("/");
}

function rankMatches(files: string[], suffix: string, cwdInside: string): string[] {
  const prefix = cwdInside ? `${cwdInside}/` : "";
  return files
    .filter((file) => file === suffix || file.endsWith(`/${suffix}`))
    .sort(
      (a, b) =>
        Number(b.startsWith(prefix)) - Number(a.startsWith(prefix)) ||
        a.split("/").length - b.split("/").length ||
        a.localeCompare(b),
    );
}

async function listCheckoutFiles(host: ExecHost, root: string): Promise<string[]> {
  const result = await hostExec(
    host,
    ["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { login: false, timeoutMs: 15_000 },
  );
  if (result.code !== 0) return [];
  return [...new Set(result.stdout.split("\0").filter(Boolean))];
}

async function localResolve(
  cwd: string,
  root: string,
  input: string,
): Promise<ResolvedCheckoutFile | "outside" | null> {
  const canonicalRoot = await realpath(root);
  let target = input;
  if (target === "~" || /^~[\\/]/.test(target)) target = join(userHome(), target.slice(1));
  const candidates = isAbsolute(target)
    ? [target]
    : [...new Set([resolve(cwd, target), resolve(canonicalRoot, target), resolve(root, target)])];
  let outside = false;
  for (const candidate of candidates) {
    let canonical: string;
    try {
      canonical = await realpath(candidate);
    } catch {
      continue;
    }
    const inside = relative(canonicalRoot, canonical).replace(/\\/g, "/");
    if (inside.startsWith("..") || isAbsolute(inside) || !insideCheckout(inside)) {
      outside = true;
      continue;
    }
    const info = await lstat(canonical);
    if (!info.isFile() && !info.isDirectory()) continue;
    return { path: inside, directory: info.isDirectory() };
  }
  return outside ? "outside" : null;
}

const REMOTE_RESOLVE = `
cd -P -- "$1" 2>/dev/null || { echo missing; exit 0; }
root=$(pwd -P); cwd=$2; t=$3; shift 3
case "$t" in "~") t=$HOME ;; "~/"*) t="$HOME/\${t#"~/"}" ;; esac
case "$t" in /*) set -- "$t" ;; *) set -- "$cwd/$t" "$root/$t" ;; esac
r=missing
for p; do
  [ -e "$p" ] || continue
  if [ -d "$p" ]; then c=$(cd -P -- "$p" && pwd -P) || continue; k=dir
  else
    [ -f "$p" ] || continue
    d=$(cd -P -- "$(dirname -- "$p")" && pwd -P) || continue; c="$d/\${p##*/}"; k=file
    [ -L "$c" ] && { r=outside; continue; }
  fi
  [ "$c" = "$root" ] && { printf 'dir\\n\\n'; exit 0; }
  case "$c" in "$root"/*) printf '%s\\n%s\\n' "$k" "\${c#"$root/"}"; exit 0 ;; esac
  r=outside
done
echo "$r"
`;

async function remoteResolve(
  host: SshExecHost,
  cwd: string,
  root: string,
  input: string,
): Promise<ResolvedCheckoutFile | "outside" | null> {
  const result = await hostExec(host, ["/bin/sh", "-c", REMOTE_RESOLVE, "sh", root, cwd, input], {
    login: false,
    timeoutMs: 30_000,
  });
  if (result.code !== 0) throw new ValidationError(result.stderr.trim() || "Cannot read checkout");
  const [kind = "missing", path = ""] = result.stdout.split("\n");
  if (kind === "outside") return "outside";
  if (kind !== "file" && kind !== "dir") return null;
  if (!insideCheckout(path)) return "outside";
  return { path, directory: kind === "dir" };
}

export async function searchCheckoutFiles(
  host: ExecHost,
  cwd: string,
  query: string,
  limit = 50,
): Promise<string[]> {
  const needle = query.toLowerCase();
  const root = await checkoutRoot(host, cwd);
  const cwdInside =
    host.kind === "ssh"
      ? posix.relative(root, cwd)
      : relative(await realpath(root), await realpath(cwd).catch(() => cwd)).replace(/\\/g, "/");
  const prefix = cwdInside && !cwdInside.startsWith("..") ? `${cwdInside}/` : "";
  return (await listCheckoutFiles(host, root))
    .filter((file) => file.startsWith(prefix))
    .map((file) => file.slice(prefix.length))
    .filter((file) => file.toLowerCase().includes(needle))
    .sort(
      (a, b) =>
        Number(basename(b).toLowerCase().includes(needle)) -
          Number(basename(a).toLowerCase().includes(needle)) ||
        a.length - b.length ||
        a.localeCompare(b),
    )
    .slice(0, limit);
}

export async function resolveCheckoutFile(
  host: ExecHost,
  cwd: string,
  target: string,
): Promise<ResolvedCheckoutFile> {
  const input = normalizeTarget(target, host.kind === "local");
  const root = await checkoutRoot(host, cwd);
  const direct =
    host.kind === "ssh"
      ? await remoteResolve(host, cwd, root, input)
      : await localResolve(cwd, root, input);
  if (direct && direct !== "outside") return direct;
  const suffix = searchSuffix(input);
  if (suffix) {
    const cwdInside =
      host.kind === "ssh"
        ? ""
        : relative(await realpath(root), await realpath(cwd).catch(() => cwd)).replace(/\\/g, "/");
    const [match] = rankMatches(
      await listCheckoutFiles(host, root),
      suffix,
      cwdInside.startsWith("..") ? "" : cwdInside,
    );
    if (match) {
      const checked =
        host.kind === "ssh"
          ? await remoteResolve(host, root, root, match)
          : await localResolve(root, root, match);
      if (checked === "outside") throw new ValidationError(`${target} is outside this checkout`);
      if (checked) return checked;
    }
  }
  if (direct === "outside") throw new ValidationError(`${target} is outside this checkout`);
  throw new NotFoundError("File", target);
}

const saving = new Set<string>();

function assertEditable(content: string, original: string): void {
  if (
    Buffer.byteLength(content, "utf8") > LIMIT ||
    Buffer.byteLength(original, "utf8") > LIMIT ||
    content.includes("\0")
  )
    throw new ValidationError("Only UTF-8 text files up to 200 KB can be edited");
}

export async function saveCheckoutFile(
  host: ExecHost,
  cwd: string,
  path: string,
  content: string,
  original: string,
): Promise<void> {
  assertEditable(content, original);
  assertCheckoutPath(path);
  const root = await checkoutRoot(host, cwd);
  if (host.kind === "ssh") {
    await remoteSaveCheckoutFile(host, root, path, content, original);
    return;
  }
  const { canonical } = await resolveCheckoutPath(root, path);
  const info = await lstat(canonical);
  if (!info.isFile() || info.size > LIMIT || info.nlink !== 1)
    throw new ValidationError("Only regular text files up to 200 KB can be edited");
  if (saving.has(canonical)) throw new ConflictError("This file is being saved. Try again.");
  saving.add(canonical);
  try {
    const handle = await open(canonical, "r+");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > LIMIT || info.nlink !== 1)
        throw new ValidationError("Only regular text files up to 200 KB can be edited");
      const bytes = Buffer.alloc(info.size);
      let read = 0;
      while (read < bytes.length) {
        const result = await handle.read(bytes, read, bytes.length - read, read);
        if (result.bytesRead === 0)
          throw new ConflictError("File changed while reading. Reload it before saving.");
        read += result.bytesRead;
      }
      let current: string;
      try {
        current = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        throw new ValidationError("Only UTF-8 text files can be edited");
      }
      if (bytes.includes(0)) throw new ValidationError("Binary files cannot be edited");
      if (current !== original)
        throw new ConflictError("File changed on disk. Reload it before saving.");
      const next = Buffer.from(content, "utf8");
      let written = 0;
      while (written < next.length) {
        const result = await handle.write(next, written, next.length - written, written);
        if (result.bytesWritten === 0) throw new Error("File write made no progress");
        written += result.bytesWritten;
      }
      await handle.truncate(next.length);
      await handle.sync();
    } finally {
      await handle.close();
    }
  } finally {
    saving.delete(canonical);
  }
}

const REMOTE_SAVE = `
n=$3; trap 'rm -f "$n"' EXIT
cd -P -- "$1" 2>/dev/null || { echo missing; exit 0; }
root=$(pwd -P); t=$root/$2
{ [ -f "$t" ] && [ ! -L "$t" ]; } || { echo type; exit 0; }
d=$(cd -P -- "$(dirname -- "$t")" && pwd -P) || { echo missing; exit 0; }
case "$d/" in "$root"/*) ;; *) echo escape; exit 0 ;; esac
[ -n "$(find "$t" -prune -links 1)" ] || { echo type; exit 0; }
[ "$(wc -c < "$t" | tr -d ' ')" -le "$4" ] || { echo type; exit 0; }
cmp -s - "$t" || { echo changed; exit 0; }
cat "$n" > "$t" && echo ok
`;

async function remoteSaveCheckoutFile(
  host: SshExecHost,
  root: string,
  path: string,
  content: string,
  original: string,
): Promise<void> {
  const key = `${host.alias}:${root}/${path}`;
  if (saving.has(key)) throw new ConflictError("This file is being saved. Try again.");
  saving.add(key);
  const staged = remoteTempPath(".edit");
  try {
    await writeHostFile(host, staged, content);
    const result = await hostExec(
      host,
      ["/bin/sh", "-c", REMOTE_SAVE, "sh", root, path, staged, String(LIMIT)],
      { input: original, login: false, timeoutMs: 30_000 },
    );
    const status = result.stdout.trim();
    if (status === "ok") return;
    if (status === "changed")
      throw new ConflictError("File changed on disk. Reload it before saving.");
    if (status === "type")
      throw new ValidationError("Only regular text files up to 200 KB can be edited");
    throw remoteFailure(status || "missing");
  } finally {
    saving.delete(key);
    await removeHostFile(host, staged);
  }
}
