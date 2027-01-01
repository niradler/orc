import { expect, test } from "bun:test";
import { requireLoopbackServers } from "./test-loopback-only";

requireLoopbackServers();
const fetch = () => new Response("ok");

test("should refuse a test server that other machines could reach", () => {
  expect(() => Bun.serve({ port: 0, fetch })).toThrow('set hostname to "127.0.0.1"');
  expect(() => Bun.serve({ port: 0, hostname: "0.0.0.0", fetch })).toThrow("got 0.0.0.0");
});

test("should still serve on loopback", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  try {
    expect(await (await globalThis.fetch(server.url)).text()).toBe("ok");
  } finally {
    server.stop(true);
  }
});
