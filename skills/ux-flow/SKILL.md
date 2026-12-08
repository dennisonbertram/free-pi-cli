---
name: ux-flow
description: Critiques an app's user experience for simplicity, clarity and redundancy. For each core journey it asks how it could be simpler and clearer, measures friction (actual vs ideal steps), and finds duplicated features, paths and information. Use when asked to simplify the ux, audit the flows, find redundancy, give a ux critique, or run ux-flow.
---

# UX Flow: simplicity and redundancy critique

`ux-walker` asks whether each journey works and looks right. This skill asks
whether each journey should exist in this shape at all. It is a critique, not a
test: it measures friction per journey, looks for redundancy across journeys, and
writes ranked simplification proposals. Every step, screen, choice and repeated
piece of information must earn its place.

This skill runs on the default model. Do not switch to a premium model for it.
Judge screenshots only through the `look_at_image` tool, which uses a cheap
vision model. You cannot see images yourself. Keep questions specific, prompts
short and files compact to save credits. There are no helper agents: you critique
one journey at a time in this session.

## Parameters

- URL: only needed for a live pass. Auto-detect from the user's message or the dev server.
- Journeys: default 8 core journeys to critique in depth.
- Focus topic: optional, restricts journeys to one topic.
- Issues: optional. File GitHub issues only if the user wants them and `gh auth status` succeeds; otherwise write the issue text to `docs/ux-flow/issues.md`.

## Output

```
docs/ux-flow/
  report.md              # friction scorecards, redundancy map, ranked proposals
  journeys/{ID}.md       # one critique per journey
  redundancy.md          # cross-cutting redundancy and hierarchy findings
```

## Work from files, not memory

Write each journey file as soon as that journey is done and keep only a one-line
summary in context ("STORY-004: convoluted, 9 steps vs ideal 4"). If the session
is compacted or restarted, list `docs/ux-flow/journeys/`, compare with the
selected journey list (save it in `docs/ux-flow/plan.md`), and continue with the
first journey that has no file. Use the `todo` tool for the list.

## Step 0: preflight

1. `docs/ux-paths/catalog.md` must exist. If not, stop and tell the user: "No UX story catalog found. Run ux-paths first, then re-run ux-flow."
2. Choose the evidence source:
   - Fresh `ux-walker` artifacts: if `docs/ux-walker/run-history.json` exists and UI source has no significant commits since (check `git log --since` on the UI folders), reuse the screenshots and `walk-report.md` files under `docs/ux-walker/stories/*/`; the screenshots are in `docs/ux-walker/shots/STORY-NNN/`. No browser needed.
   - Otherwise a live pass (see below).
3. `mkdir -p docs/ux-flow/journeys`

### Live pass

Read the `browser` skill (`../browser/SKILL.md`, relative to the folder that contains this
SKILL.md) and do its "Set up" steps. Its rules apply to this whole run. Use one session
name for the run, `ux-flow-<project folder name>`, written as `$S` below. Check the app answers: `curl -sI <url> | head -1`; if it does
not, start the dev server (from `package.json` scripts) in the background with a
log file and wait once for it.

Traverse one journey at a time and save one screenshot per distinct screen inside
the project folder:

```bash
agent-browser --session $S open <url>
agent-browser --session $S snapshot -i                 # interactive elements with @refs
agent-browser --session $S click @e3                   # or: fill <sel> <text>, type, press, select, scroll
agent-browser --session $S screenshot docs/ux-flow/journeys/{ID}-screens/01-home.png
agent-browser --session $S set viewport 1280 800       # optional; also: set device <name>
agent-browser --session $S get url                     # confirm where you are
agent-browser --session $S close
```

Traversal only. Do not verify each step; that is `ux-walker`'s job.

## Step 1: pick journeys

Read `docs/ux-paths/catalog.md`. Select the journeys (default 8), preferring:

1. Core jobs users run most (create the main entity, consume the main content, the money path).
2. Coverage: together they touch every major feature area at least once.
3. Long stories, because they expose cross-screen friction that short ones hide.
4. Anything matching the focus topic.

Copy the catalog's Redundancy Candidates section into `docs/ux-flow/plan.md` with
the selected list. It is the lead list for Step 3.

## Step 2: critique each journey (one at a time)

First read `references/simplification-heuristics.md` once. Then for each journey,
in order, ask: "how could this be simpler, and how could this be clearer?" Not
"does it work?"

Evidence: open each screenshot with
`look_at_image(path="<screenshot path>", question="...")`. Ask one specific
question per call, for example "List every button and link on this screen with its
label, and say which looks like the primary action." Do not call it repeatedly on
the same image. The answer comes from another model and can be wrong; confirm a
claim that matters with `agent-browser --session $S eval` or `agent-browser --session $S get text <sel>`.

Method:

