import { describe, expect, test } from "bun:test";
import { BrowserActionSchema, PreviewOpenSchema, previewLink } from "@orcai/core/desktop-preview";
import {
  appRouteDestination,
  checkoutRelativeFile,
  previewFileDestination,
  remarkPreviewFiles,
} from "../../src/lib/markdown-preview-links";

describe("desktop Markdown destinations", () => {
  test("should recognize filenames and Windows and POSIX paths in chat text", () => {
    const paths = ["readme.md", "./readme.md", "C:/project/readme.md", "/home/demo/readme.md"];
    const paragraph = {
      type: "paragraph",
      children: [
        { type: "text", value: `See ${paths.join(", ")}. Version 1.2.3. ` },
        { type: "inlineCode", value: "src\\readme.md" },
      ],
    };
    remarkPreviewFiles()(paragraph);
    expect(paragraph.children.filter((node) => node.type === "link")).toMatchObject(
      [...paths, "src\\readme.md"].map((path) => ({
        url: `#orc-preview-file=${encodeURIComponent(path)}`,
      })),
    );
  });

  test("should resolve paths using the session checkout's path style", () => {
    for (const path of ["readme.md", "./readme.md", ".\\readme.md", "c:/project/readme.md"]) {
      expect(checkoutRelativeFile("C:\\project", "C:\\PROJECT", path)).toBe("readme.md");
    }
    for (const path of ["readme.md", "./readme.md", "/home/demo/readme.md"]) {
      expect(checkoutRelativeFile("/home/demo", "/home/demo", path)).toBe("readme.md");
    }
    expect(checkoutRelativeFile("/home/demo/sub", "/home/demo", "../readme.md")).toBe("readme.md");
    expect(checkoutRelativeFile("/home/demo", "/home/demo", "../readme.md")).toBeNull();
  });

  test("should preserve Windows/file/relative destinations as inert internal anchors", () => {
    for (const path of [
      "C:/Projects/orc/example.ts:10",
      "file:///C:/Projects/My%20File.md",
      "./notes.md#L4",
      "/home/nir/code.ts",
    ]) {
      const link = { type: "link", url: path, children: [{ type: "text", value: "Open" }] };
      remarkPreviewFiles()({ type: "root", children: [link] });
      expect(link.url.startsWith("#orc-preview-file=")).toBe(true);
      expect(previewFileDestination(link.url)).toBe(path);
    }
    const link = { type: "link", url: "https://example.com", children: [] };
    remarkPreviewFiles()({ type: "root", children: [link] });
    expect(link.url).toBe("https://example.com");
  });
  test("should leave scripts, internal routes, anchors and code literal", () => {
    for (const path of ["javascript:alert(1)", "data:text/html,test", "#heading", "/tasks/123"]) {
      const link = { type: "link", url: path };
      remarkPreviewFiles()({ type: "root", children: [link] });
      expect(link.url).toBe(path);
    }
    expect(previewFileDestination("#orc-preview-file=%xx")).toBeNull();
    expect(previewLink("javascript:alert(1)")).toBeNull();
    expect(previewLink("C:/Projects/orc/code.ts:12:3")).toEqual({
      kind: "file",
      target: "C:/Projects/orc/code.ts",
      line: 12,
    });
    expect(previewLink("notes.md#section")).toEqual({ kind: "file", target: "notes.md" });
  });
  test("should route same-origin absolute app links to the router, not the browser", () => {
    const origin = "http://127.0.0.1:7700";
    for (const route of [
      "/chat?chatThread=abc",
      "/notifications",
      "/flows/runs/abc",
      "/audit/abc",
      "/packages/agents",
      "/webhooks",
    ]) {
      expect(appRouteDestination(origin + route, origin)).toBe(route);
      expect(appRouteDestination(route, origin)).toBe(route);
    }
    expect(appRouteDestination("/packages/web/src/App.tsx", origin)).toBeNull();
    expect(appRouteDestination("/tasks/../api/status", origin)).toBeNull();
    expect(appRouteDestination("/knowledge/scratchpads/6puvew", origin)).toBe(
      "/knowledge/scratchpads/6puvew",
    );
    expect(appRouteDestination("http://127.0.0.1:7700/knowledge/scratchpads/6puvew", origin)).toBe(
      "/knowledge/scratchpads/6puvew",
    );
    expect(appRouteDestination("http://127.0.0.1:7700/tasks/abc?x=1#y", origin)).toBe(
      "/tasks/abc?x=1#y",
    );
    // A different host, a non-app path, or a foreign scheme stays a browser/file destination.
    expect(
      appRouteDestination("http://127.0.0.1:9999/knowledge/scratchpads/6puvew", origin),
    ).toBeNull();
    expect(
      appRouteDestination("https://example.com/knowledge/scratchpads/6puvew", origin),
    ).toBeNull();
    expect(appRouteDestination("http://127.0.0.1:7700/api/scratchpads", origin)).toBeNull();
    expect(appRouteDestination("http://127.0.0.1:7700/", origin)).toBeNull();
    expect(appRouteDestination("file:///C:/notes.md", origin)).toBeNull();
    expect(appRouteDestination("notes.md", origin)).toBeNull();
  });

  test("should deny privileged navigation and unbounded browser commands", () => {
    expect(
      PreviewOpenSchema.safeParse({
        session_id: "session",
        kind: "url",
        target: "file:///etc/passwd",
      }).success,
    ).toBe(false);
    expect(
      BrowserActionSchema.safeParse({ action: "evaluate", script: "process.exit()" }).success,
    ).toBe(false);
    expect(
      BrowserActionSchema.safeParse({ action: "type", selector: "#name", text: "x".repeat(10001) })
        .success,
    ).toBe(false);
  });
});
