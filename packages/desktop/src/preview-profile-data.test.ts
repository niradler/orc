import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PreviewProfileData } from "./preview-profile-data.js";

const cipher = {
  encrypt: (plain: string) => Buffer.from(plain).toString("base64"),
  decrypt: (sealed: string) => Buffer.from(sealed, "base64").toString("utf8"),
};
const profileA = "11111111-1111-4111-8111-111111111111";
const profileB = "22222222-2222-4222-8222-222222222222";

function first<T>(values: T[]): T {
  const value = values[0];
  if (value === undefined) throw new Error("Expected browser data");
  return value;
}

async function withStore(
  run: (store: PreviewProfileData, path: string) => Promise<void> | void,
): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "orc-browser-data-"));
  try {
    await run(new PreviewProfileData(join(folder, "browser-data.json"), cipher), folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("should scope imported browser data to profile and temporary targets without exposing secrets", async () => {
  await withStore(async (store, folder) => {
    const path = join(folder, "browser-data.json");
    const input = {
      bookmarks: [{ title: "Docs", url: "https://docs.example.test/", folder: "Work" }],
      history: [{ title: "Docs", url: "https://docs.example.test/", visitedAt: 1700000000000 }],
      logins: [
        { origin: "https://docs.example.test", username: "alice", password: "plain-secret" },
      ],
    };
    expect(store.merge({ kind: "profile", id: "default" }, input)).toEqual({
      bookmarks: 1,
      history: 1,
      passwords: 1,
      skipped: 0,
    });
    const saved = store.get({ kind: "profile", id: "default" });
    expect(first(saved.bookmarks)).toMatchObject({
      title: "Docs",
      url: "https://docs.example.test/",
      folder: "Work",
    });
    expect(first(saved.history)).toMatchObject({
      title: "Docs",
      url: "https://docs.example.test/",
      visitedAt: 1700000000000,
    });
    const savedLogin = first(saved.logins);
    expect(saved.logins).toEqual([
      { id: savedLogin.id, origin: "https://docs.example.test", username: "alice" },
    ]);
    expect("password" in (savedLogin as object)).toBe(false);
    expect("sealed" in (savedLogin as object)).toBe(false);
    const raw = await readFile(path, "utf8");
    expect(raw).not.toContain("plain-secret");
    expect(JSON.parse(raw).profiles.default.logins[0].sealed).toBe(
      Buffer.from("plain-secret").toString("base64"),
    );
    expect(
      store.login({ kind: "profile", id: "default" }, savedLogin.id, "https://docs.example.test"),
    ).toEqual({
      origin: "https://docs.example.test",
      username: "alice",
      password: "plain-secret",
    });
    expect(() =>
      store.login({ kind: "profile", id: "default" }, savedLogin.id, "https://other.example.test"),
    ).toThrow("Open the saved login's site");
    expect(store.get({ kind: "profile", id: profileB })).toEqual({
      bookmarks: [],
      history: [],
      logins: [],
    });
    const profile = { kind: "profile" as const, id: profileA };
    store.merge(profile, {
      bookmarks: [{ title: "Profile only", url: "https://profile.example.test/" }],
      history: [],
      logins: [],
    });
    expect(store.get({ kind: "profile", id: "default" }).bookmarks).toHaveLength(1);
    expect(store.get(profile).bookmarks).toHaveLength(1);
    const temporary = { kind: "temporary" as const, session: "session-1" };
    store.merge(temporary, {
      bookmarks: [],
      history: [],
      logins: [{ origin: "https://temp.example.test", username: "temp", password: "temp-secret" }],
    });
    expect(store.get(temporary).logins).toHaveLength(1);
    expect(store.get({ kind: "temporary", session: "session-2" }).logins).toEqual([]);
    const rawAfterTemporary = await readFile(path, "utf8");
    expect(rawAfterTemporary).not.toContain("temp-secret");
    store.removeTemporary("session-1");
    expect(store.get(temporary).logins).toEqual([]);
  });
});

test("should merge bookmarks, history and saved logins while preserving newer and existing identities", async () => {
  await withStore((store) => {
    const target = { kind: "profile" as const, id: "default" };
    store.merge(target, {
      bookmarks: [{ title: "Old", url: "https://docs.example.test/", folder: "Old folder" }],
      history: [{ title: "Old", url: "https://docs.example.test/", visitedAt: 1700000000000 }],
      logins: [{ origin: "https://docs.example.test", username: "alice", password: "first-pass" }],
    });
    const before = store.get(target);
    const bookmarkId = first(before.bookmarks).id;
    const historyId = first(before.history).id;
    const loginId = first(before.logins).id;
    const result = store.merge(target, {
      bookmarks: [{ title: "New", url: "https://docs.example.test/" }],
      history: [
        { title: "Newer", url: "https://docs.example.test/", visitedAt: 1700000100000 },
        { title: "Older", url: "https://docs.example.test/", visitedAt: 1699990000000 },
      ],
      logins: [
        { origin: "https://docs.example.test/", username: "alice", password: "second-pass" },
        { origin: "https://docs.example.test", username: "bob", password: "bob-pass" },
      ],
    });
    expect(result).toEqual({ bookmarks: 1, history: 1, passwords: 2, skipped: 1 });
    const after = store.get(target);
    expect(after.bookmarks).toEqual([
      { id: bookmarkId, title: "New", url: "https://docs.example.test/" },
    ]);
    expect(after.history).toEqual([
      {
        id: historyId,
        title: "Newer",
        url: "https://docs.example.test/",
        visitedAt: 1700000100000,
      },
    ]);
    expect(after.logins.map((login) => login.id)).toEqual([
      loginId,
      first(after.logins.slice(1)).id,
    ]);
    expect(store.login(target, loginId, "https://docs.example.test").password).toBe("second-pass");
    store.remove(target);
    expect(store.get(target)).toEqual({ bookmarks: [], history: [], logins: [] });
  });
});

test("should skip passwords when encryption is unavailable and preserve a damaged store", async () => {
  await withStore(async (store, folder) => {
    const locked = new PreviewProfileData(join(folder, "locked.json"), {
      encrypt: () => {
        throw new Error("no encryption");
      },
      decrypt: () => {
        throw new Error("no encryption");
      },
    });
    expect(
      locked.merge(
        { kind: "profile", id: "default" },
        {
          bookmarks: [],
          history: [],
          logins: [{ origin: "https://docs.example.test", username: "alice", password: "secret" }],
        },
      ),
    ).toEqual({ bookmarks: 0, history: 0, passwords: 0, skipped: 1 });
    expect(locked.get({ kind: "profile", id: "default" }).logins).toEqual([]);
    const damaged = new PreviewProfileData(join(folder, "browser-data.json"), cipher);
    store.merge(
      { kind: "profile", id: "default" },
      {
        bookmarks: [{ title: "Docs", url: "https://docs.example.test/" }],
        history: [],
        logins: [],
      },
    );
    const file = join(folder, "browser-data.json");
    await Bun.write(file, "{not json");
    expect(() => damaged.get({ kind: "profile", id: "default" })).toThrow(
      "Existing imported data was preserved",
    );
  });
});
