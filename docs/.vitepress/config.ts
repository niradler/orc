import { defineConfig } from "vitepress";
import { withMermaid } from "vitepress-plugin-mermaid";

const sidebar = [
  {
    text: "Start here",
    items: [
      { text: "Your first session", link: "/docs/quick-start" },
      { text: "Install ORC", link: "/docs/install" },
      { text: "Feature guide", link: "/docs/what-is-orc" },
      { text: "Desktop and web", link: "/docs/desktop-and-web" },
      { text: "How projects work", link: "/docs/concepts" },
    ],
  },
  {
    text: "Work with agents",
    items: [
      { text: "Ask Assistant", link: "/docs/assistant" },
      { text: "Resume a session", link: "/docs/live-sessions" },
      { text: "Run a task flow", link: "/docs/task-flows" },
      { text: "Questions and approvals", link: "/docs/human-requests" },
      { text: "Command input", link: "/docs/command-requests" },
      { text: "Notifications", link: "/docs/notifications" },
      { text: "Terminal workspace", link: "/docs/terminal-workspace" },
      { text: "Project knowledge", link: "/docs/usage-guide" },
      { text: "Connect two ORCs", link: "/docs/connect-orcs" },
      { text: "Hand off a session", link: "/docs/session-handoff" },
    ],
  },
  {
    text: "Connect and customize",
    items: [
      { text: "Connect agents", link: "/docs/connect-agents" },
      { text: "OpenCode", link: "/docs/opencode" },
      { text: "Pi", link: "/docs/pi" },
      { text: "Skills", link: "/docs/skills" },
      { text: "Agent packages", link: "/docs/agent-packages" },
      { text: "Agent rules", link: "/docs/agent-rules" },
    ],
  },
  {
    text: "Reference",
    items: [
      { text: "MCP tools", link: "/docs/mcp" },
      { text: "CLI commands", link: "/docs/cli" },
      { text: "REST API and SDK", link: "/docs/api" },
      { text: "Settings and configuration", link: "/docs/configuration" },
    ],
  },
  { text: "Run on a server", items: [{ text: "Self-hosting", link: "/docs/self-hosted" }] },
];

export default withMermaid(
  defineConfig({
    title: "ORC",
    description: "Run coding agents side by side on your desktop and review their work.",
    base: "/orc/",
    cleanUrls: true,
    srcExclude: ["internal/**", "screenshots/**"],
    lastUpdated: true,
    appearance: "dark",
    ignoreDeadLinks: "localhostLinks",
    head: [
      ["link", { rel: "icon", href: "/orc/logo.svg" }],
      ["link", { rel: "preconnect", href: "https://fonts.googleapis.com" }],
      ["link", { rel: "preconnect", href: "https://fonts.gstatic.com", crossorigin: "" }],
      [
        "link",
        {
          rel: "stylesheet",
          href: "https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap",
        },
      ],
    ],
    themeConfig: {
      logo: "/logo.svg",
      siteTitle: "ORC",
      nav: [
        { text: "Docs", link: "/docs/what-is-orc", activeMatch: "/docs/" },
        { text: "Contributing", link: "/development/", activeMatch: "/development/" },
        { text: "Releases", link: "https://github.com/niradler/orc/releases" },
      ],
      sidebar,
      socialLinks: [{ icon: "github", link: "https://github.com/niradler/orc" }],
      search: { provider: "local" },
      outline: { level: [2, 3] },
      editLink: {
        pattern: "https://github.com/niradler/orc/edit/master/docs/:path",
        text: "Edit this page",
      },
      footer: { message: "Released under the MIT License." },
    },
    mermaid: {
      theme: "base",
      themeVariables: {
        darkMode: true,
        fontFamily: "IBM Plex Sans, Segoe UI, sans-serif",
        fontSize: "14px",
        background: "#000000",
        primaryColor: "#1c1c1c",
        primaryTextColor: "#e5e5e5",
        primaryBorderColor: "#717171",
        secondaryColor: "#141414",
        tertiaryColor: "#0a0a0a",
        lineColor: "#a3a3a3",
        textColor: "#e5e5e5",
        clusterBkg: "#0a0a0a",
        clusterBorder: "#262626",
        edgeLabelBackground: "#141414",
        noteBkgColor: "#242424",
        noteTextColor: "#e5e5e5",
      },
    },
    vite: {
      build: { target: "es2022" },
      optimizeDeps: {
        esbuildOptions: { target: "es2022" },
        include: ["mermaid"],
      },
    },
  }),
);
