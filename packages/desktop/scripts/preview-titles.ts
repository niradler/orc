import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { PreviewBrowserState } from "@orcai/core/desktop-preview";
import { app, BrowserWindow } from "electron";
import { PreviewBrowser } from "../src/preview-browser.js";

const home = process.env.ORC_PREVIEW_SMOKE_HOME;
if (!home) throw new Error("ORC_PREVIEW_SMOKE_HOME must identify an isolated temporary directory");
app.setPath("userData", home);
app.disableHardwareAcceleration();

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for native browser titles");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function main(): Promise<void> {
  await app.whenReady();
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(
      request.url === "/orders"
        ? "<!doctype html><title>Orders</title><h1>Orders</h1>"
        : "<!doctype html><title>Docs</title><script>setTimeout(()=>document.title='Docs updated',1000);setTimeout(()=>document.title='L'.repeat(800),2000)</script>",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const owner = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  const states: PreviewBrowserState[] = [];
  const browser = new PreviewBrowser(owner, (state) => states.push(state));
  const session = randomUUID();
  const title = (id: string | undefined) =>
    states.at(-1)?.tabs?.find((tab) => tab.tab_id === id)?.title;
  try {
    const orders = browser.open(session, `http://127.0.0.1:${address.port}/orders`);
    await until(() => title(orders.tab_id) === "Orders");
    const docs = browser.open(session, `http://127.0.0.1:${address.port}/docs`, true);
    await until(() => title(docs.tab_id) === "Docs");
    assert(orders.tab_id);
    browser.tab(session, { action: "tab_select", tab_id: orders.tab_id });
    await until(() => title(docs.tab_id) === "Docs updated");
    assert.equal(states.at(-1)?.tab_id, orders.tab_id);
    assert.equal(states.at(-1)?.title, "Orders");
    await until(() => title(docs.tab_id)?.length === 512);
    const result = JSON.stringify({
      electron: process.versions.electron,
      loadedTitle: "Orders",
      backgroundTitleUpdated: true,
      activeTabPreserved: true,
      titleLimit: 512,
    });
    writeFileSync(join(home, "result.json"), result);
    console.log(result);
  } finally {
    browser.dispose();
    owner.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main()
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
