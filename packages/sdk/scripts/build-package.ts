import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const sdk = resolve(import.meta.dir, "..");
const root = resolve(sdk, "../..");
const out = process.env.ORC_SDK_PUBLISH_DIR ?? join(tmpdir(), "orc-sdk-publish");
const decl = join(out, ".decl");
const coreDecl = join(out, ".core-decl");
const dist = join(out, "dist");
const version = (JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")) as { version: string })
  .version;

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, {
    cwd: sdk,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}

function copy(source: string, target: string): void {
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

const importPattern = /(?:from\s*|import\s*\(\s*)["']([^"']+)["']/g;

function specifiers(file: string): string[] {
  return [...readFileSync(file, "utf8").matchAll(importPattern)].map((match) => match[1] ?? "");
}

function packageName(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("node:") || specifier.startsWith("bun:"))
    return null;
  return specifier.startsWith("@")
    ? specifier.split("/").slice(0, 2).join("/")
    : (specifier.split("/")[0] ?? specifier);
}

const external = new Set<string>();
const copied = new Set<string>();

function copyCore(relativePath: string): void {
  if (copied.has(relativePath)) return;
  const source = join(coreDecl, relativePath);
  if (!existsSync(source)) throw new Error(`Missing core declaration: ${relativePath}`);
  copied.add(relativePath);
  copy(source, join(dist, "_core", relativePath));
  for (const specifier of specifiers(source)) {
    const name = packageName(specifier);
    if (name) {
      external.add(name);
      continue;
    }
    if (specifier.startsWith("@orcai/core")) {
      const sub = specifier.slice("@orcai/core".length).replace(/^\//, "") || "index";
      copyCore(`${sub}.d.ts`);
      continue;
    }
    const target = relative(
      coreDecl,
      resolve(dirname(source), specifier.replace(/\.js$/, ".d.ts")),
    );
    copyCore(target);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

run("bun", [
  "build",
  "src/index.ts",
  "--outfile",
  join(dist, "index.js"),
  "--target",
  "node",
  "--format",
  "esm",
]);
run("bun", [
  "x",
  "tsc",
  "-p",
  "tsconfig.build.json",
  "--emitDeclarationOnly",
  "--declarationMap",
  "false",
  "--outDir",
  decl,
]);
run("bun", [
  "x",
  "tsc",
  "-p",
  join(sdk, "../core/tsconfig.build.json"),
  "--emitDeclarationOnly",
  "--declarationMap",
  "false",
  "--outDir",
  coreDecl,
]);

for (const file of readdirSync(decl)) {
  if (!file.endsWith(".d.ts")) continue;
  const target = join(dist, file);
  const coreSubs = specifiers(join(decl, file))
    .filter((specifier) => specifier === "@orcai/core" || specifier.startsWith("@orcai/core/"))
    .map(
      (specifier) => `${specifier.slice("@orcai/core".length).replace(/^\//, "") || "index"}.d.ts`,
    );
  let text = readFileSync(join(decl, file), "utf8");
  text = text
    .replace(/@orcai\/core\/([A-Za-z0-9_./-]+)/g, (_, sub: string) => `./_core/${sub}.js`)
    .replace(/@orcai\/core(?=["'])/g, "./_core/index.js")
    .replace(/^\/\/# sourceMappingURL=.*$/gm, "");
  writeFileSync(target, text);
  for (const sub of coreSubs) copyCore(sub);
}

copy(join(sdk, "README.md"), join(out, "README.md"));
copy(join(root, "LICENSE"), join(out, "LICENSE"));

const sourceVersions: Record<string, string> = {};
for (const manifest of [join(root, "package.json"), join(sdk, "../core/package.json")]) {
  const parsed = JSON.parse(readFileSync(manifest, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  Object.assign(sourceVersions, parsed.dependencies, parsed.devDependencies);
}

const dependencies: Record<string, string> = {};
for (const name of external) dependencies[name] = sourceVersions[name] ?? "latest";
if (existsSync(join(coreDecl, "port-proxy.d.ts"))) dependencies["@types/node"] = ">=18";

const manifest = {
  name: "@orcai/sdk",
  version,
  description: "TypeScript client for the ORC HTTP API",
  license: "MIT",
  type: "module",
  main: "./dist/index.js",
  types: "./dist/index.d.ts",
  exports: {
    ".": {
      types: "./dist/index.d.ts",
      import: "./dist/index.js",
      default: "./dist/index.js",
    },
  },
  files: ["dist", "README.md", "LICENSE"],
  sideEffects: false,
  engines: { node: ">=18" },
  repository: {
    type: "git",
    url: "git+https://github.com/niradler/orc.git",
    directory: "packages/sdk",
  },
  homepage: "https://niradler.github.io/orc/docs/api",
  bugs: "https://github.com/niradler/orc/issues",
  publishConfig: { access: "public" },
  dependencies,
};
writeFileSync(join(out, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

function size(path: string): number {
  const stats = statSync(path);
  if (stats.isDirectory())
    return readdirSync(path).reduce((total, entry) => total + size(join(path, entry)), 0);
  return stats.size;
}

console.log(
  `Staged @orcai/sdk@${version} at ${out}: ${(size(out) / 1024).toFixed(0)} KiB, ${copied.size} core declaration files, dependencies: ${Object.keys(dependencies).join(", ") || "none"}`,
);
console.log(`Publish with: npm publish ${out} --access public`);
