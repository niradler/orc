import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encryptSavedRemoteHosts,
  globalConfigPath,
  loadConfig,
  OrcConfigSchema,
  resetConfig,
  resolveApiBase,
} from "./config.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("should accept literal shell argv while preserving executable string overrides", () => {
  expect(OrcConfigSchema.parse({ terminals: { shell: "pwsh" } }).terminals.shell).toBe("pwsh");
  const shell: [string, ...string[]] = [
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "-NoProfile",
    "",
    "a & b",
  ];
  expect(OrcConfigSchema.parse({ terminals: { shell } }).terminals.shell).toEqual(shell);
  for (const invalid of [
    [],
    [""],
    ["pwsh", 7],
    ["pwsh\0"],
    ["pwsh", "bad\0arg"],
    Array(65).fill("pwsh"),
  ])
    expect(OrcConfigSchema.safeParse({ terminals: { shell: invalid } }).success).toBe(false);
});

test("API connection settings come from user configuration and explicit overrides", () => {
  const previousDirectory = process.cwd();
  const apiEnv = ["ORC_API_HOST", "ORC_API_PORT", "ORC_API_SECRET"] as const;
  const previous = Object.fromEntries(
    ["ORC_HOME", ...apiEnv].map((key) => [key, process.env[key]]),
  );
  const directory = mkdtempSync(join(tmpdir(), "orc-empty-secret-"));
  tempDirs.push(directory);
  const home = join(directory, "user-config");
  mkdirSync(home);
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ api: { host: "127.0.0.1", port: 7701, secret: "stored-test-secret" } }),
  );
  mkdirSync(join(directory, ".orc"));
  writeFileSync(
    join(directory, ".orc", "config.json"),
    JSON.stringify({
      api: { host: "workspace.invalid", port: 9000, secret: "workspace-test-secret" },
      preferences: { theme: "light" },
    }),
  );
  try {
    process.chdir(directory);
    process.env.ORC_HOME = home;
    for (const key of apiEnv) delete process.env[key];
    resetConfig();
    expect(loadConfig().api).toMatchObject({
      host: "127.0.0.1",
      port: 7701,
      secret: "stored-test-secret",
    });
    expect(loadConfig().preferences.theme).toBe("light");
    process.env.ORC_API_HOST = "::1";
    process.env.ORC_API_PORT = "7702";
    process.env.ORC_API_SECRET = "";
    resetConfig();
    expect(loadConfig().api).toMatchObject({ host: "::1", port: 7702, secret: "" });
    process.env.ORC_API_SECRET = "environment-test-secret";
    resetConfig();
    expect(loadConfig().api.secret).toBe("environment-test-secret");
  } finally {
    process.chdir(previousDirectory);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetConfig();
  }
});

test("ORC_HOME is the data root for config and the database", () => {
  const previous = {
    orcHome: process.env.ORC_HOME,
    dbPath: process.env.ORC_DB_PATH,
    directory: process.cwd(),
  };
  const root = mkdtempSync(join(tmpdir(), "orc-home-"));
  tempDirs.push(root);
  const data = join(root, "data");
  const cwd = mkdtempSync(join(tmpdir(), "orc-cwd-"));
  tempDirs.push(cwd);
  try {
    process.chdir(cwd);
    process.env.ORC_HOME = data;
    delete process.env.ORC_DB_PATH;
    resetConfig();
    expect(globalConfigPath()).toBe(join(data, "config.json"));
    expect(loadConfig().db.path).toBe(join(data, "orc.db"));
    expect(loadConfig().knowledge.root).toBe(join(data, "knowledge"));

    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ preferences: { theme: "light" } }));
    resetConfig();
    expect(loadConfig().preferences.theme).toBe("light");

    process.env.ORC_DB_PATH = join(root, "explicit.db");
    resetConfig();
    expect(loadConfig().db.path).toBe(join(root, "explicit.db"));
  } finally {
    process.chdir(previous.directory);
    if (previous.orcHome === undefined) delete process.env.ORC_HOME;
    else process.env.ORC_HOME = previous.orcHome;
    if (previous.dbPath === undefined) delete process.env.ORC_DB_PATH;
    else process.env.ORC_DB_PATH = previous.dbPath;
    resetConfig();
  }
});

