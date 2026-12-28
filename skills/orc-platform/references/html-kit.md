# HTML kit

## Live visuals in webchat

Use ordinary Markdown for prose, Mermaid for diagrams and native components for data.
Reuse Task or FlowPreview for ORC work that already has a live view. For a custom
visual that will change, create one doc with `pad_create`, a short title, tags
`["chat-data"]` and content such as `{"activeStage":"Build","progress":25}`
serialized as a string. Only include information intended for display. Generated
HTML in a bound block can read the entire object. Never include private notes or secrets.

Send one fence using the real pad ID. Omit source for static components.

```orc-ui
{"root":"p","source":{"padId":"<id>"},"elements":{"p":{"type":"Progress","props":{"label":{"$state":"/activeStage"},"value":{"$state":"/progress"}}}}}
```

Use Stack to compose Metric, Progress, Table, Chart, Sparkline, Callout, KeyValue
and Html. Bind whole native display props with JSON pointers, including arrays.
Keep entity references and action buttons in separate ordinary blocks.
For custom Html listen for initial data and revisions with
`addEventListener("orc-data", ({detail}) => { document.querySelector("output").textContent = detail.activeStage })`.
Use textContent for data. The latest snapshot is also at window.orcData after delivery.
Size the layout to the frame using fluid widths, wrapping and media queries.
Use complete CSS colors `var(--orc-bg)`, `var(--orc-surface)`, `var(--orc-fg)`,
`var(--orc-muted)`, `var(--orc-border)`, `var(--orc-accent)`, `var(--orc-progress)`,
`var(--orc-success)`, `var(--orc-warning)`, `var(--orc-error)` and `--orc-series-1` through
`--orc-series-6`. Include text labels alongside status colors.

On a milestone, blocker or completion, call `pad_update` with
`{"id":"<id>","if_revision":1,"patch":{"activeStage":"Test"}}`.
Use the latest revision. On resume or conflict, read it with pad_get.
Reuse the same pad and fence. Skip routine tool calls and unchanged data.
Patches replace supplied top-level fields, including entire nested objects and arrays.
The display follows updates while the pad exists. Pin long-lived pads when requested.

## Authoring HTML

ORC injects a look-and-feel kit into every `html` scratchpad render — in the editor
preview and in chat artifacts. It carries the dashboard's theme tokens and a small set
of component classes, so a page written with kit classes reads as a native ORC view
and follows the dashboard's light/dark theme without any work from you. **Write markup,
not CSS: a kit pad has no custom `<style>` block.** Custom CSS/JS still works if the
page needs something the kit does not cover; keep it small.

