# UI screenshot capture and visual signoff before merge

Every PR that changes user-visible UI must include visual proof of the changed states for visual review and approval before merge. Passing unit/E2E tests or token lint does **not** replace visual inspection.

## Before and after review

Inspect the comparison locally. Label both images **Before** and **After**
on the comparison itself, including the revision or mock label. Keep intermediate
iterations local. Attach local screenshots directly to the PR without asking for approval.
Honor explicit requests for local review first. Ask before attaching images
separately, for example to a file host. If attachment fails, keep the files
local while troubleshooting.

Use this format for design proposals and the final PR review. Show the proposal
before substantial visual changes. A mock must be clearly labeled. For final
review, replace it with the actual candidate and identify both revisions.

1. Capture **Before** and **After** with the same realistic synthetic content,
   route, theme, viewport, pane width, scroll anchor and interaction state.
   Keep saved font, text size and width preferences identical. For chat, include
   a populated long turn on desktop and phone. Check a narrow side chat and
   supported width settings. When streaming changes, compare the same answer
   during streaming, after completion and on reload.
2. Keep **Before** clean. Provide a clean **After** and a **marked After**.
   Put numbered outlines or pointers directly on the changed regions of the
   After image. Add a short text label for each mark in a clear margin or a
   keyed legend. Keep controls, code, errors and focus rings unobscured.
   Use a separate image for each state when a single frame gets crowded.
3. Include a numbered **What to look for** list beside the pair. Match every
   number to the image. Say what moved, appeared or disappeared, how to reach
   it now, and whether it costs another tap. Distinguish existing behavior,
   approved decisions, fixes and the specific choices still awaiting direction.
   For example, “1. Message actions — Copy and Fork move into ⋯ on phones.
   One extra tap. Retry stays visible.”
4. Verify the marks against the actual controls at display size and open every
   link. Inspect both clean and marked captures yourself. Keep private content,
   credentials and local reference material out of all images and captions.

## 1. Capture rules

- **Synthetic demo data only**: capture from a dev server or Playwright fixture using isolated synthetic data (fake project names, temp `ORC_HOME`, mocked/seeded API responses). **Never capture from a real workspace or real user data.**
- **Required states**:
  - **Desktop (`1440x900`)**: populated default state, plus dark **and** light theme whenever surfaces, colors, borders, or contrast changed.
  - **Phone (`390x844`)**: populated view proving no horizontal overflow, readable truncation, and touch-sized (`44px`) controls.
  - **Interactive / edge states**: expanded disclosures, open popovers (`HelpPopover`), validation/error states, or empty states touched by the change.
- **Capture to a temporary directory** outside the repo (for example `/tmp/orc-pr-<issue>-screens/`), never into the git working tree.

Example Playwright capture pattern inside an E2E spec:

```ts
const screenshotDir = process.env.ORC_SCREENSHOT_DIR;
if (screenshotDir) {
  await page.screenshot({ path: `${screenshotDir}/feature-desktop.png` });
}
```

Run with:

```bash
PW_SHARDS=1 ORC_SCREENSHOT_DIR=/tmp/orc-pr-screens \
  bun packages/web/scripts/run-e2e.ts tests/e2e/<spec>.e2e.ts
```

## 2. Self-inspect every image before attaching

Read every captured PNG directly and audit it cold before attaching:
- Does hierarchy read cleanly without excessive borders, fills, or visual clutter?
- Are icons, chevrons, badges, and timestamps aligned (e.g., expanded disclosure chevrons pointing down, not stuck right)?
- On phone (`390px`), is every title/summary legible with clean truncation, zero horizontal clipping, and full `44px` tap targets?
- In light and dark themes, is contrast clear on muted labels, borders, errors, and `HelpPopover` overlays?
- Are there any stray debug overlays, real workspace paths, or empty placeholders where populated data should appear?

Fix any visual defect first, re-run tests, and re-capture before posting.

## 3. Attach to the PR and request visual signoff before merge

After local inspection, attach the local demo screenshots directly to a PR comment using `scripts/attach-screenshots.sh` (or `gh pr comment <pr> --attach '<path>#<alt>'` directly):

```bash
bash .agents/skills/orc-ui/scripts/attach-screenshots.sh <pr-number> \
  "Populated demo-data states for <feature> (synthetic fixtures, no real workspace data)." \
  /tmp/orc-pr-screens/feature-desktop.png#Desktop-default \
  /tmp/orc-pr-screens/feature-phone.png#Phone-390px
```

- **Never commit approval screenshots to the repository.**
- Only update `docs/public/screens/` when a `docs/docs/` page actively references that screenshot (and recapture stale docs screenshots from demo data in the same PR).
- State the revision captured and any outstanding hands-on testing in the PR comment.
- After a UI change, repeat the local comparison and inspection before updating the PR images.