test("plain server secrets from an older version are encrypted once and still load", () => {
  const home = mkdtempSync(join(tmpdir(), "orc-hosts-"));
  tempDirs.push(home);
  const previous = process.env.ORC_HOME;
  process.env.ORC_HOME = home;
  const host = { id: "lab", label: "Lab", url: "https://lab.example" };
  const write = (token: string) =>
    writeFileSync(
      globalConfigPath(),
      JSON.stringify({
        theme: "kept",
        remote_hosts: [{ ...host, token, headers: [{ name: "X-Key", value: "plain-header" }] }],
      }),
    );
  try {
    write("plain-token");
    encryptSavedRemoteHosts();
    const first = readFileSync(globalConfigPath(), "utf8");
    expect(first).not.toContain("plain-");
    expect(JSON.parse(first).theme).toBe("kept");
    encryptSavedRemoteHosts();
    expect(readFileSync(globalConfigPath(), "utf8")).toBe(first);
    resetConfig();
    expect(loadConfig().remote_hosts[0]).toMatchObject({
      token: "plain-token",
      headers: [{ name: "X-Key", value: "plain-header" }],
    });

    write("enc:v1:broken");
    resetConfig();
    expect(loadConfig().remote_hosts[0]).toMatchObject({ id: "lab", token: "" });
  } finally {
    if (previous === undefined) delete process.env.ORC_HOME;
    else process.env.ORC_HOME = previous;
    resetConfig();
  }
});

describe("agent_loop defaults", () => {
  test("a config with no agent_loop key does not start autonomous workers", () => {
    const cfg = OrcConfigSchema.parse({});
    expect(cfg.agent_loop.enabled).toBe(false);
  });

  test("a config with a partial agent_loop key does not start them either", () => {
    const cfg = OrcConfigSchema.parse({ agent_loop: { max_workers: 3 } });
    expect(cfg.agent_loop.enabled).toBe(false);
    expect(cfg.agent_loop.max_workers).toBe(3);
  });

  test("opting in is explicit", () => {
    const cfg = OrcConfigSchema.parse({ agent_loop: { enabled: true } });
    expect(cfg.agent_loop.enabled).toBe(true);
    expect(cfg.agent_loop.poll_interval_minutes).toBe(5);
  });
});

describe("resolveApiBase", () => {
  const api = (host: string) =>
    ({ api: { host, port: 7700 } }) as Parameters<typeof resolveApiBase>[0];

  test("dials wildcard binds on loopback and brackets IPv6 hosts", () => {
    const previous = process.env.ORC_API_BASE;
    delete process.env.ORC_API_BASE;
    try {
      expect(resolveApiBase(api("0.0.0.0"))).toBe("http://127.0.0.1:7700");
      expect(resolveApiBase(api("::"))).toBe("http://127.0.0.1:7700");
      expect(resolveApiBase(api("10.0.0.5"))).toBe("http://10.0.0.5:7700");
      expect(resolveApiBase(api("::1"))).toBe("http://[::1]:7700");
      expect(resolveApiBase(api("[::1]"))).toBe("http://[::1]:7700");
      expect(resolveApiBase(api("localhost"))).toBe("http://localhost:7700");
    } finally {
      if (previous === undefined) delete process.env.ORC_API_BASE;
      else process.env.ORC_API_BASE = previous;
    }
  });

  test("prefers ORC_API_BASE without a trailing slash or /api suffix", () => {
    const previous = process.env.ORC_API_BASE;
    process.env.ORC_API_BASE = "http://127.0.0.1:41234/api/";
    try {
      expect(resolveApiBase(api("0.0.0.0"))).toBe("http://127.0.0.1:41234");
    } finally {
      if (previous === undefined) delete process.env.ORC_API_BASE;
      else process.env.ORC_API_BASE = previous;
    }
  });
});

test("rules are on by default and stay off when a config turns them off", () => {
  expect(OrcConfigSchema.parse({}).rules.enabled).toBe(true);
  expect(OrcConfigSchema.parse({ rules: {} }).rules.enabled).toBe(true);
  expect(OrcConfigSchema.parse({ rules: { enabled: false } }).rules.enabled).toBe(false);
});
