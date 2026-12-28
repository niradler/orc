import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOpenCodeConfigContent,
  EMBEDDED_PLUGIN_GLOBAL,
  installEmbeddedOpenCodePlugin,
  isOpenCodePluginDir,
  OPENCODE_BASELINE_PERMISSIONS,
  OPENCODE_PLUGIN_ENV,
  openCodeMajorVersion,
  openCodeSessionEnv,
  orcCommandLine,
  resolveOpenCodePluginDir,
} from "../opencode-config.js";

const root = mkdtempSync(join(tmpdir(), "orc-opencode-config-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function pluginDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@orcai/opencode", type: "module", main: "index.js" }),
  );
  writeFileSync(join(dir, "index.js"), "export default { id: 'orc' };\n");
  return dir;
}

describe("opencode session config", () => {
  test("appends the baseline after the user's rules and keeps their plugins", () => {
    const content = buildOpenCodeConfigContent(
      JSON.stringify({
        permissions: [{ action: "read", resource: "*", effect: "allow" }],
        plugins: ["user-plugin"],
        theme: "dark",
      }),
      "/opt/orc/opencode-plugin",
    );
    const parsed = JSON.parse(content);
    expect(parsed.theme).toBe("dark");
    expect(parsed.plugins).toEqual(["user-plugin", { package: "/opt/orc/opencode-plugin" }]);
    expect(parsed.permissions[0]).toEqual({
      action: "read",
      resource: "*",
      effect: "allow",
    });
    expect(parsed.permissions.slice(1)).toEqual([...OPENCODE_BASELINE_PERMISSIONS]);
    expect(parsed.permissions.at(-1)).toEqual(OPENCODE_BASELINE_PERMISSIONS.at(-1));
  });

  test("OpenCode 1.x gets the baseline as V1 permission rules after the user's", () => {
    const parsed = JSON.parse(
      buildOpenCodeConfigContent(
        JSON.stringify({ permission: { bash: "allow", edit: "ask" }, theme: "dark" }),
        undefined,
        OPENCODE_BASELINE_PERMISSIONS,
        1,
      ),
    );
    expect(parsed.theme).toBe("dark");
    expect(parsed.permissions).toBeUndefined();
    expect(parsed.permission.edit).toBe("ask");
    expect(parsed.permission.bash).toEqual({
      "*": "allow",
      ...Object.fromEntries(
        OPENCODE_BASELINE_PERMISSIONS.map((rule) => [rule.resource, rule.effect]),
      ),
    });
    expect(Object.keys(parsed.permission.bash).at(-1)).toBe(
      OPENCODE_BASELINE_PERMISSIONS.at(-1)?.resource,
    );
  });

  test("OpenCode 1.x moves a user's matching pattern behind the baseline and keeps a global action", () => {
    const parsed = JSON.parse(
      buildOpenCodeConfigContent(
        JSON.stringify({ permission: "allow" }),
        undefined,
        [
          { action: "shell", resource: "sudo *", effect: "ask" },
          { action: "shell", resource: "kill *", effect: "ask" },
        ],
        1,
      ),
    );
    expect(parsed.permission).toEqual({ "*": "allow", bash: { "sudo *": "ask", "kill *": "ask" } });
    const moved = JSON.parse(
      buildOpenCodeConfigContent(
        JSON.stringify({ permission: { bash: { "sudo *": "allow", "*": "allow" } } }),
        undefined,
        [{ action: "shell", resource: "sudo *", effect: "ask" }],
        1,
      ),
    );
    expect(Object.entries(moved.permission.bash)).toEqual([
      ["*", "allow"],
      ["sudo *", "ask"],
    ]);
  });

  test("OpenCode 1.x keeps ORC's bash rules after a user's later global action", () => {
    const parsed = JSON.parse(
      buildOpenCodeConfigContent(
        JSON.stringify({ permission: { bash: "ask", "*": "allow" } }),
        undefined,
        [{ action: "shell", resource: "sudo *", effect: "ask" }],
        1,
      ),
    );
    expect(Object.keys(parsed.permission)).toEqual(["*", "bash"]);
  });

  test("OpenCode 1.x refuses a protected workspace instead of dropping the enforcement plugin", () => {
    expect(() =>
      openCodeSessionEnv({
        policies: ["rev-1"],
        pluginDir: pluginDir("v1-plugin"),
        remote: false,
        dbPath: join(root, "orc.db"),
        openCodeMajor: 1,
      }),
    ).toThrow("OpenCode 2.x");
  });

  test("the OpenCode major version comes from the ACP command's --version", async () => {
    // A real interpreter plus a script works on every OS; an extensionless sh
    // script is not executable on Windows.
    const fake = (name: string, output: string) => {
      const path = join(root, `${name}.mjs`);
      writeFileSync(
        path,
        `if (process.argv.includes("--version")) console.log(${JSON.stringify(output)});\n`,
      );
      return path;
    };
    const host = { kind: "local" } as const;
    for (const [version, major] of [
      ["1.19.5", 1],
      ["2.3.0", 2],
    ] as const) {
      for (const prefix of ["", "v", "opencode ", "opencode v"]) {
        const output = prefix + version;
        const command = [process.execPath, fake(output, output), "acp"];
        expect(await openCodeMajorVersion(host, command), output).toBe(major);
      }
    }
    expect(
      await openCodeMajorVersion(host, [
        process.execPath,
        fake("oc3", "2.1.0"),
        "acp",
        "--print-logs",
      ]),
    ).toBe(2);
    expect(
      await openCodeMajorVersion(host, [
        process.execPath,
        fake("banner", "warning\r\n OpenCode v2.3.0"),
        "acp",
      ]),
    ).toBe(2);
    expect(
      await openCodeMajorVersion(host, [process.execPath, fake("unknown", "node v22.1.0"), "acp"]),
    ).toBeNull();
    expect(await openCodeMajorVersion(host, [join(root, "missing-opencode"), "acp"])).toBeNull();
    const failed = fake("failed", "opencode v2.3.0");
    writeFileSync(failed, "process.exitCode = 1;\n", { flag: "a" });
    expect(await openCodeMajorVersion(host, [process.execPath, failed, "acp"])).toBeNull();
  });

  test("an unknown version blocks enforcement without claiming OpenCode 1.x is installed", () => {
    const input = {
      pluginDir: pluginDir("unknown-version"),
      remote: false,
      dbPath: join(root, "orc.db"),
      openCodeMajor: null,
    };
    expect(() => openCodeSessionEnv({ ...input, policies: ["rev-1"] })).toThrow(
      "could not verify the OpenCode version",
    );
    const env = openCodeSessionEnv({ ...input, pluginDir: undefined, policies: [] });
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}").permission.bash["sudo *"]).toBe("ask");
  });

  test("does not add the same plugin twice", () => {
    const content = buildOpenCodeConfigContent(
      JSON.stringify({ plugins: [{ package: "/opt/orc/opencode-plugin" }] }),
      "/opt/orc/opencode-plugin",
      [],
    );
    expect(JSON.parse(content).plugins).toEqual([{ package: "/opt/orc/opencode-plugin" }]);
  });

  test("rejects content ORC cannot merge safely", () => {
    expect(() => buildOpenCodeConfigContent("{not json", undefined)).toThrow(
      "OPENCODE_CONFIG_CONTENT is not valid JSON",
    );
    expect(() =>
      buildOpenCodeConfigContent(JSON.stringify({ permissions: {} }), undefined),
    ).toThrow("permissions must be an array");
    expect(() => buildOpenCodeConfigContent(JSON.stringify({ plugins: "one" }), undefined)).toThrow(
      "plugins must be an array",
    );
    expect(() => buildOpenCodeConfigContent("[]", undefined)).toThrow("must be a JSON object");
  });

  test("resolves a plugin package directory, never a single file", () => {
    const dir = pluginDir("plugin");
    expect(isOpenCodePluginDir(dir)).toBe(true);
    expect(isOpenCodePluginDir(join(dir, "index.js"))).toBe(false);
    expect(isOpenCodePluginDir(join(root, "missing"))).toBe(false);
    expect(resolveOpenCodePluginDir({ [OPENCODE_PLUGIN_ENV]: dir } as NodeJS.ProcessEnv)).toBe(dir);
    expect(() =>
      resolveOpenCodePluginDir({
        [OPENCODE_PLUGIN_ENV]: join(dir, "index.js"),
      } as NodeJS.ProcessEnv),
    ).toThrow(OPENCODE_PLUGIN_ENV);
  });

  test("falls back to the workspace package or the extracted embedded bundle", () => {
    const workspace = resolveOpenCodePluginDir({} as NodeJS.ProcessEnv);
    expect(workspace).toBeString();
    expect(isOpenCodePluginDir(workspace as string)).toBe(true);
    const embedded = pluginDir("embedded");
    (globalThis as Record<string, unknown>)[EMBEDDED_PLUGIN_GLOBAL] = embedded;
    try {
      expect(resolveOpenCodePluginDir({} as NodeJS.ProcessEnv)).toBe(embedded);
    } finally {
      delete (globalThis as Record<string, unknown>)[EMBEDDED_PLUGIN_GLOBAL];
    }
  });

  test("a session with policies fails loudly when enforcement is unavailable", () => {
    expect(() =>
      openCodeSessionEnv({
        policies: ["rev-1"],
        pluginDir: "/opt/orc/opencode-plugin",
        remote: true,
        openCodeMajor: 2,
        dbPath: join(root, "orc.db"),
      }),
    ).toThrow("remote execution host");
    expect(() =>
      openCodeSessionEnv({
        policies: ["rev-1"],
        pluginDir: undefined,
        remote: false,
        openCodeMajor: 2,
        dbPath: join(root, "orc.db"),
      }),
    ).toThrow("plugin bundle was not found");
    expect(() =>
      openCodeSessionEnv({
        policies: ["rev-1"],
        pluginDir: "/opt/orc/opencode-plugin",
        remote: false,
        openCodeMajor: 2,
        dbPath: ":memory:",
      }),
    ).toThrow("in-memory rule database");
  });

  test("a protected session carries the plugin, database and API origin", () => {
    const dir = pluginDir("session-plugin");
    const existing = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugins: ["user-plugin"] }),
      KEEP: "1",
    };
    const env = openCodeSessionEnv({
      policies: ["rev-1"],
      pluginDir: dir,
      remote: false,
      openCodeMajor: 2,
      dbPath: join(root, "orc.db"),
      apiBase: "http://127.0.0.1:7700",
      apiSecret: "secret",
      command: '"C:/orc.exe"',
      existingEnv: existing,
    });
    expect(env.KEEP).toBe("1");
    const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(parsed.plugins).toEqual(["user-plugin", { package: dir }]);
    expect(parsed.permissions).toEqual([...OPENCODE_BASELINE_PERMISSIONS]);
    expect(env.ORC_DB_PATH).toBe(join(root, "orc.db"));
    expect(env.ORC_COMMAND).toBe('"C:/orc.exe"');
    expect(env.ORC_API_BASE).toBe("http://127.0.0.1:7700");
    expect(env.ORC_API_SECRET).toBe("secret");
    expect(existing.OPENCODE_CONFIG_CONTENT).toBe(JSON.stringify({ plugins: ["user-plugin"] }));
  });

  test("a workspace without policies still gets the dangerous-command baseline only", () => {
    const env = openCodeSessionEnv({
      policies: [],
      pluginDir: undefined,
      remote: false,
      openCodeMajor: 2,
      dbPath: join(root, "orc.db"),
    });
    const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
    expect(parsed.plugins).toBeUndefined();
    expect(parsed.permissions).toEqual([...OPENCODE_BASELINE_PERMISSIONS]);
  });

  test("the hook command line uses the current CLI entry or the compiled binary", () => {
    const entry = join(root, "cli.ts");
    writeFileSync(entry, "");
    expect(orcCommandLine("C:/bun.exe", entry)).toBe('"C:/bun.exe" "'.concat(entry, '"'));
    expect(orcCommandLine("C:/orc.exe", join(root, "missing.ts"))).toBe('"C:/orc.exe"');
  });

  test("embedded plugin assets materialize and detect tampering", () => {
    const assets = {
      "package.json": Buffer.from('{"name":"@orcai/opencode","main":"index.js"}').toString(
        "base64",
      ),
      "index.js": Buffer.from("export default {}").toString("base64"),
    };
    const dir = installEmbeddedOpenCodePlugin(assets, join(root, "cache"));
    expect(isOpenCodePluginDir(dir)).toBe(true);
    expect(readFileSync(join(dir, "index.js"), "utf8")).toBe("export default {}");
    expect(installEmbeddedOpenCodePlugin(assets, join(root, "cache"))).toBe(dir);
    writeFileSync(join(dir, "index.js"), "tampered");
    expect(() => installEmbeddedOpenCodePlugin(assets, join(root, "cache"))).toThrow("modified");
    delete (globalThis as Record<string, unknown>)[EMBEDDED_PLUGIN_GLOBAL];
  });
});
