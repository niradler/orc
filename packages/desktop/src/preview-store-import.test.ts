import { expect, test } from "bun:test";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  decryptCookie,
  PreviewStoreImport,
  safariCookies,
  windowsAppBoundReason,
} from "./preview-store-import.js";

test("should authenticate Chromium GCM and host-bound CBC cookies, and reject corrupt/foreign/app-bound ciphertext", () => {
  const host = ".example.test",
    value = "synthetic-cookie",
    plain = Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)]);
  const cbc = pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1"),
    cipher = createCipheriv("aes-128-cbc", cbc, Buffer.alloc(16, 32));
  const encrypted = Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()]);
  expect(decryptCookie(encrypted, host, 24, [cbc])).toBe(value);
  expect(decryptCookie(encrypted, "foreign.test", 24, [cbc])).toBeNull();
  expect(decryptCookie(encrypted, host, 24, [Buffer.alloc(16)])).toBeNull();
  const gcm = Buffer.alloc(32, 17),
    nonce = Buffer.alloc(12, 42),
    gcipher = createCipheriv("aes-256-gcm", gcm, nonce);
  const sealed = Buffer.concat([
    Buffer.from("v10"),
    nonce,
    gcipher.update(plain),
    gcipher.final(),
    gcipher.getAuthTag(),
  ]);
  expect(decryptCookie(sealed, host, 24, [gcm])).toBe(value);
  sealed.writeUInt8(sealed.readUInt8(sealed.length - 1) ^ 1, sealed.length - 1);
  expect(decryptCookie(sealed, host, 24, [gcm])).toBeNull();
  expect(
    decryptCookie(Buffer.concat([Buffer.from("v20"), encrypted.subarray(3)]), host, 24, [cbc, gcm]),
  ).toBeNull();
});

test("should preserve Safari host-only scope, secure/HttpOnly flags and expiry without widening SameSite", () => {
  const values = ["example.test", "demo", "/account", "synthetic-value"];
  const record = Buffer.alloc(
    56 + values.reduce((sum, value) => sum + Buffer.byteLength(value) + 1, 0),
  );
  record.writeUInt32LE(record.length, 0);
  record.writeUInt32LE(5, 8);
  record.writeDoubleLE(2000000000, 40);
  let offset = 56;
  values.forEach((value, index) => {
    record.writeUInt32LE(offset, 16 + index * 4);
    record.write(value, offset);
    offset += Buffer.byteLength(value) + 1;
  });
  const page = Buffer.alloc(16 + record.length);
  page.writeUInt32LE(1, 4);
  page.writeUInt32LE(16, 8);
  record.copy(page, 16);
  const file = Buffer.alloc(12 + page.length);
  file.write("cook");
  file.writeUInt32BE(1, 4);
  file.writeUInt32BE(page.length, 8);
  page.copy(file, 12);
  expect(safariCookies(file)).toEqual([
    {
      url: "https://example.test/account",
      name: "demo",
      value: "synthetic-value",
      path: "/account",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: 2978307200,
    },
  ]);
  expect(() => safariCookies(file.subarray(0, file.length - 1))).toThrow();
  const corrupt = Buffer.from(file);
  corrupt.writeUInt32LE(8, 20);
  expect(() => safariCookies(corrupt)).toThrow();
  expect(() => safariCookies(Buffer.from("not cookies"))).toThrow();
});

test("should describe Windows app-bound cookie encryption only when metadata carries the key", () => {
  expect(windowsAppBoundReason("Chrome", undefined)).toBeUndefined();
  expect(windowsAppBoundReason("Chrome", { os_crypt: { encrypted_key: "DPAPI" } })).toBeUndefined();
  expect(windowsAppBoundReason("Edge", { os_crypt: { app_bound_encrypted_key: "abc" } })).toContain(
    "Edge on Windows uses app-bound cookie encryption",
  );
  expect(windowsAppBoundReason("Edge", { os_crypt: { app_bound_encrypted_key: "abc" } })).toContain(
    "Bookmarks, history and saved passwords can still be imported directly.",
  );
});

