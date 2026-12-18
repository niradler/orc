import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  PreviewBookmark,
  PreviewBrowserData,
  PreviewHistoryEntry,
} from "@orcai/core/desktop-preview";
import { previewWebUrl } from "@orcai/core/desktop-preview";
import { z } from "zod";
import type {
  ChromeBookmarkInput,
  ChromeHistoryInput,
  ChromeLoginInput,
} from "./preview-chrome-data.js";
import { writePreviewJson } from "./preview-storage.js";

export type PreviewDataTarget =
  | { kind: "profile"; id: "default" | string }
  | { kind: "temporary"; session: string };

export interface PreviewDataCipher {
  encrypt(plain: string): string;
  decrypt(sealed: string): string;
}

export interface PreviewDataInput {
  bookmarks: ChromeBookmarkInput[];
  history: ChromeHistoryInput[];
  logins: ChromeLoginInput[];
}

export interface PreviewDataMergeResult {
  bookmarks: number;
  history: number;
  passwords: number;
  skipped: number;
}

const MAX_BOOKMARKS = 2000;
const MAX_HISTORY = 3000;
const MAX_LOGINS = 1000;

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password)
      return null;
    return url.origin;
  } catch {
    return null;
  }
}

const urlSchema = z
  .string()
  .max(8192)
  .refine((value) => previewWebUrl(value) !== null, "Invalid URL");
const originSchema = z
  .string()
  .max(1024)
  .refine((value) => normalizeOrigin(value) === value, "Invalid saved login origin");
const bookmarkSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().max(1000),
    url: urlSchema,
    folder: z.string().max(500).optional(),
  })
  .strict();
const historySchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().max(1000),
    url: urlSchema,
    visitedAt: z.number().int().nonnegative().finite(),
  })
  .strict();
const loginSchema = z
  .object({
    id: z.string().uuid(),
    origin: originSchema,
    username: z.string().max(1000),
    sealed: z.string().max(20000),
  })
  .strict();
const dataSchema = z
  .object({
    bookmarks: z.array(bookmarkSchema).max(MAX_BOOKMARKS),
    history: z.array(historySchema).max(MAX_HISTORY),
    logins: z.array(loginSchema).max(MAX_LOGINS),
  })
  .strict();
const storedSchema = z
  .object({
    version: z.literal(1),
    profiles: z.record(z.string().max(100), dataSchema),
  })
  .strict();
type StoredData = z.infer<typeof dataSchema>;

const emptyData = (): StoredData => ({ bookmarks: [], history: [], logins: [] });

function profileKey(target: Extract<PreviewDataTarget, { kind: "profile" }>): string {
  if (target.id === "default") return "default";
  if (!/^[a-f0-9-]{36}$/i.test(target.id)) throw new Error("Invalid browser profile");
  return target.id;
}

function sessionKey(session: string): string {
  if (!session || session.length > 200) throw new Error("Invalid temporary browser session");
  return session;
}

/** Imported browser data is profile-scoped; temporary targets stay in memory for one app run. */
export class PreviewProfileData {
  private readonly temporary = new Map<string, StoredData>();
  constructor(
    private readonly path: string,
    private readonly cipher: PreviewDataCipher,
  ) {}

