import { ForbiddenError, ValidationError } from "@orcai/core/errors";
import {
  SessionAssociationSchema,
  SessionTool,
  SessionUpdateSchema,
} from "@orcai/core/session-messages";
import { z } from "zod";
import { orcApi } from "./api-client.js";
import { defineTool } from "./define-tool.js";
import type { ToolOptions } from "./tools.js";

const sessionUpdateToolSchema = SessionUpdateSchema.omit({ association: true }).extend({
  session_id: z
    .string()
    .min(1)
    .max(200)
    .describe("Session id from session_start, session_list or session_status."),
});
const sessionAssociateToolSchema = SessionAssociationSchema.extend({
  session_id: z.string().min(1).max(200).optional().describe("Defaults to the calling session."),
});
const sessionAttachmentToolSchema = z.object({ path: z.string().min(1).max(4096) }).strict();

function patchSession(session: string, body: Record<string, unknown>, options: ToolOptions) {
  return orcApi<{ id: string }>("PATCH", `/sessions/live/${encodeURIComponent(session)}`, {
    body,
    ...(options.agentSessionId ? { headers: { "X-ORC-Session": options.agentSessionId } } : {}),
  });
}

export const sessionTools = [
  defineTool(
    {
      name: SessionTool.session_update,
      projectDefault: false,
      description:
        "Update a session's title, hidden state, or ORC chat settings (model, effort, permission_mode, send_while_running). Only change permissions for a direct child, up to your own level. Use session_associate to attach tasks, GitHub issues or pull requests.",
      inputSchema: sessionUpdateToolSchema,
    },
    async ({ session_id, ...patch }, options) => {
      if (patch.permission_mode && !options.agentSessionId?.trim())
        throw new ForbiddenError("Changing permissions requires an identified parent session");
      return patchSession(session_id, patch, options);
    },
  ),
  defineTool(
    {
      name: SessionTool.session_associate,
      description:
        "Attach or detach a task, GitHub issue or GitHub pull request. GitHub items can be attached directly by URL.",
      inputSchema: sessionAssociateToolSchema,
    },
    async ({ session_id, ...association }, options) => {
      const session = session_id ?? (options.coordinatorSessionId ? null : options.agentSessionId);
      if (!session) throw new ValidationError("Specify the session for this association");
      const linked = await patchSession(session, { association }, options);
      return { session_id: linked.id, ...association };
    },
  ),
  defineTool(
    {
      name: SessionTool.session_attach,
      requiresSession: true,
      description:
        "Attach a workspace image or UTF-8 file up to 800 KB to this reply. Images appear inline and in the Inspector. For text, include the returned Markdown link in your reply.",
      inputSchema: sessionAttachmentToolSchema,
    },
    async ({ path }, options) => {
      const session = options.agentSessionId;
      if (!session || options.coordinatorSessionId)
        throw new ForbiddenError("Attach files from a session-bound MCP connection");
      const query = new URLSearchParams({ session_id: session, target: path });
      const result = await orcApi("GET", `/desktop-preview/attachment?${query}`);
      return { session_id: session, status: "completed", result };
    },
  ),
] as const;
