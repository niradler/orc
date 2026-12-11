import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type AgentDefinition,
  AgentDefinitionSchema,
  type AgentInventory,
} from "@orc/core/agent-instances";
import {
  type AgentFull,
  parseAgent,
  readAgent,
  renderAgentInstructions,
} from "@orc/core/agent-service";
import { AgentInstanceIdSchema, type AssistantSettings } from "@orc/core/chat";
import { loadConfig } from "@orc/core/config";
import { ConflictError, ValidationError } from "@orc/core/errors";
import { orcHome } from "@orc/core/home";
import { packageInstructionsForAgent } from "@orc/core/package-service";
import { ASSISTANT_PROFILE_TEMPLATE } from "./builtin-assistant.js";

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

function folder(id: string) {
  if (!AgentInstanceIdSchema.safeParse(id).success)
    throw new ValidationError("Invalid persistent agent ID.");
  return id === "assistant"
    ? safePath(orcHome(), id)
    : safePath(safePath(orcHome(), "assistants"), id);
}

export function agentDefinition(id: string) {
  const scope = folder(id);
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
  const dir = safePath(orcHome(), "assistants");
  return [
    "assistant",
    ...(existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true })
          .filter(
            (e) =>
              e.isDirectory() &&
              e.name !== "assistant" &&
              AgentInstanceIdSchema.safeParse(e.name).success,
          )
          .map((e) => e.name)
      : []),
  ];
}

export const BUILTIN_PROFILE = "orc-assistant/assistant";
export function requireProfile(profile: string, scope: string): AgentFull {
  if (profile === BUILTIN_PROFILE) {
    const path = "orc-assistant/.apm/agents/assistant.agent.md";
    const { fields, body } = parseAgent(ASSISTANT_PROFILE_TEMPLATE, path);
    return {
      id: profile,
      name: "Assistant",
      path,
      source: "package",
      description: fields.description,
      fields,
      raw: ASSISTANT_PROFILE_TEMPLATE,
      content: body,
    };
  }
  const entry = readAgent(profile, scope);
  if (!entry)
    throw new ValidationError(
      "Agent profile unavailable. Install the referenced package or profile first.",
    );
  return entry;
}

export function inventoryInstructions(profile: AgentFull) {
  if (profile.id === BUILTIN_PROFILE) return profile.content;
  return [
    renderAgentInstructions(profile),
    profile.source === "package" ? packageInstructionsForAgent(profile.path) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
export function inventoryTools(profile: AgentFull) {
  const tools = profile.fields.tools;
  if (tools === undefined) return undefined;
  if (typeof tools === "string") return tools.split(/[\s,]+/).filter(Boolean);
  return Array.isArray(tools) ? tools : Object.keys(tools).filter((k) => tools[k]);
}
function instanceProfile(id: string) {
  const definition = agentDefinition(id);
  if (!definition) throw new ValidationError("Unknown persistent agent.");
  return requireProfile(definition.profile, definition.scope);
}
export function agentProfileInstructions(id: string) {
  return inventoryInstructions(instanceProfile(id));
}
export function agentProfileTools(id: string) {
  return inventoryTools(instanceProfile(id));
}

export function agentInventory(): AgentInventory {
  const result: AgentInventory = { instances: [], invalid: [], folders: {} };
  for (const id of agentDefinitionIds()) {
    try {
      const current = agentDefinition(id);
      if (!current) {
        if (id !== "assistant") result.invalid.push(id);
        continue;
      }
      if (id !== "assistant") requireProfile(current.profile, current.scope);
      const { scope, ...definition } = current;
      result.folders[id] = scope;
      result.instances.push(definition);
    } catch {
      result.invalid.push(id);
    }
  }
  return result;
}

export function saveDefinition(input: AgentDefinition, previous?: AgentDefinition) {
  const data = AgentDefinitionSchema.parse(input);
  const scope = folder(data.id);
  const current = agentDefinition(data.id);
  if (current) {
    const { scope: _, ...saved } = current;
    if (
      !previous ||
      JSON.stringify(saved) !== JSON.stringify(AgentDefinitionSchema.parse(previous))
    )
      throw new ConflictError("Agent changed. Reload before saving.");
    if (data.profile !== saved.profile)
      throw new ConflictError("Create another instance to change the profile.");
  } else if (previous) throw new ConflictError("Agent no longer exists.");
  if (data.allowedPeers.includes(data.id))
    throw new ValidationError("An agent cannot grant itself peer access.");
  if (data.id !== "assistant") requireProfile(data.profile, scope);
  else if (data.profile !== "assistant") throw new ValidationError("Reserved Assistant profile.");
  mkdirSync(scope, { recursive: true, mode: 0o700 });
  const path = safePath(scope, "instance.json");
  const temp = current ? join(scope, `.instance-${crypto.randomUUID()}.tmp`) : path;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  if (current) renameSync(temp, path);
  return data;
}

export function saveAgentSettings(id: string, settings: AssistantSettings) {
  const current = agentDefinition(id);
  if (!current) throw new ValidationError("Unknown persistent agent.");
  const { scope, ...previous } = current;
  saveDefinition({ ...previous, settings }, previous);
}

export function bootstrapAssistant() {
  if (!agentDefinition("assistant"))
    saveDefinition(
      AgentDefinitionSchema.parse({
        id: "assistant",
        profile: "assistant",
        settings: loadConfig().assistant ?? {},
        routines: ["morning-brief", "memory-digest"],
      }),
    );
  const manifest = safePath(folder("assistant"), "apm.yml");
  if (!existsSync(manifest))
    writeFileSync(
      manifest,
      "name: orc-assistant\nversion: 1.0.0\ndescription: Personal ORC Assistant\n",
      { flag: "wx", mode: 0o600 },
    );
}
