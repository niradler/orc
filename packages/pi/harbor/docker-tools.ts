import { spawn } from "node:child_process";
import type {
  BashOperations,
  EditOperations,
  ExtensionAPI,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-coding-agent";

const container = process.env.PI_DOCKER_CONTAINER ?? "";
const workdir = process.env.PI_DOCKER_WORKDIR ?? "/";
const localCwd = process.cwd();
const toRemote = (p: string) => (p.startsWith(localCwd) ? workdir + p.slice(localCwd.length) : p);

function dockerExec(args: string[], input?: Buffer | string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", container, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(out))
        : reject(new Error(Buffer.concat(err).toString() || `docker exec exited ${code}`)),
    );
    child.stdin.end(input);
  });
}

const readOps: ReadOperations = {
  readFile: (p) => dockerExec(["cat", toRemote(p)]),
  access: (p) => dockerExec(["test", "-r", toRemote(p)]).then(() => {}),
  detectImageMimeType: async (p) => {
    const mime = (await dockerExec(["file", "--mime-type", "-b", toRemote(p)]).catch(() => ""))
      .toString()
      .trim();
    return ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mime) ? mime : null;
  },
};

const writeOps: WriteOperations = {
  writeFile: (p, content) =>
    dockerExec(["sh", "-c", 'cat > "$1"', "sh", toRemote(p)], content).then(() => {}),
  mkdir: (dir) => dockerExec(["mkdir", "-p", toRemote(dir)]).then(() => {}),
};

const editOps: EditOperations = {
  readFile: readOps.readFile,
  access: readOps.access,
  writeFile: writeOps.writeFile,
};

const bashOps: BashOperations = {
  exec: (command, cwd, { onData, signal, timeout }) =>
    new Promise((resolve, reject) => {
      const child = spawn(
        "docker",
        ["exec", "-w", toRemote(cwd), container, "bash", "-c", command],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let timedOut = false;
      const timer = timeout
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, timeout * 1000)
        : undefined;
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      const onAbort = () => child.kill();
      signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (e) => {
        if (timer) clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) reject(new Error("aborted"));
        else if (timedOut) reject(new Error(`timeout:${timeout}`));
        else resolve({ exitCode: code });
      });
    }),
};

export default function (pi: ExtensionAPI) {
  if (!container) return;
  pi.registerTool(createReadTool(localCwd, { operations: readOps }));
  pi.registerTool(createWriteTool(localCwd, { operations: writeOps }));
  pi.registerTool(createEditTool(localCwd, { operations: editOps }));
  pi.registerTool(createBashTool(localCwd, { operations: bashOps }));
  pi.on("user_bash", () => ({ operations: bashOps }));
  pi.on("before_agent_start", async (event) => {
    event.systemPromptOptions.sections.cwd = workdir;
  });
}
