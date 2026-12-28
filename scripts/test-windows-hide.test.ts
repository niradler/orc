import { describe, expect, test } from "bun:test";
import { withHiddenWindow } from "./test-windows-hide";

describe("withHiddenWindow", () => {
  test("adds windowsHide without mutating the caller's options", () => {
    const options = { cwd: "C:/tmp" };
    expect(withHiddenWindow(options)).toEqual({ cwd: "C:/tmp", windowsHide: true });
    expect(options).toEqual({ cwd: "C:/tmp" });
  });

  test("keeps an explicit value", () => {
    const options = { windowsHide: false };
    expect(withHiddenWindow(options)).toBe(options);
  });

  test("hides a spawn that passed no options", () => {
    expect(withHiddenWindow(undefined)).toEqual({ windowsHide: true });
  });
});
