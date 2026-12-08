import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { ChatThreadSchema } from "@orc/core/chat";
import { loadConfig } from "@orc/core/config";
import { PortForwardIdSchema } from "@orc/core/port-proxy";
import { ChatStore } from "@orc/db/chat";
import { closeDb, createTestDb, getSqlite } from "@orc/db/client";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { portProxy } from "../../../api/src/port-proxy/manager.js";
import {
  handleProxyUpgrade,
  type ProxySocketData,
  proxyWebsocket,
} from "../../../api/src/port-proxy/ws.js";
import { createApp } from "../../../api/src/server.js";

const home = process.env.ORC_HOME;
if (!home) throw new Error("Fixture needs an isolated ORC_HOME");
const require = createRequire(import.meta.url);
const key = join(home, "key.pem");
const cert = join(home, "cert.pem");
const opensslConfig = join(home, "openssl.cnf");
await writeFile(opensslConfig, "[req]\ndistinguished_name=dn\n[dn]\n");
const certificate = Bun.spawn(
  [
    "openssl",
    "req",
    "-config",
    opensslConfig,
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-addext",
    "subjectAltName=DNS:dashboard.localhost,DNS:*.localhost,IP:127.0.0.1",
  ],
  { stdout: "ignore", stderr: "pipe", windowsHide: true, signal: AbortSignal.timeout(10_000) },
);
if ((await certificate.exited) !== 0)
  throw new Error(
    `Could not generate local test TLS certificate: ${await new Response(certificate.stderr).text()}`,
  );

createTestDb();
const sessionId = crypto.randomUUID();
new ChatStore(getSqlite()).save(
  ChatThreadSchema.parse({
    id: sessionId,
    title: "Preview demo",
    backend: "claude",
    cwd: home,
    host: null,
    runtimeId: null,
    sourceId: null,
    config: {},
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }),
);
const app = createApp();
let pathVite: ViteDevServer | undefined;
let rootVite: ViteDevServer | undefined;
const server = Bun.serve<ProxySocketData>({
  hostname: "127.0.0.1",
  port: 0,
  tls: { key: Bun.file(key), cert: Bun.file(cert) },
  async fetch(req, srv) {
    if (new URL(req.url).pathname === "/_fixture/shutdown" && req.method === "POST") {
      if (req.headers.get("authorization") !== `Bearer ${loadConfig().api.secret}`)
        return new Response(null, { status: 401 });
      setTimeout(() => void shutdown(), 100);
      return Response.json({ stopping: true });
    }
    if (new URL(req.url).pathname === "/_fixture/path" && req.method === "POST") {
      if (req.headers.get("authorization") !== `Bearer ${loadConfig().api.secret}`)
        return new Response(null, { status: 401 });
      const { id } = (await req.json()) as { id: string };
      PortForwardIdSchema.parse(id);
      const port = pathVite?.httpServer?.address();
      if (!port || typeof port === "string") throw new Error("No fixture port");
      await pathVite?.close();
      pathVite = await startApp("path", `/proxy/${id}/`, port.port);
      return Response.json({ ready: true });
    }
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const response = await handleProxyUpgrade(req, srv);
      if (response !== null) return response;
    }
    return app.fetch(req);
  },
  websocket: proxyWebsocket,
});
const origin = `https://dashboard.localhost:${server.port}`;

export function appSource(mode: string, message: string): string {
  return `import { useState, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Link } from 'react-router-dom';
import './style.css';
const Lazy = lazy(() => import('./lazy'));
function Hello(){const [count,setCount]=useState(0);return <main><h1 data-testid="proof-heading">${message}</h1><button data-testid="proof-count" onClick={()=>setCount(count+1)}>Count {count}</button><img data-testid="proof-image" src={import.meta.env.BASE_URL+'logo.svg'} width="64" height="64"/><Suspense fallback="Loading"><Lazy/></Suspense><Link data-testid="proof-nested" to="/hello/world?x=1">Nested route</Link></main>}
export default function App(){return <BrowserRouter${mode === "path" ? " basename={import.meta.env.BASE_URL}" : ""}><Routes><Route path="/" element={<Hello/>}/><Route path="/hello/world" element={<Hello/>}/></Routes></BrowserRouter>}`;
}

