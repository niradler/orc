import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export function piExtension(
  pi: ExtensionAPI,
  config: {
    serverName: string;
    server?: { type: "http"; url: string; headers?: Record<string, string> };
    tools?: string[];
    plan: boolean;
  },
): void {
  if (config.server)
    pi.registerMcpServer(config.serverName, { ...config.server, exposure: "direct" });
  let plan = config.plan;
  let base: string[] = [];
  const refusal = (name: string) =>
    plan && ["edit", "write", "bash", "powershell"].includes(name)
      ? `ORC plan mode is read-only, so ${name} is blocked. Use read, grep, find or ls and present the plan instead of changing files.`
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
  pi.on("session_start", (event, ctx) => {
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
    const reason = refusal(event.toolName);
    if (reason) return { block: true, reason };
    if (plan && ["read", "grep", "find", "ls"].includes(event.toolName)) return undefined;
    const approved = await ctx.ui.confirm(
      "ORC tool approval",
      JSON.stringify({ tool: event.toolName, input: event.input }),
    );
    if (!approved) return { block: true, reason: "Denied by ORC permissions." };
    return undefined;
  });
}
