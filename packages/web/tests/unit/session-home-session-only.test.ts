import { expect, test } from "bun:test";
import { clearSessionHome, patchSessionHome, readSessionHome } from "@/lib/session-home";

test("session only names one chat and survives opening a phone panel", () => {
  const start = new URLSearchParams("project=all&chatThread=a");
  expect(readSessionHome(start).sessionOnly).toBeNull();
  const entered = patchSessionHome(start, { sessionOnly: "a" });
  expect(readSessionHome(entered).sessionOnly).toBe("a");
  expect(readSessionHome(patchSessionHome(entered, { listOpen: true })).sessionOnly).toBe("a");
  expect(patchSessionHome(entered, { sessionOnly: null }).toString()).toBe(start.toString());
  expect(clearSessionHome(entered).toString()).toBe(start.toString());
});
