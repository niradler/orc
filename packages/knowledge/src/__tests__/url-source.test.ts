import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrcConfigSchema } from "@orcai/core/config";
import { ForbiddenError, ValidationError } from "@orcai/core/errors";
import type { KbCallContext } from "@orcai/core/kb";
import { createTestDb, getSqlite } from "@orcai/db";
import type { KnowledgeConfig } from "../engine.js";
import { KnowledgeService } from "../service.js";
import { normalizeUrl, urlExtension, urlFileName } from "../url.js";

const human = (source: KbCallContext["source"] = "ui"): KbCallContext => ({ source, actor: {} });
const agent = (): KbCallContext => ({
  source: "mcp",
  actor: { backend: "claude", session_id: "s-url" },
});

let root: string;
let db: Database;
let svc: KnowledgeService;
let config: KnowledgeConfig;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let pageBody: string;
let failPage: boolean;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "orc-kb-url-"));
  db = getSqlite(createTestDb());
  config = { ...OrcConfigSchema.parse({}).knowledge, root };
  svc = await KnowledgeService.open({ db, config: () => config, root, embedder: null });
  svc.start();
  pageBody =
    "<html><head><title>Fixture Page</title></head><body><h1>Fixture Page</h1><p>The zebrapage intake paragraph.</p></body></html>";
  failPage = false;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/missing" || (failPage && path === "/page.html"))
        return new Response("gone", { status: 404 });
      if (path === "/private") return new Response("auth required", { status: 401 });
      if (path === "/binary")
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { "Content-Type": "application/octet-stream" },
        });
      if (path === "/notes.md")
        return new Response("# Notes\n\nMarkdown source body.\n", {
          headers: { "Content-Type": "text/markdown" },
        });
      if (path === "/redirect") return Response.redirect(`${baseUrl}/page.html?temporary=1`, 302);
      return new Response(pageBody, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterEach(async () => {
  server.stop(true);
  await svc.stop();
  svc.close();
  rmSync(root, { recursive: true, force: true });
});

describe("URL sources", () => {
  test("rejects embedded credentials before writing a citation or failure comment", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const url = new URL(baseUrl);
    url.username = "reader";
    await expect(svc.addUrl(human(), kb.id, { url: url.href })).rejects.toThrow(/credentials/);
    expect(svc.listComments(kb.id)).toHaveLength(0);
  });

  test("simultaneous adds and changed refetches share a single revision per body", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const url = `${baseUrl}/page.html`;
    const add = () => svc.addUrl(human(), kb.id, { url });
    const [first, second] = await Promise.all([add(), add()]);
    expect(second.id).toBe(first.id);
    pageBody += "<p>New edition</p>";
    const refetch = () => svc.refetchUrl(human(), first.id);
    const results = await Promise.all([refetch(), refetch()]);
    expect(results.map((r) => r.revision)).toEqual([2, 2]);
    expect(svc.revisions(first.id)).toHaveLength(2);
  });

  test("addUrl fetches, parses and stores the page with URL, fetch date and hash", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const url = `${baseUrl}/page.html`;
    const before = Date.now();
    const doc = await svc.addUrl(human("cli"), kb.id, { url, labels: ["web"] });
    expect(doc.origin).toBe("upload");
    expect(doc.source_url).toBe(url);
    expect(doc.fetched_at).toBeGreaterThanOrEqual(before);
    expect(doc.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(doc.title).toBe("Fixture Page");
    expect(doc.labels).toEqual(["web"]);
    expect(doc.editable).toBe(false);
    await svc.jobs.idle();
    expect(svc.getDocument(human(), doc.id).content).toContain("zebrapage intake");
    const found = await svc.search(human(), { query: "zebrapage", kb_ids: [kb.id] });
    expect(found.hits[0]?.document_id).toBe(doc.id);
    expect(svc.revisions(doc.id).some((r) => r.note.includes(url))).toBe(true);
  });

  test("adding the same URL again refetches instead of duplicating", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = await svc.addUrl(human(), kb.id, { url: `${baseUrl}/page.html` });
    const again = await svc.addUrl(human(), kb.id, { url: `${baseUrl}/page.html#section` });
    expect(again.id).toBe(doc.id);
    expect(svc.listDocuments(kb.id).documents).toHaveLength(1);
  });

  test("refetch turns a changed page into a new revision and flags derived documents", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = await svc.addUrl(human(), kb.id, { url: `${baseUrl}/page.html` });
    await svc.jobs.idle();
    const derived = svc.createDocument(human(), kb.id, {
      title: "Summary",
      content: "# Summary\n\nFrom the page.",
      derived_from: [doc.id],
    });
    pageBody = pageBody.replace("zebrapage", "quailpage");
    const next = await svc.refetchUrl(human(), doc.id);
    expect(next.revision).toBe(2);
    expect(next.content_hash).not.toBe(doc.content_hash);
    await svc.jobs.idle();
    expect(svc.getDocument(human(), derived.id).stale).toBe(true);
    expect(svc.getDocument(human(), doc.id).content).toContain("quailpage");
    await Bun.sleep(5);
    const same = await svc.refetchUrl(human(), doc.id);
    expect(same.revision).toBe(2);
    expect(same.fetched_at).toBeGreaterThan(next.fetched_at ?? 0);
  });

  test("failed, private and unsupported fetches leave open KB comments and surface the error", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    await expect(svc.addUrl(agent(), kb.id, { url: `${baseUrl}/missing` })).rejects.toThrow(
      /HTTP 404/,
    );
    await expect(svc.addUrl(agent(), kb.id, { url: `${baseUrl}/private` })).rejects.toThrow(
      /HTTP 401/,
    );
    await expect(svc.addUrl(agent(), kb.id, { url: `${baseUrl}/binary` })).rejects.toThrow(
      /Unsupported content type/,
    );
    const comments = svc.listComments(kb.id);
    expect(comments).toHaveLength(3);
    expect(comments.every((c) => c.status === "open")).toBe(true);
    expect(comments.some((c) => c.body.includes("/missing"))).toBe(true);
    expect(svc.listDocuments(kb.id).documents).toHaveLength(0);
  });

  test("a failed refetch comments on the document and keeps the stored revision", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = await svc.addUrl(human(), kb.id, { url: `${baseUrl}/page.html` });
    failPage = true;
    await expect(svc.refetchUrl(human(), doc.id)).rejects.toThrow(/HTTP 404/);
    const comments = svc.listComments(kb.id, { document_id: doc.id });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain(doc.source_url as string);
    expect(svc.getDocument(human(), doc.id).revision).toBe(1);
  });

  test("refetch refuses documents that are not URL sources", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = svc.createDocument(human(), kb.id, { title: "Authored", content: "# Authored\n" });
    await expect(svc.refetchUrl(human(), doc.id)).rejects.toThrow(/not added from a URL/);
    expect(svc.listComments(kb.id)).toHaveLength(0);
  });

  test("URL intake follows editable_by", async () => {
    const kb = svc.createKb(human(), {
      name: "Locked",
      project_id: null,
      editable_by: ["ui"],
    });
    await expect(svc.addUrl(agent(), kb.id, { url: `${baseUrl}/page.html` })).rejects.toThrow(
      ForbiddenError,
    );
  });

  test("a URL source cannot be replaced by a file upload", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = await svc.addUrl(human(), kb.id, { url: `${baseUrl}/page.html` });
    expect(() =>
      svc.upload(human(), kb.id, {
        name: "page.html",
        bytes: new TextEncoder().encode("<html><body>other</body></html>"),
        document_id: doc.id,
        expected_revision: 1,
      }),
    ).toThrow(/follows a URL/);
  });

  test("a markdown URL is stored as an immutable parsed source with title and path", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = await svc.addUrl(human(), kb.id, {
      url: `${baseUrl}/notes.md`,
      title: "Release notes",
      path: "sources/notes.md",
    });
    expect(doc.path).toBe("sources/notes.md");
    expect(doc.title).toBe("Release notes");
    expect(doc.media_type).toBe("text/markdown");
    expect(doc.editable).toBe(false);
    await svc.jobs.idle();
    expect(svc.getDocument(human(), doc.id).content).toContain("Markdown source body");
  });

  test("redirects are followed and recorded in the revision note", async () => {
    const kb = svc.createKb(human(), { name: "Web", project_id: null });
    const doc = await svc.addUrl(human(), kb.id, { url: `${baseUrl}/redirect` });
    expect(doc.source_url).toBe(`${baseUrl}/redirect`);
    expect(svc.revisions(doc.id).some((r) => r.note.includes("redirected to"))).toBe(true);
    expect(svc.revisions(doc.id).every((r) => !r.note.includes("temporary"))).toBe(true);
  });
});

describe("url helpers", () => {
  test("normalizeUrl canonicalizes and rejects non-http schemes", () => {
    expect(normalizeUrl("HTTPS://Example.COM/a/b#frag")).toBe("https://example.com/a/b");
    expect(() => normalizeUrl("ftp://example.com/x")).toThrow(ValidationError);
    expect(() => normalizeUrl("not a url")).toThrow(ValidationError);
  });

  test("urlExtension prefers content type, falls back to the path", () => {
    expect(urlExtension("https://x.dev/a", "text/html")).toBe("html");
    expect(urlExtension("https://x.dev/a.pdf", "application/octet-stream")).toBe("pdf");
    expect(urlExtension("https://x.dev/a", "application/octet-stream")).toBeNull();
  });

  test("urlFileName derives a safe name", () => {
    expect(urlFileName("https://arxiv.org/pdf/1706.03762", "pdf")).toBe("1706.03762.pdf");
    expect(urlFileName("https://example.org/a%2Fb", "html")).toBe("a-b.html");
    expect(urlFileName("https://x.dev/docs/My%20Page.html", "html")).toBe("My Page.html");
    expect(urlFileName("https://x.dev/", "html")).toBe("x.dev.html");
  });
});
