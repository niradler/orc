import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PreviewFile } from "@orcai/core/desktop-preview";
import { ValidationError } from "@orcai/core/errors";
import { type ExecHost, hostRuntime } from "@orcai/core/exec-host";
import { saveCheckoutFile } from "../git/files.js";
import { gitStatus } from "../git/panel.js";

const ATTACHMENT_LIMIT = 800_000;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const TEXT_LIMIT = 1024 * 1024;
const EDIT_LIMIT = 200_000;
const REMOTE_READ = `import os,sys,json,stat,base64
m=json.load(sys.stdin)
root=os.path.realpath(m['root']);target=os.path.realpath(os.path.join(root,m['path']))
try:
 if m.get('exactPath') and (root!=os.path.abspath(m['root']) or target!=os.path.abspath(os.path.join(root,m['path']))): raise ValueError('Attachment path has changed')
 if os.path.commonpath([root,target])!=root or '.git' in os.path.relpath(target,root).split(os.sep): raise ValueError('Path leaves the workspace')
 fd=os.open(target,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 try:
  info=os.fstat(fd)
  if not stat.S_ISREG(info.st_mode) or info.st_size>m['limit']: raise ValueError()
  with os.fdopen(fd,'rb',closefd=False) as f: data=f.read(m['limit']+1)
  if len(data)>m['limit']: raise ValueError('File exceeds the preview limit')
  print(json.dumps({'root':root,'path':target,'data':base64.b64encode(data).decode()}))
 finally: os.close(fd)
except (OSError,ValueError):
 print(json.dumps({'error':'File is unavailable, outside the workspace, or too large'}))
`;

export async function previewPath(
  host: ExecHost,
  cwd: string,
  target: string,
): Promise<{ root: string; path: string }> {
  const root = cwd;
  let input = target;
  if (/^file:/i.test(input)) {
    try {
      const url = new URL(input);
      if (host.kind === "local") input = fileURLToPath(url);
      else {
        if (url.hostname && url.hostname !== "localhost") throw new Error("Remote file authority");
        input = decodeURIComponent(url.pathname);
      }
    } catch {
      throw new ValidationError("Invalid file URL for this session host");
    }
  }
  const paths = host.kind === "ssh" ? posix : { isAbsolute, relative, resolve };
  let canonicalRoot = root,
    absolute = paths.resolve(root, input);
  if (host.kind === "local") {
    try {
      canonicalRoot = await realpath(root);
      absolute = await realpath(absolute);
    } catch {
      throw new ValidationError("File is unavailable");
    }
  }
  const path = paths.relative(canonicalRoot, absolute);
  if (
    !path ||
    path.startsWith("/") ||
    /^[a-z]:/i.test(path) ||
    path.includes("\0") ||
    path.split(/[\\/]/).some((part) => part === ".." || part.toLowerCase() === ".git")
  )
    throw new ValidationError("Choose a file inside this session's workspace");
  return { root: canonicalRoot, path };
}

function imageMime(bytes: Uint8Array): string | null {
  if (bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71) return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  const prefix = new TextDecoder().decode(bytes.subarray(0, 12));
  if (prefix.startsWith("GIF87a") || prefix.startsWith("GIF89a")) return "image/gif";
  if (prefix.startsWith("RIFF") && prefix.slice(8) === "WEBP") return "image/webp";
  if (prefix.startsWith("BM")) return "image/bmp";
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return "image/x-icon";
  return null;
}

export async function readPreviewImage(
  host: ExecHost,
  cwd: string,
  target: string,
  limit = ATTACHMENT_LIMIT,
  exactPath = false,
) {
  const { bytes } = await readPreviewData(host, cwd, target, limit, exactPath);
  return inlineImage(bytes);
}

function inlineImage(bytes: Uint8Array, mimeType = imageMime(bytes)) {
  if (!mimeType || mimeType === "image/x-icon")
    throw new ValidationError("Choose a PNG, JPEG, GIF, WebP or BMP image");
  return { type: "image" as const, mimeType, data: Buffer.from(bytes).toString("base64") };
}

function previewLimitError(limit: number) {
  const size = limit % 1_048_576 === 0 ? `${limit / 1_048_576} MiB` : `${limit / 1000} KB`;
  return new ValidationError(`Choose a file no larger than ${size}`);
}

