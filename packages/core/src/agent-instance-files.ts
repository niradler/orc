import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinitionSchema } from "./agent-instances.js";
import { AgentInstanceIdSchema } from "./chat.js";
import { ValidationError } from "./errors.js";
import { orcHome } from "./home.js";

export function safePath(parent: string, part: string) {
  const path = join(parent, part);
  try {
    if (lstatSync(path).isSymbolicLink())
      throw new ValidationError("Linked agent paths are not supported.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return path;
}

const namedHomes = ["persistents", "assistants"] as const;

export function agentFolder(id: string) {
  if (!AgentInstanceIdSchema.safeParse(id).success)
    throw new ValidationError("Invalid persistent agent ID.");
  if (id === "assistant") return safePath(orcHome(), id);
  const current = safePath(safePath(orcHome(), namedHomes[0]), id);
  const legacy = safePath(safePath(orcHome(), namedHomes[1]), id);
  if (!existsSync(legacy)) return current;
  if (existsSync(current))
    throw new ValidationError(`Duplicate persistent agent folders for ${id}`);
  return legacy;
}

export function agentDefinition(id: string) {
  const scope = agentFolder(id);
  const file = safePath(scope, "instance.json");
  if (!existsSync(file)) return undefined;
  try {
    if (lstatSync(file).size > 65536) throw new Error();
    const data = AgentDefinitionSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    if (
      data.id !== id ||
      (id === "assistant" && data.profile !== "assistant") ||
      data.allowedPeers.includes(id)
    )
      throw new Error();
    return { ...data, scope };
  } catch {
    throw new ValidationError(`Invalid instance.json for ${id}`);
  }
}

export function agentDefinitionIds() {
  const ids = new Set(["assistant"]);
  for (const root of namedHomes) {
    const dir = safePath(orcHome(), root);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && AgentInstanceIdSchema.safeParse(entry.name).success)
        ids.add(entry.name);
    }
  }
  return [...ids];
}
