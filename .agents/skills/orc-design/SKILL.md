---

name: orc-design
description: Run an evidence-based design audit or polish pass on ORC. Use when a view feels noisy, generic or inconsistent, when reviewing empty states, spacing, typography, motion, iconography or copy, when the user asks for a polish/slop audit, or before shipping a new surface. Holds ORC's audit method and the growing lesson ledger.
---

# ORC design audits and polish

`DESIGN.md` is the design contract. This skill is the method for changing what it
describes, plus the record of what we already learned. When the two disagree, the
contract wins and this skill gets corrected.

## When to use

- "This view feels off / noisy / generic / too busy."
- A polish audit of one surface group (settings, terminals, jobs, rules, library,
  dashboard, notifications, chat).
- Reviewing an empty state, toolbar, list row, popover, dialog or new component.
- Before declaring a UI feature done.

Not for building a new feature from scratch. Use `orc-ui` for that, then run this
audit on the result.

## Method

Use the shared [before and after review](../orc-ui/screenshot-gate.md#before-and-after-review) for proposals and final evidence. Include the clean pair, a numbered After image and the matching What to look for list.

Begin with the user request and the shortest existing path. Check the interaction in Assistant chat and the current product before proposing a surface. Show the specific gap and get direction on any new workflow. A feature name alone does not imply a new page, action or dialog.

```text
- [ ] 1. Scope: name the surfaces and the states you will inspect. No open-ended "whole app".
- [ ] 2. Baseline: run the dev server with demo data; capture desktop 1440 dark, 1440 light
         and phone 390 for every state you intend to change. For a requested reference
         comparison, follow the comparative review in audit.md before proposing fixes.
- [ ] 3. Evidence: read the rendered screenshots before the source. Every finding cites a
         visible symptom and a file:line. "Feels cheap" is not a finding.
- [ ] 4. Findings: group by class (layout, hierarchy, density, type, motion, states, copy).
         Mark severity: defect, inconsistency, taste.
- [ ] 5. Direction: propose one coherent direction and what it will not change. Name the
         risk. Do not start editing yet.
- [ ] 6. Approval: wait for explicit ok on the findings and the direction.
- [ ] 7. Apply in small batches, one surface group per commit; re-read the batch visually.
- [ ] 8. Verify: fresh screenshots of every touched state, desktop and phone, self-inspected.
- [ ] 9. Codify: add a row to lessons.md; move any durable rule into DESIGN.md in the same
         or a follow-up docs PR.
```

Audit is read-only. No edits between step 3 and step 6, even obvious ones.

## Non-negotiables

- **One source of truth.** Tokens, type scale, radii and motion values come from
  `DESIGN.md`. Never introduce a second palette or an inline one-off value.
- **Content over chrome.** If a change adds a border, shadow, fill, badge or divider,
  justify what it separates. Two quiet elements do not need three boundaries.
- **Show the product, not an abstraction.** A visual earns its place by showing a real
  state or one concrete object from the work. No decorative gradients, gradient text,
  glow, glass or "AI" imagery; generated images need explicit approval and real alt text.
- **Review the whole task.** Follow the usual entry point with populated data.
  Identify what the user is reading and what they can do next. Flag duplicate
  actions, empty secondary rows, misleading labels and controls for another state.
  Compare the title, menu and remaining content space at phone width with the
  approved references. Check the relevant interaction in DESIGN.md.
- **Hierarchy survives grayscale.** Check the screenshot in black and white; if the
  primary action and the page title read the same weight, hierarchy is wrong.
- **Calm by subtraction.** Remove the second emphasis before adding a new one. One
  primary action per view, one accent per row, no emoji, no exclamation marks, no
  decorative motion.
- **Density is a feature.** Secondary lists stay collapsed summaries with slim rows and
  editors on demand. Do not turn a working screen into stacked cards.
- **States are part of the design.** Every list needs loading, empty, error and
  populated states. Empty states name the next useful action; errors stay distinct from
  empty results.
- **Motion is named properties only.** `transition-colors`, `transition-transform`,
  `transition-opacity` or one explicit property, around 120–180ms, honoring reduced
  motion. Never `transition-all`.
- **Copy is design.** Labels stay short, verbs stay concrete, help text lives in
  `HelpPopover`. Do not rewrite user-facing copy as a side effect of a layout change.
- **Demo data only.** Never use a real workspace, agent output or secret in a review
  screenshot, and never commit review screenshots.

## Already settled across the app

Do not spend an audit rediscovering these, and do not "fix" them again:

- `transition-all` is gone app-wide.
- `animate-pulse` survives only on skeletons and live indicators.
- Metadata floor is 12px, except the two documented fixed-geometry cases.
- Icons are 14px inline with text and 16px for standalone actions.
- The header Search keycap follows its documented chip spec.
- The sidebar, header and canvas share one base background.

If a mechanical check for one of these fails, that is a regression to report, not a
style preference to debate.

## What a polish pass may not do

- Change palette, brand assets, logo or icon set.
- Re-architect navigation or move a feature between pages.
- Rename product concepts or rewrite empty-state copy beyond a sentence.
- Add a dependency, animation library or effect for a single surface.
- Bundle unrelated surfaces into one "cleanup" PR.

Out-of-scope discoveries go into the findings list as follow-ups instead.

## References

- `audit.md` — sign catalogue (surfaces, type, icons, spacing, copy, components, data, motion, visuals, RTL), finding format, and per-surface checklists.
- `lessons.md` — what previous passes taught us, with the rule each lesson produced.
- `../orc-ui/SKILL.md` — building UI, shared primitives, tests and the screenshot gate.
- `../../../DESIGN.md` — the contract.

## Keep this skill true

A polished PR without a lesson is a missed one, but a lesson without a rule is noise.
After every merged polish change:

1. Add one row to `lessons.md`: the surface, the mistake or improvement, and the rule.
2. If the rule should bind future work, write it into `DESIGN.md` in the same PR.
3. If a lesson contradicts the contract, fix the contract in a docs PR, then update the row.