export async function readPreviewData(
  host: ExecHost,
  cwd: string,
  target: string,
  limit = IMAGE_LIMIT,
  exactPath = false,
): Promise<{ root: string; path: string; bytes: Uint8Array }> {
  const scoped = await previewPath(host, cwd, target);
  let root = scoped.root,
    path: string,
    bytes: Uint8Array;
  if (host.kind === "local") {
    root = await realpath(root);
    try {
      path = await realpath(resolve(root, scoped.path));
    } catch {
      throw new ValidationError("File is unavailable");
    }
    if (exactPath && (relative(cwd, root) || relative(resolve(cwd, target), path))) {
      throw new ValidationError("Attachment path has changed");
    }
    const inside = relative(root, path);
    if (
      inside.startsWith("..") ||
      isAbsolute(inside) ||
      inside.split(/[\\/]/).some((part) => part.toLowerCase() === ".git")
    )
      throw new ValidationError("Path leaves the workspace");
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const info = await file.stat();
      if (!info.isFile()) throw new ValidationError("Only regular files can be previewed");
      if (info.size > limit) throw previewLimitError(limit);
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const read = await file.read(buffer, length, buffer.length - length, null);
        if (!read.bytesRead) break;
        length += read.bytesRead;
      }
      if (length > limit) throw previewLimitError(limit);
      bytes = buffer.subarray(0, length);
    } finally {
      await file.close();
    }
  } else {
    const runtime = hostRuntime(host);
    const python = (await runtime.binary("python3")) ?? (await runtime.binary("python"));
    if (!python) throw new ValidationError("Remote previews require Python 3 on the session host");
    const result = await runtime.exec([python, "-c", REMOTE_READ], {
      input: JSON.stringify({ ...scoped, limit, exactPath }),
      timeoutMs: 15000,
    });
    if (result.code !== 0) throw new ValidationError("Remote file could not be read");
    const data = JSON.parse(result.stdout) as {
      error?: string;
      root: string;
      path: string;
      data: string;
    };
    if (data.error) throw new ValidationError(data.error);
    root = data.root;
    path = data.path;
    bytes = Buffer.from(data.data, "base64");
  }
  return { root, path, bytes };
}

function decodePreviewText(bytes: Uint8Array): string {
  if (
    bytes.length > TEXT_LIMIT ||
    bytes.some((byte) => byte === 0 || (byte < 32 && ![9, 10, 12, 13, 27].includes(byte)))
  )
    throw new ValidationError("Preview supports images or UTF-8 text up to 1 MiB");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ValidationError("Only UTF-8 text files can be previewed");
  }
}

export async function readSessionAttachment(host: ExecHost, cwd: string, target: string) {
  // Never use the editor's fallback for named paths outside the workspace.
  const { root, path, bytes } = await readPreviewData(host, cwd, target, ATTACHMENT_LIMIT);
  const mime = imageMime(bytes);
  if (mime) return inlineImage(bytes, mime);
  decodePreviewText(bytes);
  const name =
    host.kind === "ssh" ? posix.relative(root, path) : relative(root, path).replaceAll("\\", "/");
  const href = name
    .split("/")
    .map((part) => encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29"))
    .join("/");
  return { type: "file" as const, markdown: `[Open file](./${href})` };
}

export async function readPreviewFile(
  host: ExecHost,
  cwd: string,
  target: string,
): Promise<PreviewFile> {
  const { root, path, bytes } = await readPreviewData(host, cwd, target);
  const mime = imageMime(bytes);
  if (mime)
    return {
      kind: "image",
      path,
      root,
      host: host.kind === "ssh" ? host.alias : null,
      content: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
      editable: false,
    };
  const content = decodePreviewText(bytes);
  return {
    kind: "text",
    path,
    root,
    host: host.kind === "ssh" ? host.alias : null,
    content,
    editable: bytes.length <= EDIT_LIMIT,
  };
}

export async function savePreviewFile(
  host: ExecHost,
  cwd: string,
  target: string,
  content: string,
  original: string,
): Promise<void> {
  const file = await readPreviewFile(host, cwd, target);
  if (file.kind !== "text" || !file.editable)
    throw new ValidationError("Only UTF-8 text up to 200 KB can be edited");
  const root = (await gitStatus(host, file.root)).root ?? file.root;
  const path = (host.kind === "ssh" ? posix.relative : relative)(root, file.path);
  await saveCheckoutFile(host, root, path, content, original);
}
