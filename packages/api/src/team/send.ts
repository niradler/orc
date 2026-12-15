import { peerRpc } from "@orcai/agent-runtime";
import { ConflictError, ForbiddenError, ValidationError } from "@orcai/core/errors";
import type { TeamRequest } from "@orcai/core/team";
import { ChatStore } from "@orcai/db/chat";
import { getSqlite } from "@orcai/db/client";
import { z } from "zod";
import { audit, hasConnection, hash, localId, outgoing, seconds } from "./access.js";
import type { TaskRow } from "./tasks.js";

export const peerTaskSchema = z.object({
  id: z.string().max(64),
  contextId: z.uuid(),
  status: z.object({
    state: z.enum(["TASK_STATE_WORKING", "TASK_STATE_FAILED", "TASK_STATE_COMPLETED"]),
  }),
  artifacts: z
    .array(
      z.object({
        artifactId: z.string().max(64).optional(),
        parts: z.array(z.object({ text: z.string().max(8000) })).length(1),
      }),
    )
    .length(1)
    .optional(),
});
function privateThread(session: string) {
  // Only the primary conversation is created by ChatStore.saveAssistant with a startedOrder.
  const thread = new ChatStore(getSqlite()).latestAssistant("assistant");
  return thread?.id === session && thread.assistant?.startedOrder && !thread.assistant.handoff
    ? thread
    : undefined;
}
export function teamTool(session: string | undefined) {
  if (!session || !hasConnection()) return;
  if (!privateThread(session)) return;
  return async (input: TeamRequest, signal: AbortSignal) => {
    const db = getSqlite();
    const thread = privateThread(session);
    const turn = thread?.turn?.status === "running" ? thread.turn.runId : undefined;
    if (!turn) throw new ForbiddenError("A conversation turn is required.");
    const { connection: c, token, verifyConnection } = await outgoing(input.peer);
    const origin = JSON.stringify({
      session,
      turn,
      target: c.peer,
      source: localId(),
      agent: input.agent,
    });
    const data = {
      source: localId(),
      sender: "assistant",
      target: c.peer,
      agent: input.agent,
      project: input.project,
      action: input.action,
      conversation: hash(session + c.peer),
      message: input.message,
      hop: 1,
    };
    const digest = hash(JSON.stringify(data));
    const existing = input.request_id
      ? db
          .query<TaskRow, [string, string]>(
            "SELECT * FROM team_tasks WHERE direction='out' AND peer=? AND request_id=?",
          )
          .get(c.peer, input.request_id)
      : db
          .query<TaskRow, [string, string, string]>(
            "SELECT * FROM team_tasks WHERE direction='out' AND peer=? AND origin=? AND digest=?",
          )
          .get(c.peer, origin, digest);
    if (
      (input.request_id && !existing) ||
      (existing &&
        (JSON.parse(existing.origin).session !== session ||
          existing.digest !== digest ||
          existing.updated < seconds() - 86400))
    )
      throw new ConflictError("Request unavailable in this conversation.");
    const requestId = existing?.request_id ?? crypto.randomUUID();
    if (!existing) {
      db.run(
        "INSERT INTO team_tasks(direction,peer,request_id,id,origin,digest,state,created,updated) VALUES('out',?,?,?,?,?,'PENDING',?,?)",
        [c.peer, requestId, crypto.randomUUID(), origin, digest, seconds(), seconds()],
      );
      audit("sent", localId(), [c.peer, requestId], { session, turn, agent: input.agent });
    }
    const receipt = {
      peer: c.name,
      installation: c.peer,
      agent: input.agent,
      project: input.project,
      request_id: requestId,
    };
    let remote = existing?.result;
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline && !signal.aborted) {
      verifyConnection();
      const method = remote ? "GetTask" : "SendMessage";
      const params = remote
        ? { id: remote }
        : {
            configuration: { returnImmediately: true },
            message: { messageId: requestId, role: "ROLE_USER", parts: [{ data }] },
          };
      let response: Awaited<ReturnType<typeof peerRpc>>;
      try {
        response = await peerRpc(c.url, token, requestId, method, params, signal);
      } catch {
        break;
      }
      verifyConnection();
      if (response.status !== 200) {
        audit("unavailable", localId(), [c.peer, requestId], { status: response.status });
        return JSON.stringify({
          ...receipt,
          status:
            response.status === 401 || response.status === 403 ? "access denied" : "unavailable",
          task: remote,
        });
      }
      const packet = z
        .object({
          jsonrpc: z.literal("2.0"),
          id: z.literal(requestId),
          result: remote ? peerTaskSchema : z.object({ task: peerTaskSchema }),
        })
        .parse(response.data);
      const result = "task" in packet.result ? packet.result.task : packet.result;
      if (result.contextId !== requestId || (remote && remote !== result.id))
        throw new ValidationError("Mismatched peer response.");
      remote = result.id;
      const state = result.status.state;
      db.run(
        "UPDATE team_tasks SET state=?,result=?,updated=? WHERE direction='out' AND request_id=? AND peer=? AND state NOT IN ('TASK_STATE_COMPLETED','TASK_STATE_FAILED')",
        [state, remote, seconds(), requestId, c.peer],
      );
      if (state !== "TASK_STATE_WORKING") {
        audit("reply", localId(), [c.peer, requestId, remote], { state, session, turn });
        return JSON.stringify({
          ...receipt,
          status: state,
          task: remote,
          untrusted_peer_reply: result.artifacts?.[0]?.parts[0]?.text,
        });
      }
      await Bun.sleep(750);
    }
    audit("pending", localId(), [c.peer, requestId]);
    return JSON.stringify({
      ...receipt,
      status: "pending or offline",
      task: remote,
      retry: "Repeat the same arguments with this request_id.",
    });
  };
}
