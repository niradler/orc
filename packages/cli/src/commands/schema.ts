import { loadConfig, resolveApiBase } from "@orcai/core/config";
import { Command } from "commander";
import { commandError } from "../output.js";

const RESOURCES = [
  "task",
  "memory",
  "job",
  "project",
  "session",
  "skill",
  "flow",
  "agent",
  "package",
] as const;

function apiBase(): string {
  try {
    return resolveApiBase();
  } catch {
    return "http://127.0.0.1:7700";
  }
}

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const secret =
    process.env.ORC_API_SECRET ??
    (() => {
      try {
        return loadConfig().api.secret;
      } catch {
        return undefined;
      }
    })();
  if (secret) headers.Authorization = `Bearer ${secret}`;
  return headers;
}

const SCHEMA_MAP: Record<string, string[]> = {
  task: ["Task", "CreateTask", "UpdateTask", "Comment", "TaskLink"],
  memory: ["Memory", "CreateMemory", "UpdateMemory"],
  job: ["Job", "CreateJob", "UpdateJob", "JobRun", "JobRunLog"],
  project: ["Project", "CreateProject", "UpdateProject", "ProjectComment"],
  session: ["Session", "SessionDetail"],
  skill: ["SkillFull", "SkillMeta", "CreateSkill"],
  flow: ["FlowFull", "FlowMeta", "CreateFlow", "FlowRun"],
  agent: ["AgentFull", "AgentProfile"],
  package: ["ApmPackage", "ApmPackageFull"],
};

export function schemaCommand() {
  const cmd = new Command("schema")
    .description("Show resource schemas from the OpenAPI spec (requires running API)")
    .argument("[resource]", `Resource name: ${RESOURCES.join(", ")}`)
    .option("--list", "List available schema names")
    .action(async (resource?: string, opts?: { list?: boolean }) => {
      let res: Response;
      try {
        res = await fetch(`${apiBase()}/openapi.json`, {
          headers: authHeaders(),
        });
      } catch {
        return commandError("Cannot connect to orc API. Is it running? (orc api or orc daemon)");
      }

      if (!res.ok) return commandError(`API error: ${res.status}`);
      const spec = (await res.json()) as {
        components?: { schemas?: Record<string, unknown> };
      };
      const schemas = spec.components?.schemas;
      if (!schemas) return commandError("No schemas found in OpenAPI spec.");

      if (opts?.list || !resource) {
        console.log("Available schemas:");
        for (const name of Object.keys(schemas).sort()) {
          console.log(`  ${name}`);
        }
        return;
      }

      const key = resource.toLowerCase();
      const names = SCHEMA_MAP[key];
      if (!names) {
        return commandError(`Unknown resource: ${resource}. Available: ${RESOURCES.join(", ")}`);
      }

      const result: Record<string, unknown> = {};
      for (const name of names) {
        if (schemas[name]) result[name] = schemas[name];
      }

      if (Object.keys(result).length === 0) {
        return commandError(`No schemas found for: ${resource}`);
      }

      console.log(JSON.stringify(result, null, 2));
    });

  return cmd;
}
