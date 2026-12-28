import { SCRATCHPAD_FILES, type Scratchpad, scratchpadFilename } from "@orcai/core/scratchpad";
import {
  type Background,
  backgroundColor,
  customBackgroundTokens,
  isCustomBackground,
} from "./background";
import { withOrcKit } from "./orc-kit";
import { saveFile } from "./save-file";
import type { Theme } from "./theme";

/**
 * Scratchpad export turns a pad's saved content into a downloadable file: the original, a
 * rasterized PNG, or a PDF. Every format renders through one hidden same-origin iframe so a
 * pad's own markup and styles never reach the dashboard document, and so the output matches
 * what the reader shows. Scripts stay off: the iframe is sandboxed without `allow-scripts`,
 * which keeps a pad's markup from running while still letting us read its computed layout.
 */

const A4_WIDTH_PT = 595.28;
const A4_HEIGHT_PT = 841.89;
const MARGIN_PT = 36;

export function scratchpadExportName(title: string, kind: Scratchpad["kind"], extension: string) {
  return scratchpadFilename(title, kind).replace(/\.[^.]+$/, extension);
}

/** Print stylesheet variables and the app token each follows on a custom background. */
const DOCUMENT_TOKENS = {
  "--doc-bg": "--background",
  "--doc-fg": "--foreground",
  "--doc-muted": "--muted-foreground",
  "--doc-border": "--border",
  "--doc-code-bg": "--surface",
  "--doc-link": "--progress",
};

const DOCUMENT_CSS = `
* { box-sizing: border-box; }
:root {
  --doc-bg: #ffffff;
  --doc-fg: #1a1a1a;
  --doc-muted: #62666e;
  --doc-border: #dee0e4;
  --doc-code-bg: #f3f3f5;
  --doc-link: #315797;
}
/* The export frame runs no scripts, so the render() helper sets the same .dark class and
   data-dark-background the ORC kit uses; these tokens mirror the kit's dark palette. */
:root.dark {
  --doc-bg: #1f1f1e;
  --doc-fg: #eceae4;
  --doc-muted: #a8a6a0;
  --doc-border: #383835;
  --doc-code-bg: #282826;
  --doc-link: #9db8e8;
}
:root.dark[data-dark-background="black"] {
  --doc-bg: #000000;
  --doc-fg: #e5e5e5;
  --doc-muted: #a3a3a3;
  --doc-border: #262626;
  --doc-code-bg: #141414;
}
html { background: var(--doc-bg); }
body {
  margin: 0;
  padding: 32px 40px;
  background: var(--doc-bg);
  color: var(--doc-fg);
  font: 16px/1.65 "IBM Plex Sans", "Segoe UI", system-ui, sans-serif;
}
h1, h2, h3, h4 { font-weight: 500; line-height: 1.3; margin: 1.4em 0 0.5em; }
h1 { font-size: 28px; margin-top: 0; }
h2 { font-size: 21px; }
h3 { font-size: 17px; }
p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
ul, ol { padding-left: 1.4em; }
li { margin: 0.25em 0; }
a { color: var(--doc-link); }
code, pre, kbd { font-family: "IBM Plex Mono", Consolas, monospace; font-size: 14px; }
pre { background: var(--doc-code-bg); border-radius: 6px; padding: 12px 14px; overflow-x: auto; }
code { background: var(--doc-code-bg); border-radius: 4px; padding: 1px 4px; }
pre code { background: none; padding: 0; }
blockquote { border-left: 3px solid var(--doc-border); padding-left: 14px; color: var(--doc-muted); }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--doc-border); }
th { font-weight: 500; font-size: 13px; color: var(--doc-muted); }
img, svg { max-width: 100%; height: auto; }
hr { border: 0; border-top: 1px solid var(--doc-border); margin: 1.5em 0; }
`;

/** Markdown pads export as a plain document; the pad's own text is the source of truth. */
async function markdownBody(markdown: string): Promise<string> {
  const { marked } = await import("marked");
  return marked.parse(markdown, { async: false }) as string;
}

