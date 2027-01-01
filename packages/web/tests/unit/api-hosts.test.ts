import { beforeEach, describe, expect, test } from "bun:test";
import {
  API_HOSTS_KEY,
  activeApiHost,
  apiHostError,
  apiHostWarning,
  deleteApiHost,
  hostHeaders,
  normalizeApiUrl,
  readActiveHostId,
  readApiHosts,
  readApiUrl,
  rememberApiHostSwitch,
  restorePreviousApiHost,
  sameApiUrl,
  saveApiHost,
  writeActiveHostId,
  writeApiUrl,
} from "../../src/lib/api-hosts";

const store = new Map<string, string>();
const tabStore = new Map<string, string>();

function mockStorage(entries: Map<string, string>): Storage {
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => void entries.set(key, String(value)),
    removeItem: (key) => void entries.delete(key),
    clear: () => entries.clear(),
    key: (index) => [...entries.keys()][index] ?? null,
    get length() {
      return entries.size;
    },
  };
}

Object.assign(globalThis, {
  window: { location: { href: "http://localhost/" } } as unknown as Window,
  localStorage: mockStorage(store),
  sessionStorage: mockStorage(tabStore),
});

const host = (headers: { name: string; value: string }[], token = "") => ({
  id: "host-1",
  label: "Work",
  url: "https://orc.example.com/api",
  token,
  headers,
});

beforeEach(() => {
  store.clear();
  tabStore.clear();
});

