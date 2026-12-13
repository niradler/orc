import type { Theme } from "@/lib/theme";

// An opaque origin plus CSP keeps generated scripts away from ORC storage and API
// credentials. CSP blocks scripted requests, network images, fonts and forms; a frame
// can still navigate itself, so its content is untrusted output. Embed data and chart
// code, and keep responses short because its scripts share the page's main thread.
export const HTML_POLICY = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'`;

const inlineTheme = `<style id="orc-html-theme">
:root {
  color-scheme: light dark;
  --orc-bg: rgb(var(--background));
  --orc-fg: rgb(var(--foreground));
  --orc-muted: rgb(var(--muted-foreground));
  --orc-border: rgb(var(--border));
}
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; }
body { background-color: var(--orc-bg); color: var(--orc-fg); }
:where(svg text:not([fill], [fill] *)) { fill: currentColor; }
</style>`;

/** Puts the policy first inside the document so no generated markup can precede it. */
export function isolatedHtml(content: string, theme?: Theme): string {
  const policy = `<meta http-equiv="Content-Security-Policy" content="${HTML_POLICY}">`;
  const head = theme
    ? `${policy}${inlineTheme}<script>document.documentElement.dataset.theme=${JSON.stringify(theme)};</script>`
    : policy;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(content);
  return doctype ? `${doctype[0]}${head}${content.slice(doctype[0].length)}` : `${head}${content}`;
}
