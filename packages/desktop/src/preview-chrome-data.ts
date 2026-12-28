import { execFile } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { join } from "node:path";
import { previewWebUrl } from "@orcai/core/desktop-preview";

export const CHROME_BOOKMARK_LIMIT = 2000;
export const CHROME_HISTORY_LIMIT = 3000;
export const CHROME_LOGIN_LIMIT = 1000;

export interface ChromeBookmarkInput {
  title: string;
  url: string;
  folder?: string;
}
export interface ChromeHistoryInput {
  title: string;
  url: string;
  visitedAt: number;
}
export interface ChromeLoginInput {
  origin: string;
  username: string;
  password: string;
}

const rootLabels: Record<string, string> = {
  bookmark_bar: "Bookmarks bar",
  other: "Other bookmarks",
  synced: "Mobile bookmarks",
};

/** Parse Chrome's Bookmarks JSON into HTTP/HTTPS entries without trusting its structure. */
export function parseChromeBookmarks(
  raw: unknown,
  limit = CHROME_BOOKMARK_LIMIT,
): { entries: ChromeBookmarkInput[]; skipped: number } {
  const roots =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as { roots?: unknown }).roots
      : undefined;
  if (!roots || typeof roots !== "object" || Array.isArray(roots))
    throw new Error("Invalid Chrome bookmarks file");
  const entries: ChromeBookmarkInput[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  const walk = (node: unknown, path: string[], depth: number): void => {
    if (depth > 64 || !node || typeof node !== "object" || Array.isArray(node)) {
      skipped++;
      return;
    }
    const record = node as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim().slice(0, 1000) : "";
    if (record.type === "url") {
      const url = typeof record.url === "string" ? previewWebUrl(record.url) : null;
      if (!url || seen.has(url) || entries.length >= limit) {
        skipped++;
        return;
      }
      seen.add(url);
      const folder = path.filter(Boolean).join(" / ").slice(0, 500);
      entries.push({ title: name || url, url, ...(folder ? { folder } : {}) });
      return;
    }
    const children = record.children;
    if (!Array.isArray(children)) return;
    const next = [...path, name].filter(Boolean);
    for (const child of children) walk(child, next, depth + 1);
  };
  for (const [key, value] of Object.entries(roots as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const label = rootLabels[key] ?? key;
    const children = record.children;
    if (Array.isArray(children)) {
      for (const child of children) walk(child, [label], 1);
    } else walk(value, [label], 1);
  }
  return { entries, skipped };
}

/** Chrome timestamps count microseconds since 1601-01-01 UTC. */
export function chromeTimeToUnixMs(value: unknown): number {
  let micros: number;
  if (typeof value === "number") micros = value;
  else if (typeof value === "bigint") micros = Number(value);
  else if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()))
    micros = Number(value.trim());
  else return 0;
  if (!Number.isFinite(micros) || micros <= 0) return 0;
  const ms = Math.floor(micros / 1000 - 11644473600000);
  return ms > 0 && ms <= 8640000000000000 ? ms : 0;
}

/** Parse Chrome History rows, keeping the newest visit per URL. */
export function parseChromeHistory(
  rows: unknown[],
  limit = CHROME_HISTORY_LIMIT,
): { entries: ChromeHistoryInput[]; skipped: number } {
  const byUrl = new Map<string, ChromeHistoryInput>();
  let skipped = 0;
  for (const raw of rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped++;
      continue;
    }
    const record = raw as Record<string, unknown>;
    const url = typeof record.url === "string" ? previewWebUrl(record.url) : null;
    if (!url) {
      skipped++;
      continue;
    }
    const visitedAt = chromeTimeToUnixMs(record.last_visit_time);
    const title =
      (typeof record.title === "string" ? record.title.trim() : "").slice(0, 1000) || url;
    const existing = byUrl.get(url);
    if (existing && existing.visitedAt >= visitedAt) {
      skipped++;
      continue;
    }
    byUrl.set(url, { title, url, visitedAt });
  }
  const entries = [...byUrl.values()].sort((left, right) => right.visitedAt - left.visitedAt);
  if (entries.length > limit) {
    skipped += entries.length - limit;
    entries.length = limit;
  }
  return { entries, skipped };
}

export function chromiumOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = previewWebUrl(value);
  if (!safe) return null;
  return new URL(safe).origin;
}

/** Linux and macOS Chromium password blobs use a keychain-derived AES-128-CBC key. */
export function decryptChromePasswordAes(blob: Buffer, keys: Buffer[]): string | null {
  if (blob.length < 4) return null;
  const prefix = blob.toString("latin1", 0, 3);
  if (prefix !== "v10" && prefix !== "v11") return null;
  for (const key of keys) {
    if (key.length !== 16) continue;
    try {
      const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
      const plain = Buffer.concat([decipher.update(blob.subarray(3)), decipher.final()]);
      return new TextDecoder("utf-8", { fatal: true }).decode(plain);
    } catch {
      /* Wrong or malformed keys never yield a password. */
    }
  }
  return null;
}