describe("api hosts", () => {
  test("normalizes relative and absolute addresses for comparison", () => {
    expect(normalizeApiUrl("/api")).toBe("http://localhost/api");
    expect(normalizeApiUrl(" /api/ ")).toBe("http://localhost/api");
    expect(normalizeApiUrl("https://orc.example.com/api/")).toBe("https://orc.example.com/api");
    expect(normalizeApiUrl("")).toBe("http://localhost/api");
    expect(sameApiUrl("https://orc.example.com/api/", "https://orc.example.com/api")).toBe(true);
  });

  test("stores an address without a trailing slash so paths never double the separator", () => {
    writeApiUrl("https://orc.example.com/api//");
    expect(readApiUrl()).toBe("https://orc.example.com/api");
    const saved = saveApiHost({
      label: "",
      url: "https://orc.example.com/api/",
      token: "",
      headers: [],
    });
    expect(saved.url).toBe("https://orc.example.com/api");
    expect(saved.label).toBe("https://orc.example.com/api");
  });

  test("a root-only address falls back to the dashboard API instead of an empty base", () => {
    writeApiUrl("/");
    expect(localStorage.getItem("orc_api_url")).toBe("/api");
    expect(readApiUrl()).toBe("/api");
    writeApiUrl("///");
    expect(readApiUrl()).toBe("/api");
    writeApiUrl("  /  ");
    expect(readApiUrl()).toBe("/api");
    const saved = saveApiHost({ label: "", url: "/", token: "", headers: [] });
    expect(saved.url).toBe("/api");
  });

  test("a legacy stored root slash never produces root-relative requests", () => {
    store.set("orc_api_url", "/");
    expect(readApiUrl()).toBe("/api");
    expect(`${readApiUrl()}/tasks`).toBe("/api/tasks");
  });

  test("trailing slashes are stripped without losing the address", () => {
    writeApiUrl("/api/");
    expect(readApiUrl()).toBe("/api");
    writeApiUrl("https://orc.example.com/");
    expect(readApiUrl()).toBe("https://orc.example.com");
    writeApiUrl("https://orc.example.com/api/");
    expect(readApiUrl()).toBe("https://orc.example.com/api");
  });

  test("normal relative and absolute addresses are stored unchanged", () => {
    writeApiUrl("/api");
    expect(readApiUrl()).toBe("/api");
    writeApiUrl("https://orc.example.com/api");
    expect(readApiUrl()).toBe("https://orc.example.com/api");
  });

  test("protocol-relative addresses are refused and stored ones resolve absolutely", () => {
    expect(apiHostError({ url: "//other.example.com/api", headers: [] })).toContain(
      "relative API path",
    );
    expect(apiHostError({ url: "/\\other.example.com/api", headers: [] })).toContain(
      "relative API path",
    );
    writeApiUrl("//other.example.com/api");
    expect(readApiUrl()).toBe("http://other.example.com/api");
    store.set("orc_api_url", "//other.example.com/api");
    expect(readApiUrl()).toBe("http://other.example.com/api");
    expect(readApiUrl().startsWith("//")).toBe(false);
  });

  test("backslash protocol-relative variants are pinned to absolute addresses", () => {
    writeApiUrl("/\\other.example.com/api");
    expect(readApiUrl()).toBe("http://other.example.com/api");
    writeApiUrl("\\\\other.example.com/api");
    expect(readApiUrl()).toBe("http://other.example.com/api");
    writeApiUrl("\\/other.example.com/api");
    expect(readApiUrl()).toBe("http://other.example.com/api");
  });

  test("tab and newline characters cannot smuggle a protocol-relative address", () => {
    expect(apiHostError({ url: "/\t/other.example.com/api", headers: [] })).toContain(
      "relative API path",
    );
    writeApiUrl("/\t/other.example.com/api");
    expect(localStorage.getItem("orc_api_url")).toBe("http://other.example.com/api");
    store.set("orc_api_url", "/\n/other.example.com/api");
    expect(readApiUrl()).toBe("http://other.example.com/api");
  });

  test("legacy saved hosts are canonicalized before they can be switched to", () => {
    store.set(
      "orc_api_hosts",
      JSON.stringify([
        { id: "bad", url: "/\\other.example.com/api" },
        { id: "tabs", url: "/\t/other.example.com/api" },
      ]),
    );
    expect(readApiHosts().map((saved) => saved.url)).toEqual([
      "http://other.example.com/api",
      "http://other.example.com/api",
    ]);
  });

  test("sends saved headers and replaces Authorization with the saved token", () => {
    expect(
      hostHeaders(
        host(
          [
            { name: "CF-Access-Client-Secret", value: "proxy" },
            { name: "Authorization", value: "Bearer stale" },
            { name: "X-Empty", value: "" },
          ],
          "fresh-jwt",
        ),
      ),
    ).toEqual({
      "CF-Access-Client-Secret": "proxy",
      Authorization: "Bearer fresh-jwt",
    });
  });

  test("keeps the dashboard's own request headers out of saved proxy headers", () => {
    expect(
      hostHeaders(
        host([
          { name: "Content-Type", value: "text/plain" },
          { name: "Accept", value: "text/html" },
          { name: "Cookie", value: "session=1" },
          { name: "X-Trace", value: "keep" },
        ]),
      ),
    ).toEqual({ "X-Trace": "keep" });
  });

  test("accepts relative paths and http(s) servers", () => {
    expect(apiHostError({ url: "/api", headers: [] })).toBeNull();
    expect(apiHostError({ url: "http://localhost:7701/api", headers: [] })).toBeNull();
    expect(apiHostError({ url: "https://orc.example.com/api", headers: [] })).toBeNull();
  });

  test("rejects missing, unsupported and malformed values", () => {
    expect(apiHostError({ url: "  ", headers: [] })).toContain("Enter the server URL");
    expect(apiHostError({ url: "ftp://orc.example.com", headers: [] })).toContain("http(s)");
    expect(apiHostError({ url: "/", headers: [] })).toContain("API path");
    expect(apiHostError({ url: "/api?x=1", headers: [] })).toContain("query string");
    expect(apiHostError({ url: "https://orc.example.com/api#top", headers: [] })).toContain(
      "query string",
    );
    expect(apiHostError({ url: "/api", headers: [{ name: "Bad Header", value: "x" }] })).toContain(
      "not a valid header name",
    );
    expect(apiHostError({ url: "/api", headers: [{ name: "", value: "x" }] })).toContain("name");
    expect(
      apiHostError({ url: "/api", headers: [{ name: "Content-Type", value: "text/plain" }] }),
    ).toContain("managed by this dashboard");
    expect(
      apiHostError({
        url: "/api",
        headers: [
          { name: "X-Test", value: "a" },
          { name: "x-test", value: "b" },
        ],
      }),
    ).toContain("listed twice");
    expect(apiHostError({ url: "/api", headers: [{ name: "X-Test", value: "a\nb" }] })).toContain(
      "line break",
    );
  });

  test("warns about plain-http remote addresses but not loopback", () => {
    expect(apiHostWarning({ url: "https://orc.example.com/api" })).toBeNull();
    expect(apiHostWarning({ url: "http://127.0.0.1:7701/api" })).toBeNull();
    expect(apiHostWarning({ url: "/api" })).toBeNull();
    expect(apiHostWarning({ url: "http://orc.example.com/api" })).toContain("unencrypted");
  });

  test("saves, switches and deletes a host", () => {
    const saved = saveApiHost({
      label: "Work",
      url: "https://orc.example.com/api",
      token: "jwt",
      headers: [
        { name: "CF-Access-Client-Id", value: "id" },
        { name: "Empty", value: "" },
      ],
    });
    expect(readApiHosts()).toHaveLength(1);
    expect(readApiHosts()[0]?.headers).toEqual([{ name: "CF-Access-Client-Id", value: "id" }]);

    writeApiUrl(saved.url);
    writeActiveHostId(saved.id);
    expect(activeApiHost()?.id).toBe(saved.id);
    // A stale id never selects a host at another address.
    writeApiUrl("https://other.example.com/api");
    expect(activeApiHost()).toBeUndefined();

    writeApiUrl(saved.url);
    expect(deleteApiHost(saved.id)).toBe(true);
    expect(readApiHosts()).toHaveLength(0);
    expect(readActiveHostId()).toBeNull();
  });

  test("restores the previous address and saved host after a switch", () => {
    const first = saveApiHost({
      label: "First",
      url: "https://first.example.com/api",
      token: "first-token",
      headers: [],
    });
    writeApiUrl(first.url);
    writeActiveHostId(first.id);

    rememberApiHostSwitch();
    writeApiUrl("https://second.example.com/api");
    writeActiveHostId("second");

    expect(restorePreviousApiHost()).toBe(first.url);
    expect(readApiUrl()).toBe(first.url);
    expect(readActiveHostId()).toBe(first.id);
  });

  test("keeps the address across tabs and only remembers credentials after opt-in", () => {
    const credentials = host([{ name: "X-Proxy-Secret", value: "proxy-value" }], "fixture-bearer");
    const saved = saveApiHost(credentials);
    expect(store.get(API_HOSTS_KEY)).not.toContain("fixture-bearer");
    expect(store.get(API_HOSTS_KEY)).not.toContain("proxy-value");
    expect(readApiHosts()[0]).toEqual(saved);
    tabStore.clear();
    expect(readApiHosts()[0]).toMatchObject({
      id: saved.id,
      url: saved.url,
      token: "",
      headers: [],
    });

    saveApiHost({ ...credentials, rememberCredentials: true });
    tabStore.clear();
    expect(readApiHosts()[0]).toMatchObject({ ...credentials, rememberCredentials: true });
    expect(store.get(API_HOSTS_KEY)).toContain("fixture-bearer");

    expect(saveApiHost({ ...credentials, rememberCredentials: false }).rememberCredentials).toBe(
      false,
    );
    expect(store.get(API_HOSTS_KEY)).not.toContain("fixture-bearer");
    expect(readApiHosts()[0]).toMatchObject(credentials);
    expect(deleteApiHost(saved.id)).toBe(true);
    expect(tabStore.size).toBe(0);
  });

  test("moves legacy credentials into the current tab on first read", () => {
    const legacy = host([{ name: "X-Proxy-Secret", value: "legacy-proxy" }], "legacy-bearer");
    store.set(API_HOSTS_KEY, JSON.stringify([legacy]));
    expect(readApiHosts()[0]).toMatchObject({ ...legacy, rememberCredentials: false });
    expect(store.get(API_HOSTS_KEY)).not.toContain("legacy-bearer");
    expect(store.get(API_HOSTS_KEY)).not.toContain("legacy-proxy");
    expect(readApiHosts()[0]?.token).toBe("legacy-bearer");
    tabStore.clear();
    expect(readApiHosts()[0]).toMatchObject({ id: legacy.id, token: "", headers: [] });
  });

  test("withholds tab credentials if another tab changes the saved address", () => {
    const saved = saveApiHost(host([{ name: "X-Proxy-Secret", value: "proxy" }], "bearer"));
    const url = "https://other.example.com/api";
    store.set(API_HOSTS_KEY, JSON.stringify([{ id: saved.id, url }]));
    expect(readApiHosts()[0]).toMatchObject({ id: saved.id, url, token: "", headers: [] });
  });

  test("an ORC opened through a server follows its sign-in and leaves with it", () => {
    const parent = { ...host([], "one"), rememberCredentials: true };
    saveApiHost(parent);
    saveApiHost({ ...parent, id: "peer-b", url: `${parent.url}/peers/b/open` });
    saveApiHost({ ...parent, id: "other", url: "https://other.example.com/api", token: "keep" });
    const token = (id: string) => readApiHosts().find((item) => item.id === id)?.token;

    saveApiHost({ ...parent, token: "two" });
    expect([token("peer-b"), token("other")]).toEqual(["two", "keep"]);

    saveApiHost({ ...parent, token: "three", rememberCredentials: false });
    expect(store.get(API_HOSTS_KEY)).not.toContain("two");
    expect(token("peer-b")).toBe("three");

    deleteApiHost(parent.id);
    expect(readApiHosts().map((item) => item.id)).toEqual(["other"]);
    expect([...tabStore.values()].join()).not.toContain("three");
  });

  test("ignores a host list it cannot read instead of throwing", () => {
    store.set("orc_api_hosts", "{not json");
    expect(readApiHosts()).toEqual([]);
    store.set("orc_api_hosts", JSON.stringify({ hosts: [] }));
    expect(readApiHosts()).toEqual([]);
    store.set(
      "orc_api_hosts",
      JSON.stringify([{ id: "one", url: "https://a.example.com/api" }, { label: "no id" }]),
    );
    expect(readApiHosts().map((saved) => saved.id)).toEqual(["one"]);
    expect(readApiHosts()[0]?.label).toBe("https://a.example.com/api");
  });
});