async function withBrowserFixture(
  run: (options: {
    folder: string;
    local: string;
    appdata: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<void>,
): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "orc-store-import-"));
  const local = join(folder, "Local");
  const appdata = join(folder, "Roaming");
  try {
    await run({
      folder,
      local,
      appdata,
      env: { ...process.env, LOCALAPPDATA: local, APPDATA: appdata },
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("should list Windows Chromium profiles with app-bound cookie blocks but importable data", async () => {
  await withBrowserFixture(async ({ folder, local, appdata, env }) => {
    const chrome = join(local, "Google/Chrome/User Data");
    const chromeDefault = join(chrome, "Default");
    await mkdir(join(chromeDefault, "Network"), { recursive: true });
    await writeFile(
      join(chrome, "Local State"),
      JSON.stringify({ os_crypt: { app_bound_encrypted_key: "bound" } }),
    );
    await writeFile(join(chromeDefault, "Network/Cookies"), "");
    await writeFile(join(chromeDefault, "Bookmarks"), "{}");
    await writeFile(join(chromeDefault, "History"), "");
    await writeFile(join(chromeDefault, "Login Data"), "");
    const profileOne = join(chrome, "Profile 1");
    await mkdir(profileOne, { recursive: true });
    await writeFile(join(profileOne, "Bookmarks"), "{}");
    await mkdir(join(chrome, "Crashpad"), { recursive: true });

    const edge = join(local, "Microsoft/Edge/User Data");
    const edgeDefault = join(edge, "Default");
    await mkdir(join(edgeDefault, "Network"), { recursive: true });
    await writeFile(
      join(edge, "Local State"),
      JSON.stringify({ os_crypt: { encrypted_key: "DPAPI" } }),
    );
    await writeFile(join(edgeDefault, "Network/Cookies"), "");

    const firefox = join(appdata, "Mozilla/Firefox/Profiles/abc");
    await mkdir(firefox, { recursive: true });
    await writeFile(join(firefox, "cookies.sqlite"), "");

    const importer = new PreviewStoreImport({ platform: "win32", home: folder, env });
    const profiles = await importer.list();
    const chromeDefaultProfile = profiles.find((profile) => profile.name === "Chrome · Default");
    expect(chromeDefaultProfile).toBeDefined();
    expect(chromeDefaultProfile?.blockedReason).toContain("app-bound cookie encryption");
    expect(chromeDefaultProfile?.capabilities).toEqual({
      cookies: true,
      bookmarks: true,
      history: true,
      passwords: true,
    });
    await expect(importer.discover(chromeDefaultProfile?.id ?? "")).rejects.toThrow(
      "app-bound cookie encryption",
    );
    expect(profiles.find((profile) => profile.name === "Chrome · Profile 1")?.capabilities).toEqual(
      { cookies: false, bookmarks: true, history: false, passwords: false },
    );
    expect(profiles.some((profile) => profile.name === "Chrome · Crashpad")).toBe(false);
    const edgeDefaultProfile = profiles.find((profile) => profile.name === "Edge · Default");
    expect(edgeDefaultProfile?.blockedReason).toBeUndefined();
    expect(edgeDefaultProfile?.capabilities.cookies).toBe(true);
    const firefoxProfile = profiles.find((profile) => profile.name === "Firefox · abc");
    expect(firefoxProfile?.capabilities).toEqual({
      cookies: true,
      bookmarks: false,
      history: false,
      passwords: false,
    });
  });
});

test("should read Chrome bookmarks, History and v10 saved logins while rejecting v20 passwords", async () => {
  await withBrowserFixture(async ({ folder, local, env }) => {
    const chromeDefault = join(local, "Google/Chrome/User Data/Default");
    await mkdir(join(chromeDefault, "Network"), { recursive: true });
    await writeFile(join(chromeDefault, "Network/Cookies"), "");
    await writeFile(
      join(chromeDefault, "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            children: [{ type: "url", name: "Docs", url: "https://docs.example.test/guide" }],
          },
        },
      }),
    );
    const history = new DatabaseSync(join(chromeDefault, "History"));
    history.exec("CREATE TABLE urls (url TEXT, title TEXT, last_visit_time INTEGER)");
    history.exec(
      "INSERT INTO urls (url, title, last_visit_time) VALUES ('https://docs.example.test/guide', 'Guide', 13344473600000000)",
    );
    history.close();
    const logins = new DatabaseSync(join(chromeDefault, "Login Data"));
    logins.exec(
      "CREATE TABLE logins (origin_url TEXT, username_value TEXT, password_value BLOB, blacklisted_by_user INTEGER)",
    );
    logins
      .prepare(
        "INSERT INTO logins (origin_url, username_value, password_value, blacklisted_by_user) VALUES (?, ?, ?, 0)",
      )
      .run(
        "https://docs.example.test/",
        "alice",
        Buffer.concat([Buffer.from("v10"), Buffer.from("cipher")]),
      );
    logins
      .prepare(
        "INSERT INTO logins (origin_url, username_value, password_value, blacklisted_by_user) VALUES (?, ?, ?, 0)",
      )
      .run(
        "https://bound.example.test/",
        "bob",
        Buffer.concat([Buffer.from("v20"), Buffer.from("sealed")]),
      );
    logins.close();
    const importer = new PreviewStoreImport({
      platform: "win32",
      home: folder,
      env,
      unprotectWindows: async (blobs) =>
        blobs.map((blob) => (blob.toString() === "cipher" ? Buffer.from("secret-pass") : null)),
    });
    const profiles = await importer.list();
    const chromeProfile = profiles.find((profile) => profile.name === "Chrome · Default");
    expect(chromeProfile).toBeDefined();
    const result = await importer.importData(chromeProfile?.id ?? "", {
      bookmarks: true,
      history: true,
      passwords: true,
    });
    expect(result.bookmarks).toEqual([
      { title: "Docs", url: "https://docs.example.test/guide", folder: "Bookmarks bar" },
    ]);
    expect(result.history).toEqual([
      { title: "Guide", url: "https://docs.example.test/guide", visitedAt: 1700000000000 },
    ]);
    expect(result.logins).toEqual([
      { origin: "https://docs.example.test", username: "alice", password: "secret-pass" },
    ]);
    expect(result.skipped).toBe(1);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("app-bound encryption");
  });
});

test("should reject non-Chromium non-cookie imports with a clear error", async () => {
  await withBrowserFixture(async ({ folder, appdata, env }) => {
    const firefox = join(appdata, "Mozilla/Firefox/Profiles/abc");
    await mkdir(firefox, { recursive: true });
    await writeFile(join(firefox, "cookies.sqlite"), "");
    const importer = new PreviewStoreImport({ platform: "win32", home: folder, env });
    const profiles = await importer.list();
    const firefoxProfile = profiles.find((profile) => profile.name === "Firefox · abc");
    await expect(
      importer.importData(firefoxProfile?.id ?? "", {
        bookmarks: true,
        history: false,
        passwords: false,
      }),
    ).rejects.toThrow("only be imported from Chromium browsers");
  });
});
