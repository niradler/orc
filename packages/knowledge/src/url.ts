import { extname } from "node:path";
import { ValidationError } from "@orcai/core/errors";

export type UrlFetch = {
  bytes: Uint8Array;
  contentType: string;
  finalUrl: string;
};

const CONTENT_TYPE_EXT: Record<string, string> = {
  "text/html": "html",
  "application/xhtml+xml": "html",
  "text/markdown": "md",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/pdf": "pdf",
};

/** Canonical form for dedupe and citation: absolute http(s), no fragment. */
export function normalizeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ValidationError("Only http:// and https:// URLs can be fetched");
  url.hash = "";
  return url.toString();
}

/** The stored format: the response content type wins, else the URL path's extension. */
export function urlExtension(url: string, contentType: string): string | null {
  const fromType = CONTENT_TYPE_EXT[contentType];
  if (fromType) return fromType;
  const ext = extname(new URL(url).pathname).slice(1).toLowerCase();
  return ext || null;
}

/** A file name for the stored original: the URL's last path segment (else host) plus the extension. */
export function urlFileName(url: string, ext: string): string {
  const u = new URL(url);
  const raw = u.pathname.split("/").filter(Boolean).pop() ?? "";
  let segment = raw;
  try {
    segment = decodeURIComponent(raw);
  } catch {
    segment = raw;
  }
  const stem =
    segment
      .replace(/\.[a-z][a-z0-9]{0,9}$/i, "")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters
      .replace(/[:/\\\u0000-\u001f]/g, "-")
      .trim()
      .slice(0, 120) || u.hostname;
  return `${stem}.${ext}`;
}

/** Fetches a page with a timeout and a hard size cap; failures carry a caller-ready message. */
export async function fetchUrlBytes(
  url: string,
  opts: { maxBytes: number; timeoutSecs?: number },
): Promise<UrlFetch> {
  const timeoutSecs = opts.timeoutSecs ?? 60;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSecs * 1000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: { "User-Agent": "ORC-Knowledge/1.0", Accept: "*/*" },
    });
    if (!res.ok) {
      controller.abort();
      throw new ValidationError(`Fetch failed: HTTP ${res.status} for ${url}`);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > opts.maxBytes) {
          await reader.cancel();
          throw new ValidationError(
            `Page is larger than the ${Math.round(opts.maxBytes / 1048576)} MB limit: ${url}`,
          );
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      bytes.set(c, at);
      at += c.byteLength;
    }
    const contentType =
      (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    // Redirects can add temporary signing parameters that do not belong in revision notes.
    const target = new URL(res.url || url);
    if (target.href !== url) {
      target.search = "";
      target.hash = "";
      target.username = "";
      target.password = "";
    }
    return { bytes, contentType, finalUrl: target.href };
  } catch (e) {
    if (e instanceof ValidationError) throw e;
    if (controller.signal.aborted)
      throw new ValidationError(`Fetch timed out after ${timeoutSecs}s: ${url}`);
    throw new ValidationError(`Fetch failed for ${url}: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }
}
