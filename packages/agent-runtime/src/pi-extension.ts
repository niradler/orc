import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { registerPiAssistantTools } from "./pi-assistant-tools.js";

export function piExtension(
  pi: ExtensionAPI,
  config: {
    serverName: string;
    server?: { type: "http"; url: string; headers?: Record<string, string> };
    tools?: string[];
    plan: boolean;
    isolatedTools?: boolean;
  },
  readOnlyShell: (command: string) => boolean,
  registerAssistantTools: typeof registerPiAssistantTools,
): void {
  if (config.server && !config.isolatedTools)
    pi.registerMcpServer(config.serverName, { ...config.server, exposure: "direct" });
  let plan = config.plan;
  let base: string[] = [];
  const refusal = (name: string, command?: unknown) =>
    plan &&
    (["edit", "write", "powershell"].includes(name) ||
      (name === "bash" && command !== undefined && !readOnlyShell(String(command))))
      ? `ORC plan mode is read-only, so ${name === "bash" ? "this bash command" : name} is blocked. Use read, grep, find, ls or a read-only shell command such as git status, git log, git diff or rg, and present the plan instead of changing files.`
      : config.tools &&
          !config.tools.includes(name) &&
          !(config.server && name.startsWith(`mcp__${config.serverName}__`))
        ? `${name} is outside this session's ORC tool allowlist.`
        : undefined;
  const restrict = () =>
    pi.setActiveTools(
      [
        ...new Set([
          ...pi.getActiveTools(),
          ...base,
          ...(config.tools ?? []),
          ...(plan ? ["read", "grep", "find", "ls"] : []),
        ]),
      ].filter((name) => !refusal(name)),
    );
  const connected = async () => {
    const deadline = Date.now() + 10_000;
    while (config.server && Date.now() < deadline) {
      if (pi.getAllTools().some((tool) => tool.name.startsWith(`mcp__${config.serverName}__`)))
        return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return !config.server;
  };
  pi.registerCommand("orc-adapter-check", {
    description: "Check the ORC session bridge",
    handler: async (_args, ctx) => {
      const ready = await connected();
      ctx.ui.notify(
        ready ? "orc-adapter-ready" : "orc-adapter-mcp-failed",
        ready ? "info" : "error",
      );
    },
  });
  pi.registerCommand("orc-permission-mode", {
    description: "Apply the ORC permission mode",
    handler: async (args) => {
      plan = args.trim() === "plan";
      restrict();
    },
  });
  pi.on("session_start", async (event, ctx) => {
    if (config.server && config.isolatedTools) await registerAssistantTools(pi, config.server);
    base = pi.getActiveTools();
    restrict();
    if (event.reason === "reload") ctx.ui.notify("orc-adapter-reloaded", "info");
  });
  pi.on("before_agent_start", () => {
    restrict();
  });
  const blockReplacement = (_event: unknown, ctx: ExtensionContext) => {
    ctx.ui.notify("orc-adapter-session-replacement-blocked", "error");
    return { cancel: true };
  };
  pi.on("session_before_switch", blockReplacement);
  pi.on("session_before_fork", blockReplacement);
  pi.on("session_before_tree", blockReplacement);
  pi.on("tool_call", async (event, ctx) => {
    const reason = refusal(
      event.toolName,
      event.toolName === "bash" ? (event.input.command ?? "") : undefined,
    );
    if (reason) return { block: true, reason };
    if (config.isolatedTools && event.toolName.startsWith(`mcp__${config.serverName}__`))
      return undefined;
    if (plan && ["read", "grep", "find", "ls", "bash"].includes(event.toolName)) return undefined;
    const approved = await ctx.ui.confirm(
      "ORC tool approval",
      JSON.stringify({ tool: event.toolName, input: event.input }),
    );
    if (!approved) return { block: true, reason: "Denied by ORC permissions." };
    return undefined;
  });
}