Prefer the [component tags](#component-tags) for concise pages: `<orc-card>`,
`<orc-stat label="Open tasks" value="12">`, `<orc-badge>`, `<orc-tabs>` and
`<orc-chart>` generate the reusable markup and behavior. The classes below are also
available for custom layouts.

The kit is injected at render time into the iframe document. It never changes the saved
pad, needs no network fetch, and costs the page zero bytes.

For a compact dashboard, start with the component example below. Use the class
skeleton when you need direct control over the markup. On edits preserve existing
pins and intentional custom designs. When adapting a light-only page, check the
body, cards, tables, labels and inline styles together. Remove fixed surface and
text colors and let the kit style them. For custom CSS use `rgb(var(--foreground))`,
`rgb(var(--background))` and `rgb(var(--border))`. ORC can differ from the device's
`prefers-color-scheme`. Check both themes in ORC.

## Pin the version

Every kit pad starts with a pin so old pads keep their look when the kit evolves:

```html
<meta name="orc-kit" content="3">
```

The dashboard bundles every retired version and renders a pad with exactly the version
it pins. A pad with no pin (or an unbundled version) renders with the current kit.
Bump the `content` only when you intentionally re-style an old pad.

## Classes

| Area | What to use |
| --- | --- |
| Page | `.orc-page` (centered column), `.orc-grid` (responsive card row), `.orc-row`, `hr` |
| Text | `h1` 22px, `h2` 16px, `h3` 14px, `.orc-muted`, `.orc-hint`, `.orc-list`, `pre`/`code` |
| Card | `.orc-card` — one contained region; do not card every group |
| Numbers | `.orc-stat` with `.orc-stat-label` + `.orc-stat-value` (put them in a card or the grid) |
| Status | `.orc-badge` with `orc-badge-success` / `orc-badge-warning` / `orc-badge-error`; keep surfaces neutral, color the badge only |
| Table | `.orc-table-wrap` > `table.orc-table` (th/td styled) |
| Tabs | `.orc-tabs` — see skeleton; the kit initializes after parsing, shows only the selected panel, and supports click, Left/Right (wrapping), Home/End; Tab leaves the tab strip |
| Chart | `<orc-chart kind="bar\|line\|area\|sparkline" data='[…]'>` — themed axes, labels and hover values; `.orc-chart` is the wrapper class for hand-drawn SVG |
| Controls | `.orc-button` (`data-variant="quiet"` for ghost), bare `input`/`select`/`textarea` are themed, checkboxes/`label` pairs work |

## Skeleton

```html
<!doctype html>
<html>
<head>
  <meta name="orc-kit" content="3">
  <title>Release status</title>
</head>
<body>
  <div class="orc-page">
    <h1>Release status</h1>
    <div class="orc-grid">
      <div class="orc-card orc-stat">
        <span class="orc-stat-label">Open tasks</span>
        <span class="orc-stat-value">12</span>
      </div>
    </div>
    <div class="orc-card">
      <div class="orc-tabs">
        <div class="orc-tab-list" role="tablist" aria-label="Release timeline">
          <button class="orc-tab" id="tab-now" role="tab" data-orc-tab data-orc-panel="p1" aria-controls="p1" aria-selected="true">Now</button>
          <button class="orc-tab" id="tab-next" role="tab" data-orc-tab data-orc-panel="p2" aria-controls="p2" aria-selected="false">Next</button>
        </div>
        <div class="orc-tab-panel" id="p1" role="tabpanel" aria-labelledby="tab-now" tabindex="0">…</div>
        <div class="orc-tab-panel" id="p2" role="tabpanel" aria-labelledby="tab-next" tabindex="0" hidden>…</div>
      </div>
    </div>
    <div class="orc-card">
      <orc-chart kind="line" label="runs/day, last 6" data="[3,5,4,7,6,9]"></orc-chart>
    </div>
  </div>
</body>
</html>
```

Use unique tab and panel IDs for each group. Set one tab's `aria-selected` to
`true`; if omitted, the kit selects the first enabled tab. For a vertical tab
list, set `aria-orientation="vertical"` and use Up/Down. Changing the dashboard
theme rebuilds the iframe, so tab selection and other running page state reset;
the saved HTML and version pin stay unchanged.

## Component tags

For shorter markup, use the kit's built-in Web Components. They reuse the same
styles and tab behavior without a framework, network request or custom script.
Existing `orc-*` classes remain supported. Elements use the document's normal DOM
so your CSS and scripts can inspect them.

```html
<!doctype html>
<html><head><meta name="orc-kit" content="3"><title>Release status</title></head>
<body>
  <orc-page>
    <h1>Release status</h1>
    <orc-grid>
      <orc-card><orc-stat label="Open tasks" value="12"></orc-stat></orc-card>
    </orc-grid>
    <orc-card>
      <orc-badge tone="success">Healthy</orc-badge>
      <orc-tabs label="Release timeline">
        <orc-tab label="Now">Current release</orc-tab>
        <orc-tab label="Next">Next release</orc-tab>
      </orc-tabs>
    </orc-card>
    <orc-table>
      <table><thead><tr><th>Task</th><th>Status</th></tr></thead>
      <tbody><tr><td>Ship kit</td><td>Ready</td></tr></tbody></table>
    </orc-table>
    <orc-card>
      <orc-chart kind="bar" label="Runs per day" unit="runs"
        data='[{"label":"Mon","value":12},{"label":"Tue","value":18},{"label":"Wed","value":9}]'></orc-chart>
    </orc-card>
  </orc-page>
</body></html>
```

`orc-page`, `orc-grid`, `orc-row` and `orc-card` wrap ordinary content; `orc-chart`
draws from its attributes (see [Charts](#charts-and-libraries)). `orc-stat` renders
its `label` and `value` attributes as text and updates when they change. `orc-badge`
accepts `tone="success"`, `warning` or `error`; omitting it uses neutral styling. Keep
a standard `<table>` inside `orc-table` so browsers preserve table markup correctly.

`orc-tabs` generates labeled buttons and panel relationships from its direct
`orc-tab` children. Add `selected` to select an initial panel, `disabled` to skip
a tab, or `orientation="vertical"` on the group for Up/Down navigation. Define
the tab structure before inserting the group; changing its child tabs after
initialization is not supported. All tabs disabled leaves all panels hidden.
The theme and sandbox rules above apply equally to these components.

## Charts and libraries

Use `<orc-chart>` for the common cases instead of hand-rolling axes and tooltips:

```html
<orc-chart kind="bar" label="Runs per day" unit="runs"
  data='[{"label":"Mon","value":12},{"label":"Tue","value":18}]'></orc-chart>
```

`data` is a JSON array of numbers or `{label, value}` objects; bare numbers are labeled
by position. `kind` is `bar`, `line` (default), `area` or `sparkline`; a sparkline drops
axes and labels. Optional `height`, `min` and `max` control the shape. The component
draws inline SVG with the theme's `--chart-line`, `--chart-grid` and `--chart-text`
tokens, so it renders identically in the editor preview and the chat artifact with no
network request and no CSP change. Hover a bar or point for its value. Charts require
kit version 3.

For anything the component does not cover, draw inline SVG or CSS bars inside
`.orc-chart`. A CDN library (Chart.js, ECharts) loads only in the editor preview: the
chat artifact frame runs a CSP that blocks network requests. When you must support both
views, inline the library code or prefer SVG. A hand-written themed CSS page and the
same page with the kit measured 1755 vs 926 bytes of pad content on the docs example
(the kit's own CSS rides along for free).

## For ORC maintainers

The kit lives in `packages/web/src/lib/orc-kit.ts`; token blocks must stay identical to
the dashboard's `:root` / `:root.dark` in `packages/web/src/index.css` (a unit test
enforces it). To change the kit: add the new version to `ORC_KIT_STYLESHEETS`, set
`ORC_KIT_VERSION`, keep retired CSS in the map, and update this reference.