1. **Friction scorecard** for the whole journey:
   - Steps: actual clicks, inputs and screens vs the story's Ideal path.
   - Decisions: each point where the user chooses; which could a default carry?
   - Re-entry: data the user types that the app already knows.
   - Confirmations that guard nothing destructive.
   - Dead ends: screens with no obvious next step.
   - Hesitations: where a first-time user would stall (ambiguous label, hidden control).
2. **Take-away pass, per screen**: for each visible element, would the user still succeed if it were removed? List what is removable, collapsible or deferrable. Is there exactly one primary action? Does visual weight match importance? Is anything stated more than once?
3. **The simpler version**: write the journey as it should be, numbered, with the fewest steps a well-designed UI needs. Then list the concrete changes to get there (merge screens X and Y, default field Z, remove confirmation W).
4. **Clarity pass**: labels that assume knowledge the persona lacks, jargon, names inconsistent with the rest of the app.

Honesty rules:

- Every claim points at evidence: a screenshot, a step number, a label. Do not invent UI or assume behavior.
- If the journey is already minimal, say so. "No simplification found" is a valid and useful verdict. Do not manufacture friction.
- Mark each finding "measured" (counted steps, seen screenshot) or "suspected" (needs a live check).

Write `docs/ux-flow/journeys/{JOURNEY_ID}.md` with sections: Friction Scorecard,
Take-away Pass, The Simpler Version, Clarity Issues, and a final line
`Verdict: minimal | acceptable | convoluted`. Calibration is in the heuristics file.

## Step 3: redundancy and information architecture (once, after all journeys)

Start from the plan's Redundancy Candidates list. Look across screens, which no
single-journey pass can do: use the saved screenshots, asking `look_at_image`
targeted questions, and read the journey files (not the images again).

1. **Duplicate paths**: the same goal reachable several ways. Deliberate shortcut or drift? Same result? Recommend keep both, mark one canonical, or remove one.
2. **Duplicate information**: the same fact on several screens or twice on one screen. Does the repeat serve a new context? Recommend one canonical surface.
3. **Overlapping features**: two features with substantially overlapping capabilities. Recommend merge, differentiate, or remove.
4. **Hierarchy and IA**: does navigation match user priorities? Anything important 3 or more levels deep, or anything trivial at top level? Is one concept called one name everywhere?

Every claim needs evidence (screenshot or catalog reference). If the app is
clean, say so; an empty redundancy map is a pass.

Write `docs/ux-flow/redundancy.md` with sections: Duplicate Paths, Duplicate
Information, Overlapping Features, Hierarchy & IA.

## Step 4: synthesis

Read the journey files and `redundancy.md` and write `docs/ux-flow/report.md`:

```markdown
# UX Flow Critique - {DATE}

## Run Summary
| Metric | Value |
|--------|-------|
| Journeys critiqued | {N} |
| Evidence source | {walker artifacts (run of {DATE}) / live pass} |
| Verdicts | {X} minimal, {Y} acceptable, {Z} convoluted |

## Friction Scorecard
| Journey | Steps (actual/ideal) | Needless decisions | Re-entry | Dead ends | Verdict |
|---------|----------------------|--------------------|----------|-----------|---------|

## Redundancy Map
{condensed from redundancy.md, each with its recommendation}

## Simplification Proposals (ranked)
### {N}. {Title}
- **Now**: {current flow/screen, with evidence pointer}
- **Proposed**: {the simpler version}
- **Saves**: {steps/screens/decisions removed; journeys improved}
- **Effort**: {S/M/L}
- **Evidence**: {journey file + screenshot refs}

## Already Minimal
{journeys/areas that passed clean, so re-runs skip them}
```

Ranking: weight by how central the journey is. Removing one step from the
most-used journey beats removing three from a rarely used settings flow.

## Step 5: issues (optional)

Only if the user wants issues. If `command -v gh` and `gh auth status` both
succeed, check duplicates first with `gh issue list --label ux-flow --state open`,
then `gh issue create --title "UX-flow: {title}" --body "{Now/Proposed/Saves/Effort/Evidence}" --label ux-flow`
for each top proposal (maximum 10). If a label does not exist, drop `--label`.
Otherwise write the same text to `docs/ux-flow/issues.md`. These are design
changes: propose them, never auto-fix them.

## Step 6: report to the user

Verdict counts and the friction table; the top 3 proposals in one line each;
redundancy counts by type; issues filed or the issues file path; and the path
`docs/ux-flow/report.md`.

## Guidance

- Critique, do not test. A broken button or misaligned card is `ux-walker`'s job; note it in one line and move on.
- The ideal path is a benchmark, not a fantasy. Fewer steps that hide needed information or remove user control is not simpler.
- No manufactured findings. A minimal journey is praised and skipped.
- One concept, one name. Naming drift ("workspace" here, "project" there) is a redundancy finding even when the feature is not duplicated.

## References

- `references/simplification-heuristics.md`: the question battery and verdict calibration. Read it once before Step 2.
