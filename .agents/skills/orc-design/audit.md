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

## Severity

- **defect** — broken behavior, unreadable text, clipped content, unreachable action,
  wrong state shown.
- **inconsistency** — same concept rendered two ways in one product.
- **taste** — coherent but not our voice; propose, do not assert.

## Sign catalogue

**Hierarchy** — competing primaries, title and action at equal weight, every row
shouting, accent colors used for decoration, status color repeating in three places.
Fix by removing emphasis, not by shrinking everything.

**Density** — card inside card, a border around a section that already has a
heading, stacked paddings that double the gutter, a list that could be a summary,
controls that could be a single toolbar. Compare against the surrounding view's
gutter before changing a value.

**Typography** — more than three sizes in one panel, semibold supporting text,
uppercase labels used as decoration, sub-12px text outside the two documented
exceptions, mono used for prose, numbers that do not align.

**Spacing and shapes** — mixed radii, pill-shaped filters in a squared toolbar,
consumer-app shadows in a flat surface, dividers under every row, alignment that
follows neither the text baseline nor the control edge.

**Motion** — property-agnostic transitions, layout animation, hover motion on
static content, missing reduced-motion handling, durations outside 120–180ms for
user-triggered feedback.

**Icons** — sizes off the 14/16 step, icon-only controls without an accessible
name, two icon families, icons colored as decoration, chevrons with no state.

**States** — an empty state with no next action, an error styled like an empty
result, a spinner where a skeleton belongs, layout shift between states, "no
results" that does not say how to clear the filter.

**Copy** — vague empty text ("Nothing here"), duplicated helper text, a sentence
where a label belongs, long guidance outside `HelpPopover`, inconsistent verbs for
the same action ("Create" here, "Add" there).

**Mobile** — horizontal overflow, targets under 44px, inputs under 16px, a modal
where the pattern calls for a full page, actions hidden with no replacement.

## Per-surface checks

**Settings** — one heading level per group; help behind `HelpPopover`; immediate
save is stated once; long forms group by task, not by field count; no duplicated
section boundaries between panels.

**Terminals** — the viewport owns the space; chrome stays at the edges; tabs and
actions do not compete; empty state explains how to start a session; status is
visible without hovering.

**Jobs** — schedule and last run readable at a glance; failures surfaced, not
color-only; bulk actions stay secondary until selection; empty state points at the
first job.

**Rules** — applied versus templates is obvious; a rule row shows trigger, effect
and scope without opening it; the editor keeps one save path; validation appears
next to the field.

**Library and packages** — the catalog reads as a catalog, not a dashboard; format
and search filters share one row; counts sit with results; broken packages are
errors with a path.

**Dashboard** — last known state first, trends second; empty sections do not
reserve decorative space; charts stay legible in grayscale; one primary action.

**Notifications** — needs-you outranks everything; unread is a single indicator,
not three; the empty state is a sentence, not a panel; read and snoozed stay
reversible.

**Chat** — composer is the anchor; message actions appear on intent; tool and
system output recedes; long turns stay scannable; the side panel never competes
with the thread.