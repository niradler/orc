import { afterEach, expect, spyOn, test } from "bun:test";
import { readBrowserSession, signIn, signOut } from "../../src/lib/api-credentials";

Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), { location: { href: "http://localhost/" } }),
});
let spy: ReturnType<typeof spyOn> | undefined;
afterEach(() => spy?.mockRestore());

test("signing in and out while a connected ORC is open goes to the ORC that opened it", async () => {
  const asked: string[] = [];
  let status = 200;
  spy = spyOn(globalThis, "fetch").mockImplementation((async (url: string) => {
    asked.push(url);
    return Response.json({}, { status });
  }) as unknown as typeof fetch);
  const open = "https://home.example.com/api/peers/b/open";
  await readBrowserSession(open);
  await signIn(open, "x");
  await signOut(open);
  await signOut("/api");
  expect(asked).toEqual([
    ...Array(3).fill("https://home.example.com/api/auth/session"),
    "/api/auth/session",
  ]);
  status = 403;
  await expect(signOut(open)).rejects.toThrow("Could not sign out");
});
