import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentDefinition,
  agentDefinitionIds,
  agentFolder,
  safePath,
} from "@orcai/core/agent-instance-files";
import {
  type AgentDefinition,
  AgentDefinitionSchema,
  type AgentInventory,
} from "@orcai/core/agent-instances";
import {
  type AgentFull,
  parseAgent,
  readAgent,
  renderAgentInstructions,
} from "@orcai/core/agent-service";
import { BUILTIN_PROFILE } from "@orcai/core/assistant-runtime";
import type { AssistantSettings } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import { ConflictError, ValidationError } from "@orcai/core/errors";
import { packageInstructionsForAgent } from "@orcai/core/package-service";
import { getSqlite } from "@orcai/db/client";
import { ASSISTANT_PROFILE_TEMPLATE } from "./builtin-assistant.js";

export { agentDefinition, agentDefinitionIds, safePath } from "@orcai/core/agent-instance-files";

export { BUILTIN_PROFILE };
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
  const result: AgentInventory = { instances: [], invalid: [], folders: {}, channelSessions: {} };
  const sessions = getSqlite()
    .query<{ owner: string; id: string; title: string; status: string; platform: string }, []>(
      `SELECT json_extract(t.data,'$.assistant.id') AS owner, g.id, coalesce(g.display_title,g.title,g.id) AS title, g.status, b.platform
       FROM gateway_sessions g JOIN bridge_chats b ON b.id=g.chat_id JOIN chat_threads t ON t.id=g.spawned_from_session_id
       WHERE substr(g.chat_id,1,10)='["channel"' AND json_extract(t.data,'$.assistant.id') IS NOT NULL ORDER BY g.updated_at DESC LIMIT 200`,
    )
    .all();
  for (const { owner, ...session } of sessions)
    result.channelSessions[owner] = [...(result.channelSessions[owner] ?? []), session];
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
  const scope = agentFolder(data.id);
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
        routines: ["morning-brief", "memory-digest", "heartbeat"],
      }),
    );
  const manifest = safePath(agentFolder("assistant"), "apm.yml");
  if (!existsSync(manifest))
    writeFileSync(
      manifest,
      "name: orc-assistant\nversion: 1.0.0\ndescription: Personal ORC Assistant\n",
      { flag: "wx", mode: 0o600 },
    );
}
