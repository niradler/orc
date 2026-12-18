import { expect, test } from "bun:test";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import {
  chromeTimeToUnixMs,
  decryptChromePasswordAes,
  decryptChromePasswords,
  parseChromeBookmarks,
  parseChromeHistory,
} from "./preview-chrome-data.js";

test("should parse nested Chrome bookmarks, reject unsafe URLs and deduplicate by URL", () => {
  const parsed = parseChromeBookmarks({
    roots: {
      bookmark_bar: {
        children: [
          { type: "url", name: "Docs", url: "https://docs.example.test/start" },
          {
            type: "folder",
            name: "Work",
            children: [
              { type: "url", name: "Mail", url: "https://mail.example.test/" },
              { type: "url", name: "Duplicate", url: "https://docs.example.test/start" },
            ],
          },
          { type: "url", name: "Bad", url: "javascript:alert(1)" },
          { type: "url", name: "Credentialed", url: "https://user:pass@example.test/" },
        ],
      },
      other: {
        children: [
          {
            type: "folder",
            name: "Reading",
            children: [{ type: "url", name: "", url: "http://plain.example.test/" }],
          },
        ],
      },
    },
  });
  expect(parsed.entries).toEqual([
    { title: "Docs", url: "https://docs.example.test/start", folder: "Bookmarks bar" },
    { title: "Mail", url: "https://mail.example.test/", folder: "Bookmarks bar / Work" },
    {
      title: "http://plain.example.test/",
      url: "http://plain.example.test/",
      folder: "Other bookmarks / Reading",
    },
  ]);
  expect(parsed.skipped).toBe(3);
  expect(parseChromeBookmarks({ roots: {} }).entries).toEqual([]);
  expect(() => parseChromeBookmarks({})).toThrow("Invalid Chrome bookmarks file");
  const limited = parseChromeBookmarks(
    {
      roots: {
        bookmark_bar: {
          children: [
            { type: "url", name: "One", url: "https://one.example.test/" },
            { type: "url", name: "Two", url: "https://two.example.test/" },
          ],
        },
      },
    },
    1,
  );
  expect(limited.entries).toHaveLength(1);
  expect(limited.skipped).toBe(1);
});

test("should convert Chrome timestamps and merge Chrome history rows by URL", () => {
  expect(chromeTimeToUnixMs(13344473600000000)).toBe(1700000000000);
  expect(chromeTimeToUnixMs(0)).toBe(0);
  expect(chromeTimeToUnixMs("invalid")).toBe(0);
  expect(chromeTimeToUnixMs("13344473600000000")).toBe(1700000000000);
  const parsed = parseChromeHistory([
    { url: "https://old.example.test/", title: "Old", last_visit_time: 13344473500000000 },
    { url: "https://new.example.test/", title: "New", last_visit_time: 13344473600000000 },
    { url: "https://old.example.test/", title: "Updated", last_visit_time: 13344473700000000 },
    { url: "file:///secret.txt", title: "Local", last_visit_time: 13344473700000000 },
    { url: "https://old.example.test/", title: "Stale", last_visit_time: 13344473400000000 },
  ]);
  expect(parsed.entries).toEqual([
    { title: "Updated", url: "https://old.example.test/", visitedAt: 1700000100000 },
    { title: "New", url: "https://new.example.test/", visitedAt: 1700000000000 },
  ]);
  expect(parsed.skipped).toBe(2);
  const limited = parseChromeHistory(
    [
      { url: "https://one.example.test/", title: "One", last_visit_time: 13344473600000000 },
      { url: "https://two.example.test/", title: "Two", last_visit_time: 13344473500000000 },
    ],
    1,
  );
  expect(limited.entries).toHaveLength(1);
  expect(limited.skipped).toBe(1);
});

test("should decrypt Chromium AES passwords and reject wrong keys or unsupported versions", () => {
  const key = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
  const blob = Buffer.concat([Buffer.from("v10"), cipher.update("s3cret"), cipher.final()]);
  expect(decryptChromePasswordAes(blob, [key])).toBe("s3cret");
  expect(decryptChromePasswordAes(blob, [Buffer.alloc(16)])).toBeNull();
  expect(
    decryptChromePasswordAes(Buffer.concat([Buffer.from("v20"), blob.subarray(3)]), [key]),
  ).toBeNull();
});

test("should parse Windows Chrome saved logins, skip app-bound v20 stores and deduplicate", async () => {
  const rows = [
    {
      origin_url: "https://login.example.test/sign-in",
      username_value: "alice",
      password_value: Buffer.concat([Buffer.from("v10"), Buffer.from("first")]),
      blacklisted_by_user: 0,
    },
    {
      origin_url: "https://login.example.test/",
      username_value: "alice",
      password_value: Buffer.concat([Buffer.from("v10"), Buffer.from("second")]),
      blacklisted_by_user: 0,
    },
    {
      origin_url: "https://app-bound.example.test/",
      username_value: "bob",
      password_value: Buffer.concat([Buffer.from("v20"), Buffer.from("sealed")]),
      blacklisted_by_user: 0,
    },
    {
      origin_url: "https://never.example.test/",
      username_value: "carol",
      password_value: Buffer.concat([Buffer.from("v10"), Buffer.from("ignored")]),
      blacklisted_by_user: 1,
    },
    {
      origin_url: "javascript:alert(1)",
      username_value: "dave",
      password_value: Buffer.concat([Buffer.from("v10"), Buffer.from("ignored")]),
    },
  ];
  const parsed = await decryptChromePasswords(rows, {
    platform: "win32",
    unprotectWindows: async (blobs) =>
      blobs.map((blob) => (blob.toString() === "first" ? Buffer.from("one") : null)),
  });
  expect(parsed.logins).toEqual([
    { origin: "https://login.example.test", username: "alice", password: "one" },
  ]);
  expect(parsed.appBound).toBe(1);
  expect(parsed.decryptFailed).toBe(1);
  expect(parsed.skipped).toBe(4);
  const failed = await decryptChromePasswords([rows[0]], {
    platform: "win32",
    unprotectWindows: async () => {
      throw new Error("DPAPI unavailable");
    },
  });
  expect(failed.logins).toEqual([]);
  expect(failed.decryptFailed).toBe(1);
  expect(failed.skipped).toBe(1);
});

test("should decrypt non-Windows Chromium saved logins with keychain-derived keys", async () => {
  const key = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 32));
  const blob = Buffer.concat([Buffer.from("v10"), cipher.update("linux-pass"), cipher.final()]);
  const parsed = await decryptChromePasswords(
    [
      {
        origin_url: "https://mail.example.test/",
        username_value: "alice",
        password_value: blob,
      },
    ],
    { platform: "linux", keys: async () => [Buffer.from(key)] },
  );
  expect(parsed.logins).toEqual([
    { origin: "https://mail.example.test", username: "alice", password: "linux-pass" },
  ]);
  expect(parsed.skipped).toBe(0);
});
