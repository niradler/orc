import { PassThrough, Writable } from "node:stream";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { MCP_MODES } from "@orcai/core/mcp-settings";
import { z } from "zod";
import { type McpCaller, runAsCaller } from "./caller.js";
import { createMcpServer, parseToolSelection } from "./server.js";
import { agentSessionFromEnv } from "./tools.js";

const value = z.string().max(4096);

export const McpBridgeHelloSchema = z
  .object({
    installation: z.uuid(),
    db: value,
    pid: z.number().int().positive(),
    cwd: value,
    active_project: value.optional(),
    mode: z.enum(MCP_MODES).optional(),
    include: z.string().max(8192).optional(),
    exclude: z.string().max(8192).optional(),
    env: z
      .object({
        ORC_SESSION_ID: value.optional(),
        CLAUDE_CODE_SESSION_ID: value.optional(),
        ORC_AGENT: value.optional(),
        CLAUDE_MODEL: value.optional(),
      })
      .strict(),
  })
  .strict();

export type McpBridgeHello = z.infer<typeof McpBridgeHelloSchema>;

class BridgeTransport extends StdioServerTransport {
  constructor(
    input: PassThrough,
    output: Writable,
    private readonly closed: () => void,
  ) {
    super(input, output);
  }

  override async close() {
    await super.close();
    this.closed();
  }
}

/** Runs the stdio server for a remote `orc mcp` process, over a byte stream it forwards. */
export function serveMcpBridge(
  hello: McpBridgeHello,
  send: (message: string, queued: number) => Promise<void>,
  closed: () => void,
) {
  const selection = parseToolSelection(hello);
  const caller: McpCaller = {
    env: hello.env,
    activeProject: hello.active_project,
    pid: hello.pid,
    cwd: hello.cwd,
  };
  const input = new PassThrough();
  const output = new Writable({
    decodeStrings: false,
    write(chunk, _encoding, done) {
      void send(String(chunk), output.writableLength).finally(() => done());
    },
  });
  runAsCaller(caller, () =>
    serveStdio(
      () =>
        createMcpServer({
          agentSessionId: agentSessionFromEnv(hello.env),
          selection,
          ...(hello.mode ? { mode: hello.mode } : {}),
        }),
      { transport: new BridgeTransport(input, output, closed) },
    ),
  );
  return {
    write: (chunk: Uint8Array) => runAsCaller(caller, () => input.write(chunk)),
    end: () => input.end(),
  };
}
