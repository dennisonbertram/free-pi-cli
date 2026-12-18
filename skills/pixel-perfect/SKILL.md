---
name: pixel-perfect
description: Pixel-perfect review of a rendered UI. Breaks a screen or component into parts, then loops through every part and sub-part against a design-failure checklist (fonts, spacing, white space, hierarchy, alignment, radii, legibility), measuring in the browser with Freepi capture_screenshot and look_at_image rather than judging by eye. Use for a pixel-perfect pass, layout/legibility check, or before calling any UI change done.
---

# Pixel-Perfect Review

The goal is a screen where nothing looks accidental. Break the screen into parts and check each part one at a time — a glance at the whole screen misses most defects because the eye fills in what it expects to see.

Read `references/failures.md` before you start. It is the checklist you apply to every part.

## When to use what

| Goal | Use this first | Notes |
| --- | --- | --- |
| Drive the live browser, run DOM measurements, and capture states | **`../browser/SKILL.md`** (`agent-browser`) | Measure exact computed `getBoundingClientRect()` and `getComputedStyle()` values. |
| Capture desktop (`1440×900`) & phone (`390×844`) screenshots inline | **Freepi `capture_screenshot(mode="url")`** | Renders inline `ImageCard`s right in the terminal. |
| Inspect zoomed crops and verify visual legibility/contrast | **Freepi `look_at_image`** | Always verify screenshots directly rather than guessing. |
| Broad multi-screen layout & responsive sweep | **`../ux-visual/SKILL.md`** | Pair with `pixel-perfect` when auditing a full flow. |

## 1. Render the real thing, in every state

- Open the real UI in a browser (`../browser/SKILL.md`). If the component sits deep in a flow, build a small local preview page with real data and real CSS, and never commit it.
- Capture every state: empty, default, hover or focus, selected, expanded ("show all"), error, loading, and answered or disabled.
- Capture every width the product supports. Always include a phone (`360–390 px`), and check light and dark themes if the product has both.
- **Check every layout the part appears in, not just the part.** Measure the left and right space around the part in each container (chat column, side panel, dialog, full screen, preview harness). Unequal space with no reason is a defect.
- **Confirm you are viewing the latest code.** After every edit, verify the served file contains the change before judging the screenshot.

## 2. Break the screen into components

Write the component tree down before judging anything, down to the smallest part that has its own font, color, radius, or spacing (badges, icons inside buttons, gaps between lines):

```
Card
├── Title
├── Filter chips (row, chip, active chip)
├── Grid
│   ├── Tile (image, selected ring, check badge)
│   └── Tile caption (name, secondary line)
├── Settings row (label, dropdown)
└── Footer (secondary link, primary button)
```

## 3. Loop through every component, then every part

For each component, and then for each part inside it:

1. **Measure it** using computed values in the browser, not guesses:

   ```js
   const r = (e, root) => { const b = e.getBoundingClientRect(), c = root.getBoundingClientRect();
     return { x: b.left - c.left, y: b.top - c.top, w: b.width, h: b.height }; };
   const s = e => { const c = getComputedStyle(e);
     return { font: `${c.fontSize}/${c.lineHeight} ${c.fontWeight}`, color: c.color,
              radius: c.borderRadius, pad: c.padding, gap: c.gap }; };
   const clipped = e => e.scrollWidth > e.clientWidth + 1;
   ```

   Record position, size, font size, line height, weight, color, radius, padding, gaps to neighbors, and whether any text is truncated.
2. **Zoom in on a screenshot of just that part** and inspect it with `look_at_image`.
3. **Apply every item in `references/failures.md`** to it. Write a verdict for each part: `OK`, or the defect plus the exact fix (property, current value, new value).
4. **Compare the part with its siblings.** Same-role parts must match exactly: every tile, chip, input, and section gap.

Do not skip a part because it "looks fine" — those are where missed defects hide.

## 4. Fix, then re-measure

- Fix with the project's design tokens (type scale, spacing scale, radii, colors) — never one-off values.
- After each round of fixes, reload, confirm the served code changed, and re-measure the parts you touched plus their neighbors.
- When a finding is a logic bug rather than visual, prove it with a test that fails before the fix.
- Stop when every part in the list has an `OK` verdict.

## 5. Report

List each component, the defects found with measured before/after values, and the screenshots for each width and state. State plainly which states or widths were not checked.