async function startApp(mode: string, base: string, port = 0): Promise<ViteDevServer> {
  const root = join(home ?? "", `${mode}-app`);
  await mkdir(join(root, "public"), { recursive: true });
  await writeFile(
    join(root, "index.html"),
    '<!doctype html><html><head><title>React dev proxy proof</title></head><body><div id="root"></div><script type="module" src="/main.tsx"></script></body></html>',
  );
  await writeFile(
    join(root, "main.tsx"),
    'import React from "react";import {createRoot} from "react-dom/client";import App from "./App";createRoot(document.getElementById("root")!).render(<App/>);',
  );
  await writeFile(join(root, "App.tsx"), appSource(mode, "Hello through ORC"));
  await writeFile(
    join(root, "lazy.tsx"),
    'export default function Lazy(){return <p data-testid="proof-lazy">Lazy module loaded</p>}',
  );
  const fontCss = require.resolve("@fontsource/ibm-plex-mono/400.css");
  const fontName = /url\((?:['"])?([^)'"]+\.woff2)/.exec(await readFile(fontCss, "utf8"))?.[1];
  if (!fontName) throw new Error("Fixture font missing");
  await writeFile(join(root, "font.woff2"), await readFile(join(dirname(fontCss), fontName)));
  await writeFile(
    join(root, "style.css"),
    '@font-face{font-family:Proof;src:url("./font.woff2")}body{margin:0;background:#111;color:#eee;font:18px Proof,monospace}main{margin:48px auto;padding:24px;max-width:720px;display:grid;gap:20px}button{font:inherit;min-height:44px;width:160px}a{color:#a8d8ff}',
  );
  await writeFile(
    join(root, "public/logo.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="8" fill="#61dafb"/></svg>',
  );
  const vite = await createServer({
    configFile: false,
    root,
    base,
    plugins: [
      react(),
      {
        name: "proof-headers",
        configureServer(viteServer) {
          viteServer.middlewares.use((req, res, next) => {
            if (!req.url?.endsWith("/__headers")) return next();
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Set-Cookie", "app=roundtrip; Domain=localhost; Path=/; HttpOnly");
            res.end(
              JSON.stringify({
                cookie: req.headers.cookie ?? "",
                authorization: req.headers.authorization ?? "",
              }),
            );
          });
        },
      },
    ],
    resolve: {
      alias: [
        { find: /^react$/, replacement: require.resolve("react") },
        {
          find: /^react\/(.*)$/,
          replacement: join(dirname(require.resolve("react/package.json")), "$1"),
        },
        { find: /^react-dom$/, replacement: require.resolve("react-dom") },
        { find: /^react-dom\/client$/, replacement: require.resolve("react-dom/client") },
        { find: /^react-router-dom$/, replacement: require.resolve("react-router-dom") },
      ],
    },
    server: {
      host: "127.0.0.1",
      port,
      strictPort: port !== 0,
      hmr: { protocol: "wss", clientPort: server.port },
    },
  });
  await vite.listen();
  const address = vite.httpServer?.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1")
    throw new Error("Fixture must bind loopback");
  return vite;
}

rootVite = await startApp("hostname", "/");
pathVite = await startApp("path", "/");
const rootAddress = rootVite.httpServer?.address();
const pathAddress = pathVite.httpServer?.address();
if (
  !rootAddress ||
  typeof rootAddress === "string" ||
  !pathAddress ||
  typeof pathAddress === "string"
)
  throw new Error("Missing fixture listeners");
loadConfig().api.port = server.port ?? 0;
loadConfig().port_proxy = {
  enabled: true,
  dashboard_origin: origin,
  hostname_template: `https://p-{id}.localhost:${server.port}`,
  allowed_ports: [rootAddress.port, pathAddress.port],
  max_ttl_minutes: 60,
  max_forwards: 64,
};
console.log(
  `PORT_PROXY_READY ${JSON.stringify({ origin, sessionId, rootPort: rootAddress.port, pathPort: pathAddress.port })}`,
);

async function shutdown(): Promise<void> {
  portProxy.close();
  await server.stop(true);
  await Promise.all([rootVite?.close(), pathVite?.close()]);
  closeDb();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
