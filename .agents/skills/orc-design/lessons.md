# Lesson ledger

One row per lesson from a real pass. A lesson earns its place only if it changes a
decision next time. `DESIGN.md` remains the binding contract; this file explains why
the rule exists.

| Date       | Surface                    | Lesson                                                                                                                                 | Rule lives in                               | Status   |
| ---------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | -------- |
| 2026-11-28 | app-wide motion            | Generic transitions animate layout and unrelated properties; naming the property keeps motion intentional.                             | `DESIGN.md` Feedback and motion             | codified |
| 2026-11-28 | notifications              | The unread count is a fixed-geometry badge. Enlarging it to the 12px floor breaks the badge, so it is a documented exception.          | `DESIGN.md` Typography                      | codified |
| 2026-11-28 | flow graph                 | SVG node text is part of a diagram, not UI metadata. It keeps 10–11px and stays out of the type scale.                                 | `DESIGN.md` Typography                      | codified |
| 2026-11-28 | header search              | A shortcut hint is trustworthy only when it shows the real modifier, fits the toolbar and disappears on touch. Hence one keycap spec.  | `DESIGN.md` Keyboard                        | codified |
| 2026-11-28 | controls                   | Icon size follows placement, not importance: 14px beside text, 16px when the icon is the control.                                      | `DESIGN.md` Shapes                          | codified |
| 2026-11-28 | app-wide motion            | `transition-all` and decorative pulse had already been cleared before this pass; re-auditing settled signs wastes a cycle.             | this skill, "Already settled"               | adopted  |
| 2026-11-28 | jobs, terminals, dashboard | A bare "No X" line states a fact and stops. The empty state owes the user the next action.                                             | `DESIGN.md` Feedback and motion (principle) | open     |
| 2026-11-28 | review process             | A polish pass spread over several surface groups cannot be judged from screenshots. One group per commit.                              | this skill, Method                          | adopted  |
| 2026-11-28 | surfaces                   | Effects that exist to announce "designed" — gradients, glow, glass — read as filler; hierarchy comes from surface steps and hairlines. | this skill, audit.md                        | adopted  |
| 2026-11-28 | visuals                    | AI-default imagery describes a category, not the product. A real product state or one concrete object says what the product does.      | this skill, audit.md                        | adopted  |
| 2026-11-28 | copy                       | Greeting headlines, hype words and bare deltas state nothing. Name the page, the action and the baseline.                              | this skill, audit.md                        | adopted  |

| 2026-12-04 | session inspector | At desktop dock width, boxed actions and changing text made rows wrap unevenly. Shared insets and one trailing action group kept both layouts aligned. | `DESIGN.md` Controls | codified |
| 2026-12-04 | comparative design review | Reviewing matched work states and measuring pane width exposed button, color and alignment problems before choosing a design change. | this skill, audit.md | adopted |

`open` means observed in an audit and awaiting approval. Do not describe an open
row as a rule.

## Adding a row

1. Write the surface, the lesson in one sentence, and where the rule now lives.
2. If the lesson changes behavior, add the rule to `DESIGN.md` in the same PR and
   mark the row `codified`.
3. If the lesson is about our process, mark it `adopted` and point at the section of
   this skill it changed.
4. If a later pass proves a row wrong, rewrite it. Do not stack a second opinion
   underneath; the ledger records the current lesson, not its history.

### Chat comparison fidelity

A changed chat width or font size can make a mock look denser by overriding the user’s preferences. Hold those settings constant, mark the changed areas on After, and identify each decision in the [review list](../orc-ui/screenshot-gate.md#before-and-after-review).