/** Decrypt legacy Windows v10 DPAPI password blobs in one hidden PowerShell call. Never accepts v20. */
export async function unprotectWindowsBlobs(blobs: Buffer[]): Promise<(Buffer | null)[]> {
  if (!blobs.length) return [];
  const script = [
    "Add-Type -AssemblyName System.Security",
    '$lines = ([Console]::In.ReadToEnd()) -split "`n"',
    "$out = foreach ($line in $lines) {",
    "  $trimmed = $line.Trim()",
    '  if ($trimmed.Length -eq 0) { ""; continue }',
    "  try {",
    "    $plain = [Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($trimmed), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "    [Convert]::ToBase64String($plain)",
    '  } catch { "" }',
    "}",
    '[Console]::Out.Write(($out -join "`n"))',
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      join(
        process.env.SystemRoot ?? "C:/Windows",
        "System32/WindowsPowerShell/v1.0/powershell.exe",
      ),
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-EncodedCommand",
        encoded,
      ],
      { timeout: 20000, maxBuffer: 32_000_000, windowsHide: true },
      (error, out) => {
        if (error) {
          reject(new Error("Windows saved passwords could not be decrypted"));
          return;
        }
        resolve(String(out));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(blobs.map((blob) => blob.toString("base64")).join("\n"));
  });
  const lines = stdout.split(/\r?\n/);
  if (lines.length !== blobs.length)
    throw new Error("Windows saved passwords could not be decrypted");
  return lines.map((line) => {
    const value = line.trim();
    if (!value) return null;
    try {
      return Buffer.from(value, "base64");
    } catch {
      return null;
    }
  });
}

export interface ChromePasswordResult {
  logins: ChromeLoginInput[];
  skipped: number;
  appBound: number;
  decryptFailed: number;
}

/** Parse Chrome Login Data rows, reject app-bound v20 stores and decrypt only supported blobs. */
export async function decryptChromePasswords(
  rows: unknown[],
  options: {
    platform: NodeJS.Platform;
    keys?: () => Promise<Buffer[]>;
    unprotectWindows?: (blobs: Buffer[]) => Promise<(Buffer | null)[]>;
    limit?: number;
  },
): Promise<ChromePasswordResult> {
  const limit = options.limit ?? CHROME_LOGIN_LIMIT;
  const candidates: { origin: string; username: string; blob: Buffer }[] = [];
  let skipped = 0,
    appBound = 0,
    decryptFailed = 0;
  for (const raw of rows) {
    if (candidates.length >= limit) {
      skipped++;
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped++;
      continue;
    }
    const record = raw as Record<string, unknown>;
    if (record.blacklisted_by_user === 1 || record.blacklisted_by_user === true) {
      skipped++;
      continue;
    }
    const origin = chromiumOrigin(record.origin_url);
    if (!origin || typeof record.username_value !== "string") {
      skipped++;
      continue;
    }
    const value = record.password_value;
    const blob = value instanceof Uint8Array ? Buffer.from(value) : null;
    if (!blob?.length) {
      skipped++;
      continue;
    }
    const prefix = blob.length >= 3 ? blob.toString("latin1", 0, 3) : "";
    if (options.platform === "win32") {
      if (prefix === "v20") {
        appBound++;
        skipped++;
        continue;
      }
      if (prefix !== "v10") {
        skipped++;
        continue;
      }
      candidates.push({ origin, username: record.username_value.slice(0, 1000), blob });
    } else {
      if (prefix !== "v10" && prefix !== "v11") {
        skipped++;
        continue;
      }
      candidates.push({ origin, username: record.username_value.slice(0, 1000), blob });
    }
  }
  let decrypted: (string | null)[] = candidates.map(() => null);
  if (candidates.length) {
    if (options.platform === "win32") {
      try {
        const unprotect = options.unprotectWindows ?? unprotectWindowsBlobs;
        const plain = await unprotect(candidates.map((candidate) => candidate.blob.subarray(3)));
        if (plain.length !== candidates.length)
          throw new Error("Unexpected Windows password decryption result");
        decrypted = plain.map((buffer) => {
          if (!buffer) return null;
          try {
            return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
          } catch {
            return null;
          }
        });
      } catch {
        decrypted = candidates.map(() => null);
      }
    } else {
      let keys: Buffer[] = [];
      try {
        keys = await (options.keys?.() ?? Promise.resolve([]));
        decrypted = candidates.map((candidate) => decryptChromePasswordAes(candidate.blob, keys));
      } catch {
        decrypted = candidates.map(() => null);
      } finally {
        for (const key of keys) key.fill(0);
      }
    }
  }
  const logins: ChromeLoginInput[] = [];
  const seen = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    const password = decrypted[index];
    if (password === null || password === undefined) {
      decryptFailed++;
      skipped++;
      continue;
    }
    const key = `${candidate.origin}\0${candidate.username}`;
    if (seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);
    logins.push({ origin: candidate.origin, username: candidate.username, password });
  }
  return { logins, skipped, appBound, decryptFailed };
}
