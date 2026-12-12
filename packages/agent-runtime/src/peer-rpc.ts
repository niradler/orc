export async function readPeerResponse(response: Response, limit = 49152): Promise<unknown> {
  if (!response.body) throw new Error("Empty peer response");
  const reader = response.body.getReader();
  let size = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let json = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Peer response exceeds limit");
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function peerRpc(
  url: string,
  token: string,
  id: string,
  method: "SendMessage" | "GetTask",
  params: unknown,
  signal: AbortSignal,
) {
  const response = await fetch(new URL("/a2a/jsonrpc", url), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers: {
      Authorization: `Bearer ${token}`,
      "A2A-Version": "1.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, data: null };
  }
  return { status: response.status, data: await readPeerResponse(response) };
}
