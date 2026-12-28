# Audit catalogue

Read a rendered state first, then the source. Screenshots come from a dev server
with demo data at 1440 dark, 1440 light and 390.

## Finding format

```text
[severity] surface · location — symptom → cause (file:line) → smallest honest fix
```

Example:

```text
[inconsistency] Jobs · empty list — the panel shows "No jobs configured" with no
next step → views/Jobs.tsx:... renders a bare paragraph → use the shared empty-state
pattern with one action that opens the job editor.
```

Rules of evidence:

- One finding, one symptom. No bundles.
- Cite the rendered state (`/jobs, empty, 1440 dark`) and the line that causes it.
- A contrast, size or spacing claim needs the measured value. Otherwise say "reads
  tight" and treat it as taste, not a defect.
- If you cannot see it in a screenshot, it is not a finding yet.
- Re-check a candidate in light mode and on phone before promoting it to a defect.

## Comparative review

When a user provides an example, inspect the comparable workflow in the example
and in a populated ORC screen. Start with what each interface gives priority to
while the user performs the same action. Then use source, component states, and
measured dimensions to explain the difference. If only source is available for
the reference, identify which observations come from code.

- Check the actual pane width, including a narrow docked inspector inside a wide
  desktop window. Look for aligned icon and text insets, shared text baselines,
  stable trailing action positions, and repeated metadata.
- Check the hierarchy of buttons and color in default, hover, keyboard-focus,
  selected, disabled and warning states. Compare the resting view in both themes
  and grayscale. Explain why an accent, fill, border or larger control is needed.
- Inspect the computed font stack, size, weight and line height on the screenshot
  platform. Check long titles with their real leading marks and trailing actions.
  Preserve the full accessible label when visual text truncates. Report a typeface
  change separately from changes to type scale, spacing or overflow.
- Measure the actions that wrap or shift. Describe the visible problem and its
  cause before proposing an ORC-native change. Carry the principle into a shared
  pattern when several rows need it. Keep private reference names and assets out
  of published work.
- Recapture the same state after editing. When action alignment matters, verify
  the shared row position, target size, accessible name and overflow at the
  narrowest supported pane as well as on the phone.

## Severity

- **defect** — broken behavior, unreadable text, clipped content, unreachable action,
  wrong state shown.
- **inconsistency** — same concept rendered two ways in one product.
- **taste** — coherent but not our voice; propose, do not assert.

## Sign catalogue

### Surfaces and color

- Gradient fills on backgrounds, cards, buttons or the active nav item → one neutral
  surface, accent only where it means something.
- Gradient text in a heading, number or wordmark → solid text; emphasis comes from
  size and weight.
- Colored glow, haloed pills, `drop-shadow` on emoji → remove; depth comes from
  surface steps and hairlines.
- Radial washes, blurred blobs or noise fields behind content → remove.
- Saturated or neon borders → the border token as a hairline.
- Five near-identical tints of one hue for text → three roles: primary, secondary,
  muted.
- Every control emphasized, so nothing leads → one accent per view, twice at most.
- Translucent "glass" with an inner highlight → the raised surface plus a hairline.
- A ramp that ignores the brand → tint neutrals toward it through tokens, not by
  hand-picking hex values in a component.

### Type

- Headings at 800–900 → 400–500; size carries hierarchy.
- Uppercase with wide tracking as a default label style → sentence case, except the
  documented table header and keycap roles.
- More than three sizes or weights in one panel → scale tokens only.
- Mixed number formats in one view, or proportional digits in a column → one format
  and `tabular-nums`.
- Negative tracking under 16px → zero.
- Italic used for emphasis → weight or color.
- A headline or empty-state title that would fit any product → name what this screen
  actually does.

### Icons

- Emoji as an icon, status or count → line icon or plain number.
- Icons in many sizes and colors → 14px inline, 16px standalone, text role color.
- Icons that do not share a column → one fixed icon box per row.
- A sparkle for anything agentic → a plain icon only where it explains something.

### Spacing and shape

- Arbitrary values such as `mt-[13px]` or `h-[31px]` → steps of 4.
- Sibling rows with different heights, gaps or padding → one row height and gap.
- Equal gaps inside a group and between groups → tighter inside, larger between.
- Radius soup, or a pill for every filter and badge → radius by role, and
  inner radius = outer − padding, never below 4.
- A border or shadow around something that already has a heading or surface step →
  remove one boundary.

