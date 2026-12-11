import type { ChannelService } from "@orc/channels";
import { type ChannelSend, targetAccepts } from "@orc/core/channels";
import { getSqlite } from "@orc/db/client";
import { appendMessage, updateMessageMetadata } from "./store.js";

type Delivery = {
  state: "queued" | "editing" | "accepted" | "held" | "failed" | "cancelled";
  revision: number;
  sender: string;
  route: string;
  project: string;
  destination: { connection: string; target: string; chat_id: string; thread_id?: string };
  receipt?: string;
  attempt: number;
  // Only GitHub uses a prefixed reply. Other channels reuse the stored text.
  rendered?: string;
  controls?: ChannelSend["overrides"];
};

function authorized(service: ChannelService, d: Delivery, chat: string, session: string) {
  const { connection, target, chat_id, thread_id } = d.destination;
  const current = service.connections().find((c) => c.id === connection);
  if (!current?.enabled || current.revision !== d.revision || !service.publicProject(d.project))
    return false;
  const recipient = current.targets.find((t) => t.id === target);
  const route = current.routes.find((r) => r.id === d.route);
  if (
    !recipient?.inbound ||
    !recipient.outbound ||
    !targetAccepts(recipient, chat_id, thread_id, d.sender) ||
    !route?.enabled ||
    route.action.type !== "assistant" ||
    !(recipient.project_ids.length
      ? recipient.project_ids.includes(d.project)
      : route.action.project_id === d.project)
  )
    return false;
  if (
    current.provider === "github" &&
    (current.config.repository !== chat_id ||
      service.list().find((c) => c.id === connection)?.identity?.id !== d.sender)
  )
    return false;
  return !!getSqlite()
    .query(`SELECT 1 FROM bridge_chats b JOIN gateway_sessions s ON b.id=s.chat_id AND b.session_id=s.id
 JOIN projects p ON p.id=s.project_id WHERE b.id=? AND s.id=? AND b.project_id=? AND s.project_id=? AND p.status='active' AND s.status<>'stopped'`)
    .get(chat, session, d.project, d.project);
}

async function deliver(
  service: ChannelService,
  id: string,
  chat: string,
  session: string,
  text: string,
  d: Delivery,
  edit?: string,
) {
  const allowed = () => authorized(service, d, chat, session);
  const mark = async (state: Delivery["state"]) => {
    d.state = state;
    await updateMessageMetadata(id, { channelDelivery: d });
    return state === "accepted";
  };
  if (!allowed()) return mark("cancelled");
  const message = { text: d.rendered ?? text, format: "markdown" as const, links: [] };
  const overrides = d.controls;
  if (edit) {
    // A crash after the edit begins has an uncertain outcome. Never issue a second send.
    d.receipt = edit;
    await mark("editing");
    if (!allowed()) return mark("cancelled");
    const receipt = await service
      .edit(edit, { message, project_id: d.project, ...(overrides ? { overrides } : {}) })
      .catch(() => null);
    if (receipt?.status === "accepted") return mark("accepted");
    if (receipt?.status !== "failed") return mark("held");
  }
  if (!allowed()) return mark("cancelled");
  // Replay a known rejection once. The same attempt always uses the same receipt key.
  if (d.state === "failed") d.attempt++;
  await mark("queued");
  if (!allowed()) return mark("cancelled");
  const sent = await service
    .send(
      {
        ...d.destination,
        project_id: d.project,
        message,
        ...(overrides ? { overrides } : {}),
        idempotency_key: `assistant-reply:${id}:${d.attempt}`,
      },
      true,
      allowed,
    )
    .catch(() => null);
  if (sent) d.receipt = sent.id;
  return mark(
    sent?.status === "accepted" ? "accepted" : sent?.status === "failed" ? "failed" : "held",
  );
}

export async function deliverAssistantReply(
  service: ChannelService,
  chat: string,
  session: string,
  text: string,
  scope: Omit<Delivery, "state" | "attempt">,
  overrides?: ChannelSend["overrides"],
  edit?: string,
) {
  const delivery: Delivery = {
    ...scope,
    state: "queued",
    attempt: 0,
    ...(overrides ? { controls: overrides } : {}),
  };
  const id = await appendMessage({
    chatKey: chat,
    gatewaySessionId: session,
    direction: "out",
    role: "assistant",
    text,
    threadId: scope.destination.thread_id,
    metadata: { channelDelivery: delivery },
  });
  return deliver(service, id, chat, session, text, delivery, edit);
}

/** Resume only completed replies. No model, route dispatch or ambiguous edit replay. */
export async function recoverAssistantReplies(service: ChannelService) {
  const rows = getSqlite()
    .query<
      { id: string; chat_id: string; gateway_session_id: string; text: string; metadata: string },
      []
    >(`
 SELECT id,chat_id,gateway_session_id,text,metadata FROM bridge_messages
 WHERE role='assistant' AND direction='out' AND json_valid(metadata)
 AND (json_extract(metadata,'$.channelDelivery.state')='queued'
 OR (json_extract(metadata,'$.channelDelivery.state')='failed' AND json_extract(metadata,'$.channelDelivery.attempt')=0))
 ORDER BY rowid LIMIT 100`)
    .all();
  for (const row of rows) {
    const d = JSON.parse(row.metadata).channelDelivery as Delivery;
    await deliver(service, row.id, row.chat_id, row.gateway_session_id, row.text, d);
  }
}
