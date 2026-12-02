# Visual inspection protocol

How to catch what an accessibility snapshot cannot: misalignment, uneven shapes,
bad spacing, broken wrapping. Use two instruments together.

- **Vision (look_at_image)**: judges the overall look. Is it balanced, intentional,
  clear? It is poor at exact pixel values and can be wrong.
- **Geometry script (`geometry-audit.js`)**: measures exact heights, gaps, drift and
  spill. Numbers are reliable, but they cannot tell whether a difference is intended.

A finding needs both: the script (or your own measurement) shows the defect, and the
screenshot shows a user would notice it. Prefer the script for anything measurable.

## Budget

Each look_at_image call uses part of the user's daily allowance. Make one call per
distinct page state (a new page or a major layout change), not per click. Ask one
specific question per call. Never ask about the same image twice. The mobile check
gets one call per story at most. If an answer disagrees with the measurements, trust
the measurements.

## The look pass

Save the screenshot inside the project folder, then:

```
look_at_image(path="docs/ux-walker/shots/STORY-007/step-3.png",
  question="List what you see on this screen, then answer yes/no with the element names: (1) Do repeated cards, tiles or rows differ in height, width, radius or padding? (2) Do left edges and tops that should line up actually line up? (3) Are gaps between siblings equal? (4) Is any button, tab or chip label wrapped onto two lines, cut off, or overflowing its container? (5) Which single element looks like the primary action, and is it clearly the most prominent? (6) Is any fact shown more than once?")
```

Adapt the question to the screen. Keep it under about 100 words and make it concrete.
Record one sentence per screenshot in walk-report.md: what the screen shows, and what
failed the look pass.

## The measure pass

Run at each distinct page state:

```bash
agent-browser --session $S eval --stdin < "$SKILL_DIR/references/geometry-audit.js"
```

Output is JSON:

| Field | Meaning | Typical finding |
|-------|---------|-----------------|
| `pageOverflowX` | px of horizontal page scroll | `layout`: something is wider than the viewport |
| `unevenRows[]` | similar siblings in one row with mismatched `heights`, `widths`, `gaps` or `topDriftPx` | `consistency`: cards with different shapes, uneven gutters |
| `overflowSpills[]` | content escaping a container with `overflow: visible` | `layout`: text or element spilling out |
| `wrappedControls[]` | short control labels forced onto 2+ lines | `layout`: wrapped button or tab labels |

Rules:
- Confirm each script hit in the screenshot (or with `get box`) before logging it.
  Skip it if the variance is deliberate, such as a featured card.
- Thresholds already skip small noise (more than 8px shape variance, 4px gap variance,
  3px top drift). Do not report smaller differences.
- One systemic defect is one finding. If the same card is uneven on five screens, log
  one finding that lists all five.

## Ad-hoc measurements

```bash
agent-browser --session $S get box "<selector>"
agent-browser --session $S get styles "<selector>"
```

Compare two boxes to prove a misalignment. Findings with numbers ("left edges differ
by 7px: 24px vs 31px") get fixed; "looks slightly off" gets ignored.

## Responsive spot-check

Once per story, on its main screen:

```bash
agent-browser --session $S set viewport 390 844
agent-browser --session $S screenshot docs/ux-walker/shots/<story>/mobile-check.png
agent-browser --session $S eval --stdin < "$SKILL_DIR/references/geometry-audit.js"
agent-browser --session $S set viewport 1280 800
```

The script usually finds wrap and overflow problems at narrow width first. Use the one
look_at_image call only if the script reports something or the page looks unusual.

## Theme spot-check (only if the app has dark and light modes)

```bash
agent-browser --session $S set media dark
agent-browser --session $S screenshot docs/ux-walker/shots/<story>/dark-check.png
agent-browser --session $S set media light
```

Look for unreadable text, hard-coded light backgrounds and invisible borders.