### Copy

- Greeting headlines and time-of-day salutations → the page or the period as title.
- Exclamation marks, `!!`, and hype words (supercharge, seamless, unlock, magic,
  revolutionize, AI-powered) → what the thing does, for whom.
- A change without a baseline (`+12%`) → `+12% vs last week`.
- Prose placeholders (`Search anything...`) → `Search`.
- Trailing periods on labels and buttons.
- Fake-looking demo data (`$123,456`, `[X]`, lorem) → plausible names and numbers.
- Duplicated helper text, or a paragraph where a label belongs.
- The same action named differently in two places → one verb.

### Components and data

- Glowing or pill-shaped counts, plan badges and "New" tags → quiet mono text, a
  keycap, or nothing.
- Charts with rainbow, glowing or pill bars, or uppercase axis labels → one or two
  series, muted grid, mono labels, one highlight color.
- A sparkline in every stat card → the number, its label and its change.
- Equal cards each carrying a chart → one main chart and compact stats beside it.
- A logo as a gradient tile, glossy orb or wordmark with a sparkle → flat mark or
  the wordmark alone.
- A table that mixes status color, icon and badge for the same state → one signal.

### Motion

- `transition-all`, or `hover:scale` on static cards and buttons → color or surface
  step on hover, a small scale down on press.
- Pulse, ping or breathing glow on something that is not live → static.
- Spring, bounce or overshoot on simple UI → one ease-out curve.
- Entrances flying in from several directions → one short fade and rise.
- Animating width, height, top or left → transform and opacity.
- Parallax, scroll-linked motion, floating loops → static layout.

### Visuals and brand

- Glossy blobs, orbs, liquid chrome, nebulae, robots, glowing brains or circuit
  lines as "AI" imagery → the product's own surface, or one concrete metaphor.
- Text, buttons or a logo baked into an image → real DOM text over a clean image.
- An image with a different black or a hard rectangular edge → match the page
  background or fade the edge with a mask.
- A visual on every section → one, where it carries meaning.
- Stock photos of people at laptops → the real product state, or nothing.
- Glyph, halftone, dither or duotone treatments → marketing and docs only, never
  in-product chrome.
- Generated imagery without approval, or without real alt text → ask first, and say
  what is shown.

### Template look

Not slop by themselves, but what a cleaned screen collapses into when nobody made a
decision:

- An interchangeable grey theme on a product with a point of view.
- A headline that survives swapping the product name.
- A hero slot that is an empty box or a generic picture.
- Every screen getting the same layout, density and accent regardless of content.

If you find one, the fix is a decision, not a style tweak: name the direction and
record the rule it produces.

### Right to left

Only when the screen is actually RTL:

- `dir` and `lang` on the root; logical properties (`ms-*`, `me-*`, `start-*`,
  `text-start`) instead of `ml-*`, `mr-*`, `left-*`.
- Mirror directional icons only (back, next, indent, send); never flip containers
  with `scaleX(-1)`, which mirrors the text too.
- Keep code, URLs and signed numbers LTR with `<bdi>` or `unicode-bidi: isolate`.
- No letter spacing on Arabic, no fake italic or bold, and one digit system per
  screen.

## Per-surface checks

**Settings** — one heading level per group; help behind `HelpPopover`; immediate
save stated once; long forms group by task, not by field count; no duplicated
section boundaries between panels.

**Terminals** — the viewport owns the space; chrome stays at the edges; tabs and
actions do not compete; empty state explains how to start a session; status is
visible without hovering.

**Jobs** — schedule and last run readable at a glance; failures surfaced, not
color-only; bulk actions stay secondary until selection; empty state points at the
first job.

**Rules** — applied versus templates is obvious; a row shows trigger, effect and
scope without opening it; one save path; validation next to the field.

**Library and packages** — the catalog reads as a catalog, not a dashboard; format
and search filters share one row; counts sit with results; broken packages are
errors with a path.

**Dashboard** — last known state first, trends second; empty sections do not reserve
decorative space; charts stay legible in grayscale; stats are numbers, not
sparklines; one primary action.

**Notifications** — needs-you outranks everything; unread is a single indicator, not
three; the empty state is a sentence, not a panel; read and snoozed stay reversible.

**Chat** — composer is the anchor; message actions appear on intent; tool and system
output recedes; long turns stay scannable; the side panel never competes with the
thread.