  private readStore(): z.infer<typeof storedSchema> {
    try {
      return storedSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, profiles: {} };
      throw new Error("Browser data could not be read. Existing imported data was preserved.");
    }
  }

  private stored(target: PreviewDataTarget): StoredData {
    if (target.kind === "temporary")
      return this.temporary.get(sessionKey(target.session)) ?? emptyData();
    return this.readStore().profiles[profileKey(target)] ?? emptyData();
  }

  private save(target: PreviewDataTarget, data: StoredData): void {
    if (target.kind === "temporary") {
      this.temporary.set(sessionKey(target.session), data);
      return;
    }
    const store = this.readStore();
    store.profiles[profileKey(target)] = data;
    writePreviewJson(this.path, store);
  }

  get(target: PreviewDataTarget): PreviewBrowserData {
    const data = this.stored(target);
    return {
      bookmarks: data.bookmarks.map(
        (bookmark): PreviewBookmark => ({
          id: bookmark.id,
          title: bookmark.title,
          url: bookmark.url,
          ...(bookmark.folder ? { folder: bookmark.folder } : {}),
        }),
      ),
      history: data.history.map(
        (entry): PreviewHistoryEntry => ({
          id: entry.id,
          title: entry.title,
          url: entry.url,
          visitedAt: entry.visitedAt,
        }),
      ),
      logins: data.logins.map(({ id, origin, username }) => ({ id, origin, username })),
    };
  }

  merge(target: PreviewDataTarget, input: PreviewDataInput): PreviewDataMergeResult {
    const data = this.stored(target);
    let skipped = 0;
    let bookmarkImported = 0;
    let historyImported = 0;
    let passwordImported = 0;
    if (input.bookmarks.length) {
      const byUrl = new Map(data.bookmarks.map((bookmark) => [bookmark.url, bookmark] as const));
      const order = data.bookmarks.map((bookmark) => bookmark.url);
      const applied = new Set<string>();
      for (const item of input.bookmarks) {
        const url = previewWebUrl(item.url);
        if (!url) {
          skipped++;
          continue;
        }
        const title = (item.title.trim() || url).slice(0, 1000);
        const folder = item.folder?.trim().slice(0, 500);
        const existing = byUrl.get(url);
        if (existing) {
          byUrl.set(url, {
            id: existing.id,
            title,
            url,
            ...(folder ? { folder } : {}),
          });
          applied.add(url);
          continue;
        }
        if (byUrl.size >= MAX_BOOKMARKS) {
          skipped++;
          continue;
        }
        byUrl.set(url, { id: randomUUID(), title, url, ...(folder ? { folder } : {}) });
        order.push(url);
        applied.add(url);
      }
      data.bookmarks = order
        .map((url) => byUrl.get(url))
        .filter((bookmark): bookmark is StoredData["bookmarks"][number] => !!bookmark);
      bookmarkImported = applied.size;
    }
    if (input.history.length) {
      const byUrl = new Map(data.history.map((entry) => [entry.url, entry] as const));
      const applied = new Set<string>();
      for (const item of input.history) {
        const url = previewWebUrl(item.url);
        if (!url) {
          skipped++;
          continue;
        }
        const visitedAt =
          Number.isFinite(item.visitedAt) && item.visitedAt > 0 ? Math.floor(item.visitedAt) : 0;
        const existing = byUrl.get(url);
        if (existing && existing.visitedAt > visitedAt) {
          skipped++;
          continue;
        }
        const title = (item.title.trim() || url).slice(0, 1000);
        byUrl.set(url, { id: existing?.id ?? randomUUID(), title, url, visitedAt });
        applied.add(url);
      }
      let history = [...byUrl.values()].sort((left, right) => right.visitedAt - left.visitedAt);
      if (history.length > MAX_HISTORY) {
        const kept = new Set(history.slice(0, MAX_HISTORY).map((entry) => entry.url));
        for (const url of applied)
          if (!kept.has(url)) {
            applied.delete(url);
            skipped++;
          }
        history = history.slice(0, MAX_HISTORY);
      }
      data.history = history;
      historyImported = applied.size;
    }
    if (input.logins.length) {
      const byKey = new Map<string, StoredData["logins"][number]>(
        data.logins.map((login) => [`${login.origin}\0${login.username}`, login] as const),
      );
      const order: string[] = data.logins.map((login) => `${login.origin}\0${login.username}`);
      const applied = new Set<string>();
      for (const item of input.logins) {
        const origin = normalizeOrigin(item.origin);
        if (!origin) {
          skipped++;
          continue;
        }
        const username = item.username.slice(0, 1000);
        const key = `${origin}\0${username}`;
        const existing = byKey.get(key);
        let sealed: string;
        try {
          sealed = this.cipher.encrypt(item.password);
        } catch {
          skipped++;
          continue;
        }
        if (typeof sealed !== "string" || !sealed || sealed.length > 20000) {
          skipped++;
          continue;
        }
        if (!existing && byKey.size >= MAX_LOGINS) {
          skipped++;
          continue;
        }
        byKey.set(key, { id: existing?.id ?? randomUUID(), origin, username, sealed });
        if (!existing) order.push(key);
        applied.add(key);
      }
      data.logins = order
        .map((key) => byKey.get(key))
        .filter((login): login is StoredData["logins"][number] => !!login);
      passwordImported = applied.size;
    }
    if (input.bookmarks.length || input.history.length || input.logins.length)
      this.save(target, data);
    return {
      bookmarks: bookmarkImported,
      history: historyImported,
      passwords: passwordImported,
      skipped,
    };
  }

  login(
    target: PreviewDataTarget,
    id: string,
    expectedOrigin: string,
  ): { origin: string; username: string; password: string } {
    const origin = normalizeOrigin(expectedOrigin);
    if (!origin) throw new Error("Open the saved login's site in this browser tab first.");
    const login = this.stored(target).logins.find((entry) => entry.id === id);
    if (!login) throw new Error("Saved login is no longer available");
    if (login.origin !== origin)
      throw new Error("Open the saved login's site in this browser tab first.");
    let password: string;
    try {
      password = this.cipher.decrypt(login.sealed);
    } catch {
      throw new Error("Saved password could not be decrypted");
    }
    return { origin: login.origin, username: login.username, password };
  }

  remove(target: PreviewDataTarget): void {
    if (target.kind === "temporary") {
      this.temporary.delete(sessionKey(target.session));
      return;
    }
    const key = profileKey(target);
    const store = this.readStore();
    if (!(key in store.profiles)) return;
    delete store.profiles[key];
    writePreviewJson(this.path, store);
  }

  removeTemporary(session: string): void {
    this.temporary.delete(sessionKey(session));
  }

  clearTemporary(): void {
    this.temporary.clear();
  }
}
