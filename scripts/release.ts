#!/usr/bin/env bun
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { bumpWorkspace, manifests } from "./bump-version.js";
import { publishDockerRelease } from "./release-docker.js";
import {
  BINARIES,
  collectDesktopUpdateAssets,
  completeStep,
  desktopMatrix,
  hostTarget,
  installerName,
  nextReleaseVersion,
  run,
  sha256,
  TARGETS,
} from "./release-lib.js";
import { publishReleaseNotes } from "./release-notes.js";
import {
  DOCKER_PLATFORMS,
  npmArtifact,
  publishedDockerImages,
  publishNpmArtifact,
  RELEASE_STAGES,
  releaseIsComplete,
  type ReleaseState as State,
  smokeDockerImage,
  verifyDockerPublication,
  verifyGitHubPublication,
  waitForNpmPublication,
} from "./release-verification.js";
import { installDesktop, verifyInstalledDesktop } from "./update-desktop.js";

const ROOT = resolve(import.meta.dir, "..");
const CLI = join(ROOT, "packages/cli");
const DESKTOP = join(ROOT, "packages/desktop");
const STATE = join(ROOT, ".orc/release-state.json");
const PLAN = join(ROOT, "scripts/release-plan.json");
const { values } = parseArgs({
  options: {
    yes: { type: "boolean" },
    resume: { type: "boolean" },
    prepare: { type: "boolean" },
    check: { type: "boolean" },
    verify: { type: "boolean" },
    "ci-matrix": { type: "boolean" },
    version: { type: "string" },
    "skip-install": { type: "string" },
    help: { type: "boolean" },
  },
});

type Manifest = { version: string; [key: string]: unknown };
function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}
function writeJson(path: string, value: unknown): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
}
function command(tool: string, args: string[], cwd = ROOT, capture = false): string {
  return run(tool, args, { cwd, capture });
}
function checkClean(): void {
  if (command("git", ["status", "--porcelain"], ROOT, true))
    throw new Error("Commit your changes first; release requires a clean working tree.");
}
function validate(): void {
  command("bun", ["x", "tsc", "-p", "scripts/tsconfig.json"]);
  const testHome = mkdtempSync(join(tmpdir(), "orc-release-home-"));
  console.log(`Release test home: ${testHome}`);
  // Same isolation as ci-local.ts: Windows fixtures also read APPDATA/LOCALAPPDATA, and the
  // installed Playwright browsers must stay resolvable before the home is swapped.
  const env = {
    PLAYWRIGHT_BROWSERS_PATH:
      process.env.PLAYWRIGHT_BROWSERS_PATH ??
      join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ms-playwright"),
    HOME: testHome,
    USERPROFILE: testHome,
    APPDATA: join(testHome, "AppData", "Roaming"),
    LOCALAPPDATA: join(testHome, "AppData", "Local"),
    XDG_CONFIG_HOME: join(testHome, ".config"),
  };
  try {
    run("bun", ["test", "scripts/release.test.ts", "scripts/release-verification.test.ts"], {
      cwd: ROOT,
      env,
    });
    run("bun", ["run", "ci:full"], { cwd: ROOT, env });
  } finally {
    rmSync(testHome, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 });
  }
}

async function verifyRelease(state: State, runtime: boolean): Promise<void> {
  for (const stage of RELEASE_STAGES) {
    if (stage === "install") {
      if (!state.completed.includes("install") && !state.install_waiver?.trim())
        throw new Error("Release stage is incomplete: install");
      continue;
    }
    if (!state.completed.includes(stage)) throw new Error(`Release stage is incomplete: ${stage}`);
  }
  const artifact =
    state.npm ??
    npmArtifact(join(ROOT, ".orc", `release-${state.version}`, `orc-ai-${state.version}.tgz`));
  await verifyGitHubPublication(state);
  await waitForNpmPublication(state.version, artifact);
  const digest = verifyDockerPublication(
    state.version,
    state.docker_digest ? { digest: state.docker_digest } : {},
  );
  if (
    runtime ||
    !DOCKER_PLATFORMS.every((platform) => state.docker_runtime_verified?.includes(platform))
  ) {
    if (!state.commit) throw new Error("Missing release revision");
    const images = publishedDockerImages(digest);
    for (const platform of DOCKER_PLATFORMS)
      smokeDockerImage({
        version: state.version,
        platform,
        image: images[platform],
        pull: true,
        revision: state.docker_revision ?? state.commit,
      });
  }
  const installed = state.completed.includes("install");
  if (installed) await verifyInstalledDesktop(state.version);
  else
    console.log(
      `Local desktop installation skipped under recorded waiver: ${state.install_waiver?.trim()}`,
    );
  console.log(
    installed
      ? "Verified GitHub, npm, Docker version/latest, both image platforms, and the installed desktop/daemon."
      : "Verified GitHub, npm, Docker version/latest and both image platforms; local desktop installation was not performed.",
  );
}

