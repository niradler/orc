import { describe, expect, test } from "bun:test";
import { closeFileTab, openFileTab, pinFileTab } from "@/lib/file-tabs";

const empty = { open: [], preview: null };

describe("file tabs", () => {
  test("a single click opens a preview tab that the next single click replaces in place", () => {
    const pinned = openFileTab(empty, "a.ts", true);
    const first = openFileTab(pinned, "b.ts");
    expect(first).toEqual({ open: ["a.ts", "b.ts"], preview: "b.ts" });
    const pinnedMiddle = openFileTab(first, "c.ts", true);
    expect(openFileTab(pinnedMiddle, "d.ts")).toEqual({
      open: ["a.ts", "d.ts", "c.ts"],
      preview: "d.ts",
    });
  });

  test("opening a file that is already open keeps its tab and its kind", () => {
    const tabs = openFileTab(openFileTab(empty, "a.ts", true), "b.ts");
    expect(openFileTab(tabs, "a.ts")).toBe(tabs);
    expect(openFileTab(tabs, "b.ts")).toBe(tabs);
  });

  test("a double click or an edit pins the preview tab so the next click opens a new one", () => {
    const pinned = pinFileTab(openFileTab(empty, "a.ts"), "a.ts");
    expect(pinned).toEqual({ open: ["a.ts"], preview: null });
    expect(openFileTab(openFileTab(empty, "a.ts"), "a.ts", true)).toEqual(pinned);
    expect(openFileTab(pinned, "b.ts")).toEqual({ open: ["a.ts", "b.ts"], preview: "b.ts" });
  });

  test("closing the preview tab clears it", () => {
    const tabs = openFileTab(openFileTab(empty, "a.ts", true), "b.ts");
    expect(closeFileTab(tabs, "b.ts")).toEqual({ open: ["a.ts"], preview: null });
    expect(closeFileTab(tabs, "a.ts")).toEqual({ open: ["b.ts"], preview: "b.ts" });
  });
});
