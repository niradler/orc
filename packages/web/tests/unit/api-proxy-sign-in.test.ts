import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const store = new Map<string, string>();
const storage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
  clear: () => store.clear(),
  key: (index: number) => [...store.keys()][index] ?? null,
  get length() {
    return store.size;
  },
} as Storage;

let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/expired/analytics"))
        return new Response("<html>sign in</html>", {
          status: 302,
          headers: {
            Location: "https://team.cloudflareaccess.com/cdn-cgi/access/login/box",
            "Content-Type": "text/html",
          },
        });
      return Response.json({ messages: 3 });
    },
  });
  const location = new URL(`http://127.0.0.1:${server.port}/chat`);
  Object.assign(globalThis, {
    window: { location, dispatchEvent: () => true, localStorage: storage },
    localStorage: storage,
  });
  storage.setItem("orc_api_url", `http://127.0.0.1:${server.port}/api`);
});

afterAll(() => {
  server.stop(true);
});

describe("API calls behind a sign-in proxy", () => {
  test("should report an expired proxy sign-in when the call is redirected", async () => {
    const { ApiError, api, getApiUrl } = await import("../../src/api/client");
    expect(getApiUrl()).toBe(`http://127.0.0.1:${server.port}/api`);
    const error = await api.chat.analytics("expired").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as InstanceType<typeof ApiError>).code).toBe("PROXY_SIGN_IN");
    expect((error as Error).message).toBe(
      "The sign-in to the proxy in front of ORC expired. Reload the page to sign in again.",
    );
  });

  test("should still read a normal JSON response", async () => {
    const { api } = await import("../../src/api/client");
    expect(await api.chat.analytics("live")).toEqual({ messages: 3 } as never);
  });
});