async function main(): Promise<void> {
  if (values.help) {
    console.log(
      "bun run release [--yes | --prepare --yes | --check | --verify | --resume --yes]\nDefault: print plan. --check: run all checks without bump/publish.\n--prepare --yes: test, bump patch and build locally; stop before tag push or publication.\n--verify: verify the checkpointed public release and installed desktop; no publication or installation.\n--yes: test, bump patch, build, tag, release, npm, Docker runtime checks, update desktop, verify.\n--resume --yes: continue the same version after a failure. Only the tag is pushed; no branch push.\n--version <x.y.z>: release an explicit newer version instead of the next patch.\n--skip-install <reason>: record an install waiver and publish/verify without updating this desktop; requires --yes.",
    );
    return;
  }
  const skipInstall = values["skip-install"]?.trim();
  if (values["skip-install"] !== undefined && !skipInstall)
    throw new Error("--skip-install requires a non-empty waiver reason");
  if (
    skipInstall &&
    (!values.yes || values.verify || values.check || values.prepare || values["ci-matrix"])
  )
    throw new Error(
      "--skip-install requires --yes and cannot be combined with --verify, --check, --prepare or --ci-matrix",
    );
  if (values.version !== undefined) {
    if (values.resume)
      throw new Error(
        "--version cannot be combined with --resume; the checkpoint owns its version",
      );
    if (values.check || values.verify || values["ci-matrix"])
      throw new Error("--version is only valid for release planning or execution");
  }
  if (values.prepare && (!values.yes || values.verify || values.check || values["ci-matrix"]))
    throw new Error(
      "--prepare requires --yes and cannot be combined with --verify, --check or --ci-matrix",
    );
  if (values.verify) {
    if (values.yes || values.resume || values.check || values["ci-matrix"])
      throw new Error("--verify cannot be combined with publication or --check");
    await verifyRelease(readJson<State>(STATE), true);
    return;
  }
  if (values["ci-matrix"]) {
    const plan = readJson<{ version: string; target: string }>(PLAN);
    console.log(
      JSON.stringify(
        desktopMatrix(
          plan.version,
          plan.target,
          readJson<Manifest>(join(ROOT, "package.json")).version,
        ),
      ),
    );
    return;
  }
  if (values.check) {
    validate();
    return;
  }
  if (values.resume && !values.yes) throw new Error("--resume requires --yes");
  const current = readJson<Manifest>(join(ROOT, "package.json")).version;
  const target = hostTarget();
  if (!TARGETS.some((t) => t.id === target)) throw new Error(`Unsupported release host: ${target}`);
  const version = values.resume
    ? readJson<State>(STATE).version
    : nextReleaseVersion(current, values.version);
  if (!values.yes) {
    console.log(
      `Release v${version}: full checks → patch bump + lockfile → local CLI binaries + ${target} installer + smoke → version commit + tag push → Actions (${TARGETS.filter(
        (t) => t.id !== target,
      )
        .map((t) => t.id)
        .join(
          ", ",
        )}) → checksummed GitHub release → verified npm archive → Docker candidate/published runtime checks → install/relaunch desktop → final verification and notes.\nRun bun run release --yes when ready. No branch is pushed.`,
    );
    return;
  }
  checkClean();
  let state: State;
  if (values.resume) {
    state = readJson<State>(STATE);
    if (
      state.target !== target ||
      state.version !== current ||
      (state.commit && state.commit !== command("git", ["rev-parse", "HEAD"], ROOT, true))
    )
      throw new Error("Resume requires the original release commit, version and host.");
    if (skipInstall) {
      if (state.completed.includes("install"))
        throw new Error("Release already installed; cannot record a skip-install waiver.");
      if (state.install_waiver && state.install_waiver !== skipInstall)
        throw new Error("Release checkpoint already records a different install waiver.");
      state.install_waiver = skipInstall;
    }
  } else {
    if (existsSync(STATE)) {
      const previous = readJson<State>(STATE);
      if (!releaseIsComplete(previous))
        throw new Error(`Unfinished v${previous.version}; use --resume --yes.`);
    }
    for (const file of manifests())
      if (readJson<Manifest>(file).version !== current)
        throw new Error(`Version mismatch: ${file}`);
    command("gh", ["api", "user", "--jq", ".login"], ROOT, true);
    command("npm", ["whoami"], ROOT, true);
    const publishedVersions = JSON.parse(
      command("npm", ["view", "orc-ai", "versions", "--json"], ROOT, true),
    ) as string[];
    if (publishedVersions.includes(version))
      throw new Error(
        `npm orc-ai@${version} already exists; reconcile package versions before a new release.`,
      );
    command("docker", ["info", "--format", "{{.ServerVersion}}"], ROOT, true);
    command("git", ["fetch", "origin", "--tags"]);
    if (command("git", ["tag", "--list", `v${version}`], ROOT, true))
      throw new Error(`Tag v${version} already exists.`);
    validate();
    state = {
      version,
      target,
      completed: ["checks"],
      verification_required: true,
      ...(skipInstall ? { install_waiver: skipInstall } : {}),
    };
    mkdirSync(join(ROOT, ".orc"), { recursive: true });
    writeJson(STATE, state);
  }
  const save = (): void => writeJson(STATE, state);
  state.verification_required = true;
  async function step(name: string, action: () => void | Promise<void>): Promise<void> {
    await completeStep(
      state.completed,
      name,
      async () => {
        console.log(`\n→ ${name} (v${version})`);
        await action();
      },
      save,
    );
  }
  const tag = `v${version}`;
  const artifacts = join(ROOT, ".orc", `release-${version}`);
  mkdirSync(artifacts, { recursive: true });
  await step("bump", () => {
    bumpWorkspace(version, target);
    command("git", [
      "add",
      "package.json",
      ...manifests()
        .slice(1)
        .map((p) => p.slice(ROOT.length + 1)),
      "bun.lock",
      "scripts/release-plan.json",
    ]);
    command("git", ["commit", "-m", `chore: release ${tag}`]);
    state.commit = command("git", ["rev-parse", "HEAD"], ROOT, true);
    save();
  });
  await step("build", () => {
    command("bun", ["run", "build"]);
    command("bun", ["run", "build:bin"], CLI);
    copyFileSync(join(ROOT, "README.md"), join(CLI, "README.md"));
    command("bun", ["run", "validate:package"], CLI);
    command(
      "bun",
      [
        "x",
        "electron-builder",
        `--${TARGETS.find((t) => t.id === target)?.os}`,
        `--${process.arch}`,
        "--publish",
        "never",
      ],
      DESKTOP,
    );
    command("bun", ["packages/desktop/scripts/smoke.ts"]);
    for (const file of BINARIES)
      if (!existsSync(join(CLI, "dist", file))) throw new Error(`Missing binary: ${file}`);
    if (!existsSync(join(DESKTOP, "release", installerName(version, target))))
      throw new Error("Missing local installer");
    checkClean();
  });
  if (values.prepare) {
    console.log(
      `Prepared ${tag} locally. No tag pushed or artifacts published. Continue with --resume --yes.`,
    );
    return;
  }
  await step("tag", () => {
    const existing = command("git", ["tag", "--list", tag], ROOT, true);
    if (!existing) command("git", ["tag", "-a", tag, "-m", `orc ${tag}`]);
    if (command("git", ["rev-list", "-n", "1", tag], ROOT, true) !== state.commit)
      throw new Error("Tag points at another commit");
    command("git", ["push", "origin", `refs/tags/${tag}`]);
  });
  await step("actions", async () => {
    const deadline = Date.now() + 60 * 60_000;
    while (!state.runId && Date.now() < deadline) {
      const runs = JSON.parse(
        command(
          "gh",
          [
            "run",
            "list",
            "--commit",
            state.commit ?? "",
            "--event",
            "push",
            "--json",
            "databaseId,workflowName",
            "--limit",
            "30",
          ],
          ROOT,
          true,
        ),
      ) as { databaseId: number; workflowName: string }[];
      const runId = runs.find((r) => r.workflowName === "Release desktop gaps")?.databaseId;
      if (runId) {
        state.runId = runId;
        save();
      } else await Bun.sleep(10_000);
    }
    if (!state.runId) throw new Error("Release workflow did not start; inspect GitHub Actions.");
    for (;;) {
      const result = JSON.parse(
        command(
          "gh",
          ["run", "view", String(state.runId), "--json", "status,conclusion,url"],
          ROOT,
          true,
        ),
      ) as { status: string; conclusion: string; url: string };
      console.log(`Actions: ${result.status} ${result.url}`);
      if (result.status === "completed") {
        if (result.conclusion !== "success")
          throw new Error(
            `Desktop workflow ${result.conclusion}: ${result.url}. Fix the cause; no release published.`,
          );
        break;
      }
      if (Date.now() > deadline)
        throw new Error("Timed out waiting for desktop builds; resume later.");
      await Bun.sleep(20_000);
    }
    command("gh", ["run", "download", String(state.runId), "--dir", artifacts]);
  });
  const installers = TARGETS.map((t) =>
    t.id === target
      ? join(DESKTOP, "release", installerName(version, t.id))
      : join(artifacts, `desktop-${t.id}`, installerName(version, t.id)),
  );
  const updateAssets = collectDesktopUpdateAssets({
    version,
    directories: TARGETS.map((t) => ({
      id: t.id,
      directory: t.id === target ? join(DESKTOP, "release") : join(artifacts, `desktop-${t.id}`),
    })),
    included: new Set([...BINARIES, ...installers.map((file) => basename(file))]),
    read: (path) => readFileSync(path, "utf8"),
    exists: existsSync,
  });
  const files = [
    ...BINARIES.map((name) => join(CLI, "dist", name)),
    ...installers,
    ...updateAssets,
  ];
  for (const file of files)
    if (!existsSync(file)) throw new Error(`Missing release artifact: ${file}`);
  const checksums = join(artifacts, "checksums.txt");
  const hashes = Object.fromEntries(files.map((file) => [basename(file), sha256(file)]));
  if (state.hashes && JSON.stringify(state.hashes) !== JSON.stringify(hashes))
    throw new Error(
      "Release artifacts changed after collection; refusing to publish or install different bytes.",
    );
  state.hashes = hashes;
  save();
  writeFileSync(
    checksums,
    `${files.map((file) => `${sha256(file)}  ${basename(file)}`).join("\n")}\n`,
  );
  await step("github", () => {
    const releases = JSON.parse(
      command("gh", ["release", "list", "--json", "tagName,isDraft", "--limit", "100"], ROOT, true),
    ) as { tagName: string; isDraft: boolean }[];
    const release = releases.find((r) => r.tagName === tag);
    if (!release)
      command("gh", [
        "release",
        "create",
        tag,
        "--verify-tag",
        "--draft",
        "--generate-notes",
        ...files,
        checksums,
      ]);
    else if (release.isDraft)
      command("gh", ["release", "upload", tag, ...files, checksums, "--clobber"]);
    command("gh", ["release", "edit", tag, "--draft=false", "--latest"]);
  });
  await step("npm", async () => {
    if (!state.npm) {
      const packed = JSON.parse(
        run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", artifacts], {
          cwd: CLI,
          capture: true,
          timeout: 60_000,
          quiet: true,
        }),
      ) as { filename?: string }[];
      const name = `orc-ai-${version}.tgz`;
      if (packed.length !== 1 || packed[0]?.filename !== name)
        throw new Error("Unexpected npm release archive");
      state.npm = npmArtifact(join(artifacts, name));
      save();
    }
    await publishNpmArtifact(version, state.npm, save);
  });
  await step("docker", () => publishDockerRelease(ROOT, state, save));
  if (state.install_waiver?.trim() && !state.completed.includes("install")) {
    console.log(`\n→ install skipped under recorded waiver: ${state.install_waiver.trim()}`);
  } else {
    await step("install", () =>
      installDesktop({
        version,
        installer: join(DESKTOP, "release", installerName(version, target)),
      }),
    );
  }
  await verifyRelease(state, false);
  publishReleaseNotes(ROOT, state);
  if (!state.completed.includes("verify")) state.completed.push("verify");
  save();
  console.log(
    state.completed.includes("install")
      ? `\nReleased, installed and verified ${tag}: https://github.com/niradler/orc/releases/tag/${tag}`
      : `\nReleased and verified ${tag} (local desktop installation skipped under waiver): https://github.com/niradler/orc/releases/tag/${tag}`,
  );
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(
    values.verify
      ? "Correct the verification issue and rerun bun run release --verify. No publication or installation was requested."
      : "After correcting the failure, use bun run release --resume --yes if release-state.json was created.",
  );
  process.exitCode = 1;
});
