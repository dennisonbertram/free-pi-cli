---
name: ux-visual
description: Exhaustive visual and hands-on design review of every page, layout and component, judged against strong UI norms. Screenshots and measures each surface (look_at_image plus DOM audits), tries it like a user, writes up problems, drafts three competing fixes per problem, scores them, implements the winner, and verifies it with tests and fresh screenshots. Use for "review the visual design", "audit the layout", "design critique", "check density and whitespace", "why does this page scroll".
---

# UX Visual

Review whether every surface looks and behaves like the work of a strong product team,
from the smallest component up to the whole layout. Then fix what is wrong: draft three
different fixes, score them, implement the best, and prove it with measurements and new
screenshots.

Take the view of a demanding senior designer and a first-time user at once. Do not
excuse a problem as an edge case, a framework default, or something only small screens
show. If a person would hesitate, squint, scroll for what should be one screen, hunt for
a control, or misread a label, it is a finding. Also say what is excellent. No invented
findings.

This skill runs on your default model. Do not switch to a more expensive model. You
cannot see images directly: judge screenshots with the `look_at_image` tool (a cheap
vision model), and use DOM measurements for everything measurable.

Everything runs in one agent, in order. There are no helpers to hand work to. Work on one
page, one problem cluster, one proposal at a time. Write each result to its file at once
and keep only a one-line summary in context. After a context reset, resume from
`docs/ux-visual/` (see "Resuming").

`$SKILL_DIR` means the folder that contains this SKILL.md. The geometry audit lives in
the sibling skill: `$SKILL_DIR/../ux-walker/references/geometry-audit.js`. The two skills
ship together.

## Options the user may give

url; `--scope <page|route|component>` (default: whole app); `--viewports <list>`
(default `1440x900,768x1024,390x844`); `--no-implement` (stop after the decisions);
`--max-fixes N` (default 8 clusters carried through to implementation); `--session <name>`.
With no arguments, detect the URL and start.

## Output

```
docs/ux-visual/
  inventory.md                pages, layouts, groups, components, states
  pages/<slug>/shots/<viewport>-<state>.png   (inside the project folder)
  pages/<slug>/audit.json     layout-audit and geometry-audit results
  pages/<slug>/findings.md    critique for this page
  problems.md                 clustered, ranked problems
  proposals/<cluster>/{A,B,C}.md   (+ mock screenshots if made)
  decisions/<cluster>.md      scores, winner, defense
  verification/<cluster>.md   after-measurements and screenshots
  run-history.json            clusters fixed, deferred, rejected, commits
  report.md                   final report
```

## Phase 0: Preflight

1. `command -v agent-browser`; if missing use `npx -y agent-browser` throughout. Run
   `agent-browser install` once if the browser is not installed.
2. Check the URL with curl. If nothing answers, start the dev server in the background
   with a log and saved PID, pick a free port, and stop only that PID at the end. Delete the saved browser state file (step 3) at the end too.
3. Auth: find how the app signs in (test users, seed data, e2e helpers). Sign in once in
   the session (`S=ux-visual-<domain>`), then `state save "${TMPDIR:-/tmp}/free-pi-ux-browser-state.json"`
   (outside the project, because it holds cookies; never commit it; delete it at the end of the run).
   Use test data only. Never act destructively on real data.
4. Design system: find tokens, the component library, and any enforcement script. Every
   fix lands in the design system first. Note the rules in `inventory.md`.
5. Reuse earlier work if present: `docs/ux-paths/catalog.md` (which states to visit),
   `docs/ux-flow/report.md` (decisions already made; do not reopen them),
   `docs/ux-visual/run-history.json` (skip clusters fixed earlier unless their surfaces changed).
6. `mkdir -p docs/ux-visual/pages docs/ux-visual/proposals docs/ux-visual/decisions docs/ux-visual/verification`

## Phase 1: Inventory

Write `docs/ux-visual/inventory.md`: every page or route with how to reach each state
(empty, loading, populated, long content, error, each role, signed out, transient UI such
as dialogs, menus, toasts); the layouts and which pages use them; the component groups
(toolbars, cards, forms, lists); the design-system components and where each renders.
This is the work list. Nothing is audited that is not listed.

## Phase 2: Inspect, one page at a time

Read `references/visual-heuristics.md` once first. Then for each page in the inventory,
fully finish it (including its findings.md) before starting the next.

For each viewport x state you reach:

1. **Capture.** `agent-browser --session $S set viewport <w> <h>`, reach the state, wait
   for a known element (live apps never reach network idle: use `wait --text` or a
   selector, with a short timeout), then
   `agent-browser --session $S screenshot docs/ux-visual/pages/<slug>/shots/<viewport>-<state>.png`
   and a `--full` copy for pages that scroll.
