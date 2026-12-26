import { z } from "zod";
import { type collectSources, revision, type Source } from "./native-sources.js";

const Manifest = z.object({
  scripts: z.record(z.string(), z.string()).optional(),
  packageManager: z.string().optional(),
  engines: z.object({ node: z.string().optional() }).optional(),
});
const manager = /^(npm|yarn|pnpm|bun)(?:@[\d.]+)?(?:\+sha\d+\.[a-f0-9]+)?$/;
const version = /^(?:>=|~|\^)?\d{1,3}(?:\.\d{1,3}){0,2}$/;
const portLine =
  /^(?:the )?(?:(?:local|development|dev) )?(api|web|dev|development)(?: server)?(?: runs on| listens on| uses| is on)? port(?: is|:|=)?\s*(\d{1,5})\.?$/i;
const portKeys = { api: "API_PORT", web: "WEB_PORT", dev: "PORT" } as const;
type Port = keyof typeof portKeys;
type Input = ReturnType<typeof collectSources>;
export type Fact = {
  name: string;
  content: string;
  evidence: string;
  source: Source;
  edit?: { offset: number; before: string; after: string };
};

function portEvidence(input: Input, role: Port, script?: string) {
  const key = portKeys[role];
  const matches = [...(input.example ?? "").matchAll(/^([A-Z_]+)=(\d{1,5})[ \t]*\r?$/gm)].filter(
    (m) => m[1] === key,
  );
  const definitions = (input.example ?? "").split(/\r?\n/).filter(
    (line) =>
      line
        .trim()
        .replace(/^export\s+/, "")
        .split("=")[0]
        ?.trim() === key,
  );
  if (definitions.length !== matches.length || definitions.length > 1) return;
  const values = matches.map((m) => m[2]);
  if (role === "dev" && script?.includes("--port")) {
    // Never infer which command owns a flag in a shell expression.
    const server = /^(?:vite|next dev) --port[= ](\d{1,5})$/.exec(script.trim());
    if (!server?.[1]) return;
    values.push(server[1]);
  }
  const value = values[0];
  if (
    !value ||
    !/^[1-9]\d*$/.test(value) ||
    Number(value) > 65535 ||
    values.some((v) => v !== value)
  )
    return;
  return {
    value,
    evidence: matches.length ? `.env.example ${key}` : "package.json scripts.dev --port",
  };
}

// Only typed, independently reproducible claims cross the native-store boundary.
// Never pass note prose, arbitrary script bodies or instructions to a worker.
export function verifyClaims(input: Input) {
  const facts: Fact[] = [];
  const review = new Set<string>();
  let pkg: z.infer<typeof Manifest> | undefined;
  if (input.manifest) {
    try {
      pkg = Manifest.parse(JSON.parse(input.manifest));
    } catch {
      review.add("invalid package.json");
    }
  }
  const tool = manager.exec(pkg?.packageManager ?? "")?.[1];
  const ports = new Map<Port, { source: Source; value: string; offset: number }[]>();
  const unclear = new Set<Source>();
  let portCount = 0;
  for (const source of input.sources) {
    for (const row of source.body.matchAll(/^([^\r\n]+)$/gm)) {
      if (facts.length + portCount >= 256) throw new Error("Too many native claims");
      const line = row[0].trim().replace(/^[-*] +/, "");
      if (!line || /^cwd[ \t]*[:=]/i.test(line)) continue;
      if (line.startsWith("#")) {
        if (!/^#{1,6}\s+(?:local|local development|development|dev)$/i.test(line))
          unclear.add(source);
        continue;
      }
      if (line.length > 240) {
        unclear.add(source);
        continue;
      }
      const port = portLine.exec(line);
      if (port?.[1] && port[2]) {
        const role = (
          port[1].toLowerCase() === "development" ? "dev" : port[1].toLowerCase()
        ) as Port;
        const claims = ports.get(role) ?? [];
        claims.push({
          source,
          value: port[2],
          offset: source.offset + row.index + row[0].lastIndexOf(port[2]),
        });
        ports.set(role, claims);
        portCount++;
        continue;
      }
      const pm =
        /^(?:package manager(?: is|:)|use) (bun|npm|yarn|pnpm)(?: for this project)?\.?$/i.exec(
          line,
        );
      if (pm && tool) {
        facts.push({
          source,
          name: "package-manager",
          content: `The project package manager is ${tool}.`,
          evidence: "package.json packageManager",
        });
        if (pm[1]?.toLowerCase() !== tool) review.add(`${source.id} (package manager correction)`);
        continue;
      }
      const node = /^node(?:\.js)?(?: version)?(?: is|:| requires)? ([~^>=\d.]+)$/i.exec(line);
      const required = pkg?.engines?.node;
      if (node && required && version.test(required)) {
        facts.push({
          source,
          name: "node-version",
          content: `The required Node.js version is ${required}.`,
          evidence: "package.json engines.node",
        });
        if (node[1] !== required) review.add(`${source.id} (Node.js correction)`);
        continue;
      }
      const command =
        /^(?:run )?(npm|yarn|pnpm|bun) (?:run )?(test|build|lint|typecheck|dev)\.?$/i.exec(line);
      const script = command?.[2]?.toLowerCase();
      if (script && tool && pkg?.scripts?.[script]) {
        facts.push({
          source,
          name: `${script}-command`,
          content: `The ${script} command is ${tool} run ${script}.`,
          evidence: `package.json packageManager and scripts.${script}`,
        });
        if (command?.[1]?.toLowerCase() !== tool) review.add(`${source.id} (command correction)`);
        continue;
      }
      // Prose, code blocks and unknown labels may qualify the whole note.
      unclear.add(source);
      review.add(`${source.id} (unverified guidance)`);
    }
  }
  // Resolve the entire role before emitting any fact or planning a correction.
  for (const [role, claims] of ports) {
    const ambiguous = claims.some(
      ({ source, value }) => unclear.has(source) || value !== claims[0]?.value,
    );
    const confirmed = ambiguous ? undefined : portEvidence(input, role, pkg?.scripts?.dev);
    for (const { source, value, offset } of claims) {
      if (!confirmed) {
        review.add(`${source.id} (${ambiguous ? "ambiguous" : "unverified"} ${role} port)`);
        continue;
      }
      const fact: Fact = {
        source,
        name: `${role}-port`,
        content: `The ${role === "api" ? "API" : role} port is ${confirmed.value}.`,
        evidence: confirmed.evidence,
      };
      if (confirmed.value !== value) {
        if (source.provider === "claude" && confirmed.value.length === value.length) {
          fact.edit = { offset, before: value, after: confirmed.value };
        } else review.add(`${source.id} (port correction)`);
      }
      facts.push(fact);
    }
  }
  const unresolved = [...review];
  const fingerprint = () =>
    revision(
      JSON.stringify([
        input.root,
        input.sources.map((s) => [s.id, s.revision]),
        facts.map((f) => [f.name, f.content, f.evidence]),
        unresolved,
      ]),
    );
  return { facts, review, fingerprint };
}
