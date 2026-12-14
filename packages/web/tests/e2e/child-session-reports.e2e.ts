import { type APIRequestContext, expect, test } from "@playwright/test";
import { API_BASE, AUTH_HEADERS, repoRoot } from "./_helpers";

const asSession = (sessionId: string) => ({ ...AUTH_HEADERS, "X-ORC-Session": sessionId });

type Thread = {
  id: string;
  messages: { role: string; content: string }[];
};

type InboxMessage = {
  id: string;
  sender_session_id: string | null;
  body: string;
  state: string;
  delivered_via: string | null;
};

type Status = { session_id: string; status: string };

async function until<T>(
  read: () => Promise<T | undefined | null | false>,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function threadFromStream(text: string): Thread {
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const event = JSON.parse(line.slice(5)) as { type?: string; thread?: Thread };
    if (event.type === "thread" && event.thread) return event.thread;
  }
  throw new Error("The chat stream carried no thread event");
}

/** A human chat turn through the real chat endpoint (a person typing in a chat). */
async function chatTurn(request: APIRequestContext, content: string, threadId?: string) {
  const response = await request.post(`${API_BASE}/chat/stream`, {
    headers: AUTH_HEADERS,
    data: {
      ...(threadId ? { threadId } : { workspace: { cwd: repoRoot() } }),
      messages: [{ role: "user", content }],
    },
    timeout: 30_000,
  });
  expect(response.ok()).toBeTruthy();
  return threadFromStream(await response.text());
}

async function statusOf(request: APIRequestContext, id: string): Promise<Status> {
  const response = await request.get(`${API_BASE}/sessions/live/${id}/status`, {
    headers: AUTH_HEADERS,
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Status;
}

async function inbox(request: APIRequestContext, id: string): Promise<InboxMessage[]> {
  const response = await request.get(`${API_BASE}/sessions/live/${id}/messages`, {
    headers: AUTH_HEADERS,
  });
  expect(response.ok()).toBeTruthy();
  return ((await response.json()) as { messages: InboxMessage[] }).messages;
}

async function readThread(request: APIRequestContext, id: string): Promise<Thread> {
  const response = await request.get(`${API_BASE}/chat/threads/${id}`, { headers: AUTH_HEADERS });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as Thread;
}

const childCards = (messages: InboxMessage[], childId: string) =>
  messages.filter(
    (message) =>
      message.sender_session_id === childId && message.body.startsWith("[orc child-session"),
  );

/**
 * AC1-3 through the real API with the mock agent backend: a parent spawns a
 * child, the child's human-facing turns stay private, a parent-started turn
 * forwards once, and an idle parent is woken without a human message.
 */
test("@sanity a child reports to its parent only for parent-started turns and wakes an idle parent", async ({
  request,
}) => {
  test.setTimeout(90_000);
  const parent = await chatTurn(request, "Plan the release");

  const spawned = await request.post(`${API_BASE}/sessions/live/spawn`, {
    headers: asSession(parent.id),
    data: { prompt: "Draft the notes", notify: "auto" },
    timeout: 30_000,
  });
  expect(spawned.ok()).toBeTruthy();
  const child = (await spawned.json()) as Status;
  await until(
    async () => (await statusOf(request, child.session_id)).status === "idle",
    "the child finished its spawn turn",
  );

  // AC1: the spawn turn (parent-started) forwards exactly one card with the reply.
  const first = await until(async () => {
    const cards = childCards(await inbox(request, parent.id), child.session_id);
    return cards.length === 1 ? cards[0] : undefined;
  }, "the spawn turn forwarded one card");
  expect(first?.body).toContain("outcome=finished");
  expect(first?.body).toContain("Last reply:");

  // AC2: the child was told who spawned it and how to report back, with reply_to.
  const childThread = await readThread(request, child.session_id);
  const wrapper = childThread.messages.find((message) =>
    message.content.includes("You were spawned by session"),
  );
  expect(wrapper?.content).toContain(`You were spawned by session \`${parent.id}\``);
  expect(wrapper?.content).toContain("Messages typed in this chat are from a human");
  expect(wrapper?.content).toContain("report the result to the parent with session_send");
  expect(wrapper?.content).toContain(`"reply_to"`);

  // AC1: a human turn in the child's own chat is never forwarded.
  await chatTurn(request, "Just answer me here", child.session_id);
  await until(
    async () => (await statusOf(request, child.session_id)).status === "idle",
    "the child finished the human turn",
  );
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(childCards(await inbox(request, parent.id), child.session_id)).toHaveLength(1);

  // AC1/AC3: a parent message starts a child turn that forwards once and wakes
  // the idle parent (delivery marks the card delivered, with no human message).
  const sent = await request.post(`${API_BASE}/sessions/live/${child.session_id}/messages`, {
    headers: asSession(parent.id),
    data: { mode: "queue", body: "Please review the draft" },
    timeout: 30_000,
  });
  expect(sent.ok()).toBeTruthy();

  const delivered = await until(
    async () => {
      const cards = childCards(await inbox(request, parent.id), child.session_id);
      if (cards.length !== 2) return undefined;
      return cards.every((card) => card.state === "delivered") ? cards : undefined;
    },
    "both cards were delivered and the idle parent woke",
    45_000,
  );
  expect(delivered).toHaveLength(2);

  // The wake ran a real parent turn: its transcript now carries the delivered card.
  const parentThread = await readThread(request, parent.id);
  expect(parentThread.messages.some((message) => message.content.includes("ORC delivered"))).toBe(
    true,
  );
});