async function diagramBody(content: string): Promise<string> {
  // Excalidraw reads this when it loads fonts; the export iframe has no editor to have set it.
  (window as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH ??=
    `${import.meta.env.BASE_URL}assets/excalidraw/`;
  const { exportToSvg, restore } = await import("@excalidraw/excalidraw");
  const scene = restore(JSON.parse(content), null, null);
  const svg = await exportToSvg({
    ...scene,
    appState: { ...scene.appState, exportBackground: true },
  });
  return svg.outerHTML;
}

/**
 * The document the export rasterizes. Markdown and diagram pads get the print stylesheet; an
 * HTML pad keeps its own markup and the ORC kit, so it exports as the page it already is.
 */
async function exportDocument(
  pad: Scratchpad,
  theme: Theme,
  background: Background,
): Promise<string> {
  if (pad.kind === "html") return withOrcKit(pad.content, theme, background);
  const body =
    pad.kind === "diagram" ? await diagramBody(pad.content) : await markdownBody(pad.content);
  const title = pad.title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return (
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>` +
    `<style>${DOCUMENT_CSS}</style></head><body>${body}</body></html>`
  );
}

type Rendered = { dataUrl: string; width: number; height: number };

/**
 * Renders the export document offscreen and rasterizes it. The iframe is same-origin but
 * script-free, so we can measure the real layout without running the pad's markup.
 */
async function render(pad: Scratchpad, theme: Theme, background: Background): Promise<Rendered> {
  const html = await exportDocument(pad, theme, background);
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:794px;height:0;border:0;";
  document.body.appendChild(frame);
  try {
    const loaded = new Promise((resolve) => {
      frame.onload = () => resolve(null);
    });
    frame.srcdoc = html;
    await loaded;
    const doc = frame.contentDocument;
    if (!doc) throw new Error("Export rendering is unavailable in this browser.");
    // The frame runs no scripts, so apply the same theme hook the ORC kit's script would set:
    // the .dark class and data-dark-background drive both the kit tokens and the print CSS.
    if (theme === "dark") {
      doc.documentElement.classList.add("dark");
      doc.documentElement.dataset.darkBackground = background;
    }
    if (isCustomBackground(background)) {
      const tokens = customBackgroundTokens(background, theme);
      for (const [name, token] of Object.entries(DOCUMENT_TOKENS))
        doc.documentElement.style.setProperty(name, `rgb(${tokens[token]})`);
    }
    await doc.fonts.ready;
    // The frame has no height of its own; give the content room so nothing is clipped.
    frame.style.height = `${Math.ceil(doc.body.scrollHeight) + 64}px`;
    const { toPng } = await import("html-to-image");
    const { width } = doc.body.getBoundingClientRect();
    const dataUrl = await toPng(doc.body, {
      width: Math.ceil(width),
      height: Math.ceil(doc.body.scrollHeight),
      backgroundColor: background === "default" ? "#ffffff" : backgroundColor(background, theme),
      pixelRatio: 2,
    });
    return { dataUrl, width: Math.ceil(width), height: Math.ceil(doc.body.scrollHeight) };
  } finally {
    frame.remove();
  }
}

/** The pad exactly as saved: the raw .md, .excalidraw or .html file. */
export function downloadScratchpadOriginal(pad: Scratchpad) {
  saveFile(
    new Blob([pad.content], { type: SCRATCHPAD_FILES[pad.kind].mime }),
    scratchpadFilename(pad.title, pad.kind),
  );
}

export async function downloadScratchpadPng(pad: Scratchpad, theme: Theme, background: Background) {
  const { dataUrl } = await render(pad, theme, background);
  const blob = await (await fetch(dataUrl)).blob();
  saveFile(blob, scratchpadExportName(pad.title, pad.kind, ".png"));
}

/**
 * Clips each slice of the rasterized pad to the printable area on its A4 sheet.
 */
export async function downloadScratchpadPdf(pad: Scratchpad, theme: Theme, background: Background) {
  const { dataUrl, width, height } = await render(pad, theme, background);
  const { jsPDF } = await import("jspdf");
  const pdf = new jsPDF({ unit: "pt", format: "a4", orientation: "portrait" });
  const usableWidth = A4_WIDTH_PT - MARGIN_PT * 2;
  const usableHeight = A4_HEIGHT_PT - MARGIN_PT * 2;
  const scale = Math.min(usableWidth / width, 1);
  const sheets = Math.max(1, Math.ceil((height * scale) / usableHeight));
  for (let sheet = 0; sheet < sheets; sheet += 1) {
    if (sheet > 0) pdf.addPage();
    pdf.saveGraphicsState();
    pdf.rect(MARGIN_PT, MARGIN_PT, usableWidth, usableHeight, null).clip().discardPath();
    pdf.addImage(
      dataUrl,
      "PNG",
      MARGIN_PT,
      MARGIN_PT - sheet * usableHeight,
      width * scale,
      height * scale,
    );
    pdf.restoreGraphicsState();
  }
  pdf.save(scratchpadExportName(pad.title, pad.kind, ".pdf"));
}
