---

name: orc-ui
description: Design, build, test, and visually verify ORC web UI changes following DESIGN.md, shared React/Tailwind patterns, desktop and phone parity, and visual signoff before merge. Use when creating or modifying anything in packages/web, styling, layouts, components, or reviewing UI states.
---

# ORC UI craft and visual approval

ORC is a calm, precise daily coding-agent workspace. Content and current work carry the emphasis; chrome stays quiet. Read [DESIGN.md](../../../DESIGN.md) before substantial UI work and load the companion reference for your current step.

## UI development checklist

First check whether the request belongs in chat or an existing view. Reuse the workflow as well as the components. For example, ordinary delegation and project recall already have session and knowledge tools. Add a new control only for an approved interaction that is missing. Confirm a person can complete chat-driven work without visiting a management screen to advance each step.

```text
- [ ] 1. Align with design-system.md (tokens, density, elevation, HelpPopover copy budget)
- [ ] 2. Reuse ORC primitives from patterns.md (ViewHeader, FormDialog, ResponsiveFilters, ActionHelp)
- [ ] 3. Guarantee phone (<768px) parity (44px touch targets, 16px inputs, zero horizontal overflow)
- [ ] 4. Add/update unit tests (packages/web/tests/unit/) and data-testid Playwright E2E specs
- [ ] 5. Follow the before and after review in screenshot-gate.md. Pair identical demo states, mark the After image and include the numbered What to look for list.
- [ ] 6. Inspect the whole viewport at actual size. For chat, open a populated
  session from the list, check the latest reply and bottom composer, then test
  queued work and read-only history separately against DESIGN.md. Check that
  each screenshot shows the intended route and state. Fix defects before attaching.
- [ ] 7. Attach screenshots via scripts/attach-screenshots.sh and request visual signoff before merge. Label each state and keep the PR preview links current.
```

## Non-negotiable rules

- **Calm surfaces**: sidebar, header, and main canvas share the same base background. No layered card-in-card dashboard boxes, no decorative gradients, glow, glass effects, or filled pill noise. Hierarchy must survive grayscale.
- **Compact disclosure**: secondary lists start as a quiet collapsed summary, expand to slim rows, and open editors on demand.
- **Help lives in `HelpPopover`**: keep long explanations and field guidance behind an info icon (`<= 260` characters, enforced by `packages/web/tests/unit/copy-budget.test.ts`), working on hover, keyboard focus, tap, and Escape/outside dismiss. Keep labels, values, concise status, validation errors, and essential action warnings visible.
- **Desktop and phone parity**: same actions and logic on both. Phone defaults to compact lists, full-width detail sheets, 44px touch targets, and `/notifications` as a full page (never a modal).
- **Visual signoff before merge**. Follow [Delivery and approvals](../../../AGENTS.md#delivery-and-approvals). Capture and inspect synthetic demo screenshots, open the ready PR and show the labeled comparison locally. Attach local demo screenshots directly with `gh pr comment --attach` without asking. Separate image uploads require approval. Never publish real workspace data or commit approval screenshots.

## References and scripts

- [design-system.md](design-system.md) — palette tokens, typography, shapes, spacing, elevation, and `HelpPopover` copy budget
- [patterns.md](patterns.md) — shared ORC components, forms, chat/session list exceptions, mobile rules, and unit/E2E test structure
- [screenshot-gate.md](screenshot-gate.md) — demo-data capture recipe, self-inspection checklist, and the visual approval workflow
- `scripts/attach-screenshots.sh` — validates local screenshots are untracked and attaches them directly to a PR via `gh pr comment --attach` with the standard demo-data and signoff header
- `../orc-design/SKILL.md` — evidence-based design audit and polish method, plus the lesson ledger

## Keep this skill true

When `DESIGN.md` approves a new shared component, token refinement, or phone pattern, update `design-system.md` or `patterns.md` in the same or follow-up PR.