2. **Measure.** Run both audits and append the JSON to `pages/<slug>/audit.json`, keyed by
   viewport and state:
   ```bash
   agent-browser --session $S eval --stdin < "$SKILL_DIR/references/layout-audit.js"
   agent-browser --session $S eval --stdin < "$SKILL_DIR/../ux-walker/references/geometry-audit.js"
   ```
   `layout-audit.js` reports viewport fit and page scroll, off-screen primary actions,
   scroll containers, dead space, spacing-scale drift, type sizes, alignment, small
   targets, low contrast, overlaps and fixed overlays. `geometry-audit.js` reports uneven
   siblings, spills and wrapped controls. These numbers decide anything measurable.
3. **Look.** Make `look_at_image` calls for judgment only: hierarchy, clarity, balance,
   whether the screen looks intentional. **Budget: one call per viewport for the page's
   main state, plus at most two more per page for other key states (a dialog, an error).
   No more than 5 per page.** One specific question per call, built from the norms:
   ```
   look_at_image(path="docs/ux-visual/pages/settings/shots/1440x900-main.png",
     question="This is the settings page of a developer tool. (1) What is the single most prominent element, and is it the primary action? (2) Is any information shown twice? (3) Are there large empty areas with no purpose, or crowded clusters? (4) Which labels are unclear? (5) Does anything look misaligned or inconsistent with its neighbors? Name the elements.")
   ```
   Never ask twice about the same image. If a look_at_image error says the daily allowance
   is used up, stop calling it, rely on measurements and the snapshot, and say so in the report.
4. **Interact like a person.** Hover and click every control, tab through the page (focus
   order and visible focus), open every menu and dialog, type into every field (long
   text, emoji), resize between breakpoints, scroll every scroll container, trigger
   errors (invalid input, `set offline on`). Use `snapshot -i` for refs and `../ux-walker/references/action-patterns.md` for commands. Note each hesitation,
   layout jump, dead end and slow response. Do not use destructive actions on real data.
5. **Critique bottom-up, then top-down**, naming the norm violated (IDs in visual-heuristics.md):
   - Component: is the purpose obvious? the right pattern? all states (hover, focus,
     active, disabled, loading, empty, error)? clear label? big enough target? aligned?
   - Group: do the items belong together? one primary action? order matches the task?
     spacing on the scale? duplicated by another group?
   - Page: one purpose and focal point? Does it fit the viewport when it should be one
     screen (app-like surfaces must not page-scroll)? density right for the surface?
     whitespace purposeful? hierarchy matches importance? anything said twice?
   - Layout: consistent with other pages that share it? regions on one grid with aligned
     edges? predictable navigation? reflows rather than overflows at every breakpoint?
6. **Severity.** P0 blocks or misleads (cannot complete, unreadable, key control off-screen).
   P1 a person stumbles (scrolling for what should be one page, buried primary action,
   confusing label, layout jump, inconsistent pattern). P2 visibly below excellent (uneven
   spacing, wrong density, weak hierarchy, misalignment, repeated information). P3 polish.

Write `pages/<slug>/findings.md`: a one-paragraph verdict per viewport and state with
screenshot paths; a table (id | level | element | problem | norm | evidence | severity |
measured, observed or suspected); and an "Excellent as is" list. Every finding cites a
screenshot path and/or an audit.json metric. A look_at_image answer alone is "observed" or
"suspected" until a measurement confirms it. Do not edit code in this phase.

Keep one line per page in context: "settings: 1 P0, 3 P1, 5 P2; worst: page scrolls 412px at 1440x900".

## Phase 3: Consolidate

Read the findings files one at a time and build `docs/ux-visual/problems.md`:
1. Merge the same problem seen on several pages or viewports.
2. Group by root cause (for example "the room grid does not constrain height" explains five
   findings). One cluster is one design decision. Prefer fixing a shared component, layout
   or token over patching pages.
3. Rank clusters by severity x reach (surfaces and journeys affected) x centrality, divided
   by effort. P0 first.
