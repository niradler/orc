import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = mkdtempSync(join(tmpdir(), "orc-dependency-security-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const repo = resolve(import.meta.dir, "..");
const runnerRequire = createRequire(join(repo, "packages/runner/package.json"));
const chokidarRequire = createRequire(runnerRequire.resolve("chokidar"));

test("should block query-based reads of denied files through the docs Vite dependency", async () => {
  const vitepressRequire = createRequire(Bun.resolveSync("vitepress", repo));
  const vitePath = vitepressRequire.resolve("vite");
  expect(Bun.semver.satisfies(version(vitePath), ">=6.4.6 <7")).toBe(true);
  const viteEsm = join(
    dirname(vitepressRequire.resolve("vite/package.json")),
    "dist/node/index.js",
  );
  const vite = (await import(pathToFileURL(viteEsm).href)) as typeof import("vite");
  const directory = join(root, "vite-denied-files");
  mkdirSync(directory);
  writeFileSync(join(directory, ".env"), "PRIVATE_FIXTURE=not-a-real-secret\n");
  writeFileSync(join(directory, "public.txt"), "public fixture");
  const server = await vite.createServer({
    root: directory,
    configFile: false,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0, hmr: false },
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") throw new Error("Vite listener unavailable");
    expect(address.address).toBe("127.0.0.1");
    const origin = `http://127.0.0.1:${address.port}`;
    expect(
      (await fetch(`${origin}/public.txt`, { signal: AbortSignal.timeout(5000) })).status,
    ).toBe(200);
    for (const query of ["", "?raw", "?import&raw", "?import&url&inline"]) {
      const response = await fetch(`${origin}/.env${query}`, { signal: AbortSignal.timeout(5000) });
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("PRIVATE_FIXTURE");
    }
  } finally {
    await server.close();
  }
});

test("should resolve patched Vite and Rolldown for the web dev server", () => {
  const webRequire = createRequire(join(repo, "packages/web/package.json"));
  const vitePath = webRequire.resolve("vite");
  expect(Bun.semver.satisfies(version(vitePath), ">=8.3.7")).toBe(true);
  const viteRequire = createRequire(vitePath);
  expect(Bun.semver.satisfies(version(viteRequire.resolve("rolldown")), ">=1.2.17")).toBe(true);
});

test("should resolve patched cross-spawn through Pi and the MCP SDK", () => {
  const pi = Bun.resolveSync(
    "@earendil-works/pi-coding-agent",
    join(repo, "packages/agent-runtime"),
  );
  const apiRequire = createRequire(join(repo, "packages/api/package.json"));
  const sdk = apiRequire.resolve("@modelcontextprotocol/sdk/server/index.js");
  for (const entry of [pi, sdk]) {
    const spawn = createRequire(entry).resolve("cross-spawn");
    expect(Bun.semver.satisfies(version(spawn), ">=7.1.1")).toBe(true);
  }
});

test("should use patched minimatch while preserving SDK URL matching", async () => {
  const sdkRequire = createRequire(
    Bun.resolveSync("openapi-typescript", join(repo, "packages/sdk")),
  );
  const redoclyRequire = createRequire(sdkRequire.resolve("@redocly/openapi-core"));
  expect(Bun.semver.satisfies(version(redoclyRequire.resolve("minimatch")), ">=11.0.1")).toBe(true);
  const utils = redoclyRequire("./utils.js") as {
    readFileFromUrl: (
      url: string,
      config: {
        headers: { matches: string; name: string; value: string }[];
        customFetch: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
      },
    ) => Promise<{ body: string }>;
  };
  const result = await utils.readFileFromUrl("https://example.com/api/schema.json", {
    headers: [
      { matches: "example.com/api/*.json", name: "x-matched", value: "yes" },
      { matches: "other.com/**", name: "x-unmatched", value: "no" },
    ],
    customFetch: async (_url, init) => new Response(JSON.stringify(init.headers)),
  });
  expect(JSON.parse(result.body)).toEqual({ "x-matched": "yes" });
});

test("should preserve desktop archive unpacking and directory include/exclude filters with patched minimatch", async () => {
  const desktopRequire = createRequire(join(repo, "packages/desktop/package.json"));
  const electronBuilderRequire = createRequire(desktopRequire.resolve("electron-builder"));
  const builderRequire = createRequire(electronBuilderRequire.resolve("app-builder-lib"));
  const universalRequire = createRequire(builderRequire.resolve("@electron/universal"));
  const asarRequire = createRequire(builderRequire.resolve("@electron/asar"));
  const dirCompareRequire = createRequire(universalRequire.resolve("dir-compare"));
  const globRequire = createRequire(asarRequire.resolve("glob"));
  for (const resolver of [
    builderRequire,
    universalRequire,
    asarRequire,
    dirCompareRequire,
    globRequire,
  ]) {
    expect(Bun.semver.satisfies(version(resolver.resolve("minimatch")), ">=11.0.1")).toBe(true);
  }
  const asar = builderRequire("@electron/asar") as {
    createPackageWithOptions: (
      source: string,
      archive: string,
      options: { unpack: string; unpackDir: string },
    ) => Promise<void>;
    listPackage: (archive: string) => string[];
  };
  const compare = universalRequire("dir-compare") as {
    compareSync: (
      left: string,
      right: string,
      options: { includeFilter: string; excludeFilter: string; compareContent: boolean },
    ) => { same: boolean };
  };
  const source = join(root, "minimatch-source");
  const copy = join(root, "minimatch-copy");
  for (const directory of [source, copy]) {
    mkdirSync(join(directory, "native"), { recursive: true });
    writeFileSync(join(directory, "main.js"), "console.log('packaged')");
    writeFileSync(join(directory, "native/addon.node"), "native fixture");
    writeFileSync(join(directory, "addon.node"), "root native fixture");
  }
  writeFileSync(join(source, "ignored.js"), "different");
  writeFileSync(join(source, ".hidden.js"), "hidden");
  const glob = asarRequire("glob") as {
    sync: (pattern: string, options: { cwd: string }) => string[];
  };
  expect(glob.sync("**/*.js", { cwd: source }).sort()).toEqual(["ignored.js", "main.js"]);
  const { FileMatcher } = builderRequire("./fileMatcher.js") as {
    FileMatcher: new (
      from: string,
      to: string,
      expand: (value: string) => string,
      patterns: string[],
    ) => {
      createFilter: () => (path: string, stat: ReturnType<typeof statSync>) => boolean;
    };
  };
  const filter = new FileMatcher(source, copy, (value) => value, [
    "**/*.js",
    "!ignored.js",
  ]).createFilter();
  expect(filter(join(source, "main.js"), statSync(join(source, "main.js")))).toBe(true);
  expect(filter(join(source, "ignored.js"), statSync(join(source, "ignored.js")))).toBe(false);
  expect(filter(join(source, "addon.node"), statSync(join(source, "addon.node")))).toBe(false);
  expect(
    compare.compareSync(source, copy, {
      includeFilter: "*.js",
      excludeFilter: "ignored.js,.hidden.js",
      compareContent: true,
    }).same,
  ).toBe(true);
  const archive = join(root, "minimatch.asar");
  await asar.createPackageWithOptions(source, archive, { unpack: "*.node", unpackDir: "nat*" });
  expect(asar.listPackage(archive).map((entry) => entry.replaceAll("\\", "/"))).toContain(
    "/main.js",
  );
  expect(readFileSync(`${archive}.unpacked/native/addon.node`, "utf8")).toBe("native fixture");
  expect(readFileSync(`${archive}.unpacked/addon.node`, "utf8")).toBe("root native fixture");
});

function version(entry: string): string {
  let directory = dirname(entry);
  while (true) {
    const path = join(directory, "package.json");
    if (existsSync(path)) {
      const metadata = JSON.parse(readFileSync(path, "utf8"));
      if (typeof metadata.version === "string") return metadata.version;
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot find metadata for ${entry}`);
    directory = parent;
  }
}

type Braces = {
  parse: (input: string) => unknown;
  compile: (input: unknown) => string;
  expand: (input: unknown) => string[];
  stringify: (input: unknown) => string;
};
for (const [name, resolver] of [["runner watcher", chokidarRequire]] as const) {
  const braces = resolver("braces") as Braces;
  test(`${name}: hostile nesting is a bounded validation error, ordinary patterns still work`, () => {
    for (const method of [braces.parse, braces.compile, braces.expand, braces.stringify]) {
      for (const pattern of [
        `${"{".repeat(4000)}a,b${"}".repeat(4000)}`,
        `${"(".repeat(4000)}a${")".repeat(4000)}`,
      ]) {
        expect(() => method(pattern)).toThrow(SyntaxError);
        expect(() => method(pattern)).toThrow("nesting");
      }
    }
    expect(braces.expand("src/{api,core}/{one,two}.ts")).toEqual([
      "src/api/one.ts",
      "src/api/two.ts",
      "src/core/one.ts",
      "src/core/two.ts",
    ]);
    expect(braces.expand("file-{1..3}.ts")).toEqual(["file-1.ts", "file-2.ts", "file-3.ts"]);
    expect(braces.compile("{a,b}")).toBe("(a|b)");
    expect(braces.stringify(braces.parse("{a,b}"))).toBe("{a,b}");
  });
  test(`${name}: externally supplied deep ASTs cannot bypass parser protection`, () => {
    for (const method of [braces.compile, braces.expand, braces.stringify]) {
      let ast: { type: string; nodes: unknown[] } = { type: "root", nodes: [] };
      for (let i = 0; i < 1000; i++) ast = { type: "root", nodes: [ast] };
      expect(() => method(ast)).toThrow("nesting");
    }
  });
}

test("API IP parsing and YAML use patched dependency versions", () => {
  const apiRequire = createRequire(join(repo, "packages/api/package.json"));
  const mcpRequire = createRequire(apiRequire.resolve("@modelcontextprotocol/sdk/server/index.js"));
  expect(
    Bun.semver.satisfies(
      version(apiRequire.resolve("@modelcontextprotocol/sdk/server/index.js")),
      ">=1.32.2 <2",
    ),
  ).toBe(true);
  const limiterRequire = createRequire(mcpRequire.resolve("express-rate-limit"));
  expect(Bun.semver.satisfies(version(limiterRequire.resolve("ip-address")), ">=10.7.5 <11")).toBe(
    true,
  );
  const { Address4 } = limiterRequire("ip-address") as {
    Address4: new (value: string) => { correctForm: () => string };
  };
  expect(() => new Address4("0177.0.0.1")).toThrow();
  expect(new Address4("127.0.0.1").correctForm()).toBe("127.0.0.1");
  const sdkRequire = createRequire(
    Bun.resolveSync("openapi-typescript", join(repo, "packages/sdk")),
  );
  const redoclyRequire = createRequire(sdkRequire.resolve("@redocly/openapi-core"));
  expect(version(redoclyRequire.resolve("js-yaml"))).toBe("4.3.2");
  const yaml = redoclyRequire("js-yaml") as { load: (source: string) => unknown };
  expect(yaml.load("base: &base\n  enabled: true\ncopy:\n  <<: *base\n")).toEqual({
    base: { enabled: true },
    copy: { enabled: true },
  });
});

test("should safely serialize hostile query-string array elements through the API dependencies", () => {
  const apiRequire = createRequire(join(repo, "packages/api/package.json"));
  const mcpRequire = createRequire(apiRequire.resolve("@modelcontextprotocol/sdk/server/index.js"));
  const expressRequire = createRequire(mcpRequire.resolve("express"));
  const qs = expressRequire("qs") as {
    stringify: (
      input: unknown,
      options: { arrayFormat: "comma"; encodeValuesOnly?: boolean },
    ) => string;
  };
  expect(Bun.semver.satisfies(version(expressRequire.resolve("qs")), ">=6.16.1 <7")).toBe(true);
  const hostile: unknown = JSON.parse('{"a":[{"toString":"x"}]}');
  for (const encodeValuesOnly of [false, true])
    expect(qs.stringify(hostile, { arrayFormat: "comma", encodeValuesOnly })).toBe(
      "a=%5Bobject%20Object%5D",
    );
  expect(qs.stringify({ a: ["one", "two"] }, { arrayFormat: "comma" })).toBe("a=one%2Ctwo");
});

test("should bound minimatch preprocessing through both desktop dependency paths", () => {
  const desktopRequire = createRequire(join(repo, "packages/desktop/package.json"));
  const electronBuilderRequire = createRequire(desktopRequire.resolve("electron-builder"));
  const builderRequire = createRequire(electronBuilderRequire.resolve("app-builder-lib"));
  const universalRequire = createRequire(builderRequire.resolve("@electron/universal"));
  for (const resolver of [builderRequire, universalRequire]) {
    const entry = resolver.resolve("minimatch");
    expect(Bun.semver.satisfies(version(entry), ">=11.0.8 <12")).toBe(true);
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `const assert = require("node:assert/strict");
         const { Minimatch } = require(${JSON.stringify(entry)});
         const options = { optimizationLevel: 2, braceExpandMax: 64 };
         const pattern = Array(10).fill("**/../x/y").join("/");
         assert.throws(() => new Minimatch(pattern, options), {
           name: "RangeError",
           message: /too many patterns/,
         });
         assert.ok(new Minimatch("**/*.ts", options).match("src/index.ts"));`,
      ],
      { timeout: 5000, stdout: "pipe", stderr: "pipe", windowsHide: true },
    );
    expect(child.exitCode, child.stderr.toString()).toBe(0);
  }
});
