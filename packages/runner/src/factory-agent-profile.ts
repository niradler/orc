import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { backendSupportsToolAllowlist, chatBackendFor, hasBackend } from "@orcai/agent-runtime";
import { agentDefinition } from "@orcai/core/agent-instance-files";
import { readAgent, renderAgentInstructions } from "@orcai/core/agent-service";
import { selectedAssistantProvider } from "@orcai/core/assistant-runtime";
import { AssistantSettingsSchema } from "@orcai/core/chat";
import { loadConfig } from "@orcai/core/config";
import type { FlowNode } from "@orcai/core/flow";
import { orcHome } from "@orcai/core/home";
import { packageRevision, readPackage } from "@orcai/core/package-service";
import { providerForAgent, readProviderSettings } from "@orcai/core/provider-service";
import { renderSkillInstructions } from "@orcai/core/skill-service";
import { getSqlite } from "@orcai/db/client";
import { SkillHistory } from "@orcai/db/skill-history";

export function resolveFactoryAgent(node: FlowNode, projectId: string, workspace?: string) {
  const db = getSqlite();
  const project = db
    .query<{ scope: string | null; name: string }, [string]>(
      "SELECT scope,name FROM projects WHERE id=?",
    )
    .get(projectId);
  if (!project) throw new Error("Unknown agent project");
  const cwd = workspace ?? project.scope ?? process.cwd();
  const config = loadConfig();
  const assistant = node.agent === "$assistant";
  const definition = assistant ? agentDefinition("assistant") : undefined;
  const settings = definition?.settings ?? AssistantSettingsSchema.parse(config.assistant ?? {});
  const selected = assistant ? selectedAssistantProvider(settings) : undefined;
  if (assistant && !selected) throw new Error("Configure an enabled Assistant provider");
  // The router runs with an enforced empty allowlist; fall back to a capable provider
  // when the chat assistant's agent cannot enforce it.
  const capable = (agent: string) => backendSupportsToolAllowlist(chatBackendFor(agent));
  let routerProvider = selected;
  if (assistant && selected && !capable(selected.agent)) {
    routerProvider = readProviderSettings()
      .providers.filter((p) => p.enabled && capable(p.agent))
      .sort((a, b) => Number(b.agent === "claude") - Number(a.agent === "claude"))[0];
    if (!routerProvider)
      throw new Error(
        "The Assistant router needs an enabled Claude or Pi provider to enforce its tool allowlist",
      );
  }
  const candidate = routerProvider
    ? chatBackendFor(routerProvider.agent)
    : (node.backend ?? config.agent_loop.default_backend);
  const backend =
    candidate === "codex" && !config.agent_loop.acp_commands?.codex ? "codex-cli" : candidate;
  if (!hasBackend(backend) && !config.agent_loop.acp_commands?.[backend])
    throw new Error(`Unknown worker backend ${backend}`);
  const provider = providerForAgent(
    routerProvider?.agent ?? backend.replace(/-cli$/, ""),
    routerProvider?.id,
  );
  const profile = node.agent && !assistant ? readAgent(node.agent, cwd) : null;
  if (node.agent && !assistant && !profile)
    throw new Error(`Agent profile ${node.agent} is unavailable`);
  if ((assistant || profile?.fields.tools) && !backendSupportsToolAllowlist(backend))
    throw new Error(`Backend ${backend} cannot enforce the tool allowlist`);
  let revision = "";
  if (profile?.source === "package") {
    const pkg = readPackage(profile.id.split("/")[0] ?? "");
    if (pkg?.format !== "apm" || pkg.warnings.length)
      throw new Error(`Check APM package readiness for ${profile.id}`);
    const deps = pkg.manifest.dependencies as { apm?: unknown[] } | undefined;
    if (deps?.apm?.length) {
      // The ORC package installer records local package paths in the workspace manifest.
      const path = join(cwd, "apm.yml");
      const manifest = existsSync(path)
        ? (Bun.YAML.parse(readFileSync(path, "utf8")) as { dependencies?: { apm?: unknown[] } })
        : null;
      const installed = manifest?.dependencies?.apm;
      if (
        !Array.isArray(installed) ||
        !installed.some(
          (value) => typeof value === "string" && resolve(cwd, value) === resolve(pkg.path),
        ) ||
        !existsSync(join(cwd, "apm_modules"))
      )
        throw new Error(`Install APM dependencies for ${profile.id} in the project workspace`);
    }
    revision = packageRevision(pkg);
  }
  const skill = node.skill ? new SkillHistory(db).read(node.skill, projectId) : null;
  if (node.skill && !skill) throw new Error(`Missing skill ${node.skill}`);
  const assistantScope = assistant
    ? (db
        .query<{ scope: string | null }, [string]>("SELECT scope FROM projects WHERE id=?")
        .get(config.assistant_state?.project_id ?? "")?.scope ?? join(orcHome(), "assistant"))
    : undefined;
  const assistantProfile = assistantScope ? readAgent("assistant", assistantScope) : null;
  const instructions = [
    assistantProfile ? renderAgentInstructions(assistantProfile) : "",
    skill && "metadata" in skill ? renderSkillInstructions(skill) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const model =
    (node.model ??
      profile?.fields.model ??
      (assistant && routerProvider === selected ? settings.model : "")) ||
    provider?.model ||
    undefined;
  const autoApprove = !assistant && config.agent_loop.worker_auto_approve;
  const hash = createHash("sha256")
    .update(
      JSON.stringify([
        backend,
        model,
        provider?.id,
        provider?.executable,
        autoApprove,
        profile?.raw,
        revision,
        instructions,
      ]),
    )
    .digest("hex");
  if (node.reference_hash && node.reference_hash !== hash)
    throw new Error("Agent configuration changed since preview. Review the flow again.");
  return {
    backend,
    model,
    hash,
    instructions,
    assistant,
    project: project.name,
    providerId: provider?.id,
    autoApprove,
  };
}