4. Check coverage against inventory.md and list any page or state not audited.
5. For each cluster: id, title, root cause, finding ids, affected surfaces, evidence,
   severity, and acceptance criteria that can be measured ("no page scroll at 1440x900 on
   /room", "all card padding uses the 16px token", "primary action inside the viewport").

Carry the top `--max-fixes` clusters forward. List the rest as deferred.

## Phase 4: Propose (A, B, C, one after another)

For one cluster at a time, write three proposals to `docs/ux-visual/proposals/<cluster>/`,
one file after the other, each with a different strategy:
- **A Minimal**: the smallest change to existing components and tokens that meets the criteria.
- **B Restructure**: rethink layout, grouping or pattern (tabs instead of stacked panels,
  a docked strip instead of inline cards).
- **C Convention**: what the best products in this category do. Name the pattern, not brand assets.

Each file: the change, a before/after description, an ASCII wireframe or (optionally) a
static HTML mock in a scratch folder inside the project that uses the design system's
tokens and is screenshotted into the proposal folder, the components, tokens and files
touched, effort, risks, and how it meets each acceptance criterion. Proposals stay inside
the design system. Write A, B and C before scoring any of them.

## Phase 5: Score and decide

Use `references/solution-rubric.md`.

1. Score A, B and C yourself, one lens at a time (usability, then visual craft, then
   engineering), writing the scores down for each lens before the next.
2. If mocks exist, make one `look_at_image` critique call per mock (at most 3 per cluster)
   as described in the rubric. Verify its claims before using them.
3. Write `docs/ux-visual/decisions/<cluster>.md` from the template: the chosen solution
   (possibly with a graft), the score table, the defense (why it beats each other option,
   norms met, cost, what it rules out), final acceptance criteria and the test plan.

With `--no-implement`, stop after all decisions and go to the report.

## Phase 6: Implement, one cluster at a time

Create a branch `ux-visual/<cluster>` (or work on the current branch if the user prefers).

1. Change the **design system first** (tokens, component CSS, component library, catalog),
   then pages. No ad-hoc styles. Run the project's design-system check if it has one.
2. Write a **failing test first** for behavior or layout changes: for example an assertion
   that `document.scrollingElement.scrollHeight <= innerHeight` on the page, that the
   primary action's bounding box is inside the viewport, that sibling cards share a
   height. Run it and see it fail.
3. Implement the decision as written. Justify any deviation in the verification note.
4. Run typecheck, lint, unit tests and the affected end-to-end tests. Update tests whose
   expectations legitimately changed. Never weaken a test to make it pass.
5. Commit only the changed files with a message naming the cluster. Do not push.

## Phase 7: Verify, per cluster

Repeat the Phase 2 capture and measure steps on every affected surface at every viewport.
Compare with the "before" numbers in audit.json. Check each acceptance criterion with a
measurement. Make one `look_at_image` call per key after-screenshot to confirm the
hierarchy and look are better ("Compare this to a layout with <the earlier problem>: is
<the problem> gone?"). Check neighboring surfaces for regressions. Write
`docs/ux-visual/verification/<cluster>.md` with pass or fail per criterion and the
after-screenshots. On a fail, fix and re-check, at most twice, then record it as
unresolved with the evidence.

## Phase 8: Report

Update `run-history.json`. Write `docs/ux-visual/report.md` from `templates/report-template.md`:
before and after per cluster, criteria met, what was deferred and why, remaining P0 and P1, and the "excellent as is" list. For deferred clusters: if `command -v gh` finds
GitHub CLI and `gh auth status` passes, check for duplicates and run `gh issue create`
(label `ux-visual` only if it exists). Otherwise write `docs/ux-visual/issues/<cluster>.md`.

Tell the user: surfaces audited and coverage gaps; findings by severity; each implemented
cluster in one line with the decision, why it won and the verified result; deferred
clusters; anything still failing; the path to report.md. Say what you did not verify.

## Resuming

If context was cleared, read `run-history.json`, `inventory.md`, `problems.md`, then list
`pages/*/findings.md`, `proposals/*`, `decisions/*`, `verification/*` to see the last
completed step. Continue from the next missing file.

## Rules

- **Measure, look, then touch.** Numbers settle evenness, fit and density. The vision
  model settles hierarchy and clarity, and may be wrong. Interaction finds what neither shows.
- **Check every level**: component, group, page, layout, and back down. A fine component
  can be wrong inside its group.
- **One screen means one screen.** App surfaces (editors, consoles, dashboards) must fit
  the viewport at 1280x800 or larger, with inner panels scrolling. Content pages may
  scroll but keep the primary action visible.
- **Density is a decision**, measured against the norms for the surface type.
- **Fix at the root, in the design system.** One token or component change beats ten page patches.
- **Wait for content, not the network.** Live pages never go idle.
- **A fix is done when measurements and new screenshots show it, tests pass, and nothing regressed.**
- Keep look_at_image calls within the budgets above. Prefer `layout-audit.js` and `geometry-audit.js` for anything they can measure.

## References

| File | Use |
|------|-----|
| references/visual-heuristics.md | The norms to cite (read first) |
| references/layout-audit.js | Viewport fit, scroll, density, spacing, type, targets, contrast |
| ../ux-walker/references/geometry-audit.js | Uneven siblings, spills, wrapped controls |
| ../ux-walker/references/action-patterns.md | agent-browser command patterns |
| references/solution-rubric.md | Scoring and decision template |
| templates/report-template.md | Final report layout |
