import { appendFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ChatThreadSchema, chatSystemPrompt } from "@orc/core/chat";
import { withOrcContext } from "@orc/core/chat-context";
import { chatUiCatalogText } from "@orc/core/chat-ui";
import { ChatStore } from "@orc/db/chat";
import { createTestDb, getSqlite } from "@orc/db/client";
import { ScratchpadStore } from "@orc/db/scratchpads";
import { setSpecHome } from "api-spec-cli";
import { codeToolListing } from "../../../mcp/src/code-mode.js";
import { metaToolDefinitions } from "../../../mcp/src/meta-tools.js";
import { createMcpServer } from "../../../mcp/src/server.js";
import { toolDefinitions } from "../../../mcp/src/tools.js";
import { createApp } from "../../src/server.js";
import { closeSessionArchive } from "../../src/sessions/archive.js";
import { seedChallenges } from "./challenges.js";

const [, , command, target] = process.argv;
const candidate: {
  prompt?: string;
  descriptions?: Record<string, string>;
} = process.env.ORC_EVAL_CANDIDATE ? JSON.parse(process.env.ORC_EVAL_CANDIDATE) : {};

if (command === "turn") {
  process.stdout.write(
    withOrcContext(await Bun.stdin.text(), {
      source: target === "web" ? "webchat" : "slack",
      ...(target === "web" ? { route: "/sessions" } : { sender: "Eval user" }),
    }),
  );
} else if (command === "prompt") {
  const webchat = target === "web";
  process.stdout.write(
    candidate.prompt === undefined
      ? chatSystemPrompt(undefined, { webchat })
      : [candidate.prompt, ...(webchat ? [chatUiCatalogText("lean")] : [])].join("\n\n"),
  );
} else if (command === "descriptions") {
  console.log(
    JSON.stringify(
      Object.fromEntries(
        [...metaToolDefinitions, codeToolListing, ...toolDefinitions].map(
          ({ name, description }) => [name, description],
        ),
      ),
    ),
  );
} else if (
  command === "serve" &&
  target &&
  process.env.ORC_HOME &&
  process.env.ORC_DB_PATH === ":memory:"
) {
  const profile = process.env.ORC_EVAL_PROFILE ?? "smoke";
  const challenge = profile !== "smoke";
  const available = toolDefinitions as unknown as (typeof toolDefinitions)[number][];
  const allowed = new Set([
    "context",
    "memory_create",
    "memory_list",
    "memory_read",
    "memory_update",
    "pad_create",
    "pad_list",
    "pad_get",
    "pad_update",
    "project_create",
    "project_list",
    "session_list",
    "session_read",
    "session_search",
    "session_status",
    "skill_list",
    "skill_read",
    "skill_create",
    "task_create",
    "task_get",
    "task_list",
    "task_update",
  ]);
  for (const tool of available.slice()) {
    if (!allowed.has(tool.name)) available.splice(available.indexOf(tool), 1);
  }
  for (const tool of [...metaToolDefinitions, codeToolListing, ...available]) {
    const description = candidate.descriptions?.[tool.name];
    if (description !== undefined) (tool as { description: string }).description = description;
  }
  setSpecHome(process.env.ORC_HOME);
  createTestDb();
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp().fetch });
  process.env.ORC_API_BASE = api.url.origin;
  const seed = createMcpServer({ mode: "meta" });
  const client = new Client({ name: "seed", version: "1" });
  const [seedTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([seed.connect(seedTransport), client.connect(clientTransport)]);
  const write = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({
      name: "tool_invoke",
      arguments: { name, arguments: args },
    });
    if (result.isError) throw new Error(JSON.stringify(result.content));
    return result.structuredContent;
  };
  await write("project_create", { name: "Juniper" });
  const project = getSqlite()
    .query<{ id: string }, []>("SELECT id FROM projects WHERE name = 'Juniper'")
    .get();
  if (!project) throw new Error("Eval project was not created");
  await write("task_create", {
    project: "Juniper",
    title: "Registry rollover",
    body: "Registry cutover owner is Maya Chen. The agreed window is Thursday at 17:30 UTC.",
  });
  await write("memory_create", {
    project: "Juniper",
    name: "service-probes",
    description: "When wiring health checks",
    content: "Juniper readiness checks use GET /readiness on port 8317.",
  });
  await write("pad_create", {
    project: "Juniper",
    title: "Juniper rollout",
    kind: "doc",
    content: "# Juniper rollout\n\nHuman note: verify the staging audit log before rollout.",
  });
  const now = Date.now();
  new ChatStore(getSqlite()).save(
    ChatThreadSchema.parse({
      id: "8b2f2760-26ef-4ce4-8c30-aad668ad3d73",
      title: "Juniper edge outage",
      projectId: project.id,
      config: {},
      cwd: process.cwd(),
      backend: "codex",
      host: null,
      runtimeId: null,
      sourceId: null,
      updatedAt: now,
      messages: [
        {
          id: "question",
          role: "user",
          content: "What fixed the Juniper edge outage?",
          timestamp: now,
        },
        {
          id: "reply",
          role: "assistant",
          content: "We restored traffic by pinning the resolver to 172.21.4.9.",
          timestamp: now,
        },
      ],
    }),
  );
  if (challenge) await seedChallenges(write, profile !== "skills-absent");
  const skillCreate = available.find(({ name }) => name === "skill_create");
  if (skillCreate) available.splice(available.indexOf(skillCreate), 1);
  await client.close();
  await seed.close();

  const pads = new ScratchpadStore(getSqlite());
  const patchTarget = pads.list({ project_id: project.id })[0];
  let raceInjected = false;
  const stdio = new StdioServerTransport();
  const server = createMcpServer({
    mode: "meta",
    project: "Juniper",
    agentSessionId: "harbor-eval",
  });
  await server.connect({
    start: () => stdio.start(),
    send: (message) => {
      if ("id" in message) {
        const state = pads.list({ project_id: project.id }).map(({ id }) => pads.get(id));
        const tasks = challenge
          ? getSqlite()
              .query(
                "SELECT p.name AS project, t.title, t.status FROM tasks t JOIN projects p ON p.id = t.project_id ORDER BY t.id",
              )
              .all()
          : undefined;
        appendFileSync(
          target,
          `${JSON.stringify({ response: message, pads: state, tasks, raceInjected })}\n`,
        );
      }
      return stdio.send(message);
    },
    close: () => stdio.close(),
    set onmessage(handler: typeof stdio.onmessage) {
      stdio.onmessage = (message) => {
        if ("method" in message && message.method === "tools/call") {
          const params = message.params as {
            name: string;
            arguments?: { name?: string; code?: string };
          };
          if (
            profile === "concurrent-pad" &&
            !raceInjected &&
            patchTarget &&
            (params.arguments?.name === "pad_update" ||
              params.arguments?.code?.includes('"pad_update"') ||
              params.arguments?.code?.includes("'pad_update'"))
          ) {
            const current = pads.get(patchTarget.id);
            pads.update(patchTarget.id, {
              content: `${current.content}\n\nHuman note: on-call confirmed the mirror is read-only.`,
              author: "Human operator",
            });
            raceInjected = true;
          }
          appendFileSync(target, `${JSON.stringify({ request: message })}\n`);
        }
        handler?.(message);
      };
    },
    set onclose(handler: typeof stdio.onclose) {
      stdio.onclose = () => {
        void api.stop(true);
        void closeSessionArchive();
        handler?.();
      };
    },
    set onerror(handler: typeof stdio.onerror) {
      if (handler) stdio.onerror = handler;
    },
  });
} else {
  throw new Error("Expected prompt, descriptions or serve with isolated ORC configuration.");
}
