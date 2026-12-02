---
name: ux-walker
description: Walk a UX story catalog (docs/ux-paths/catalog.md) through a real browser one story at a time, checking each journey for correctness, visual quality and UX. Looks at screenshots with look_at_image, measures alignment, spacing and wrapping with a geometry audit, and logs flow friction. Fixes small issues and writes up larger ones.
---

# UX Walker

Walk each story in the catalog through a real browser. For every story, check that the
journey works, that the screens look right, and that the path is as short and clear as
it should be. Fix small problems on the spot. Write up larger ones.

This skill runs on your default model. Do not switch to a more expensive model. You
cannot see images directly: judge screenshots with the `look_at_image` tool (a cheap
vision model), and use DOM measurements for anything that can be measured.

Everything runs in one agent, in order. Walk one story, write its files, keep a
one-line summary in your head, then start the next. Do not try to hold several stories
in context. After a context reset, resume from the files in `docs/ux-walker/`.

## When to use

"walk the stories", "test the ux paths", "ux walker", "verify user journeys", "qa the
user flows". Needs a catalog at `docs/ux-paths/catalog.md` (made by the ux-paths skill).

Options the user may give: a URL, `--full` (re-walk everything), `--focus <topic>`
(only that topic), `--session <name>` (reuse a browser session, keeps login). With no
arguments, detect the URL and start. Ask only if the app needs a login and you have no
test credentials.

`$SKILL_DIR` below means the folder that contains this SKILL.md.

## Output

```
docs/ux-walker/
  run-history.json        state across runs
  walk-plan.json          plan for the current run
  latest-report.md        final report
  issues-filed.md         every issue written up
  issues/<finding-id>.md  issue files when gh is not available
  shots/STORY-NNN/        screenshots (must stay inside the project folder)
  stories/STORY-NNN/walk-report.md   what happened at each step
  stories/STORY-NNN/findings.json    findings for the story
  fixes/<finding-id>.md   one note per quick fix
```

Screenshots must be saved inside the project folder, or look_at_image refuses them.

## Step 0: Preflight

1. **Browser tool.** `command -v agent-browser`. If missing, use `npx -y agent-browser`
   everywhere below instead. On first use run `agent-browser install` (or
   `npx -y agent-browser install`) once. Command patterns: `references/action-patterns.md`.
2. **URL.** `curl -s -o /dev/null -w "%{http_code}" <url>`. If nothing answers, find the
   dev command in package.json (or the README), start it in the background with a log
   and a saved PID (`nohup <cmd> > docs/ux-walker/dev.log 2>&1 & echo $! > docs/ux-walker/dev.pid`),
   pick a free port, wait for it once, and stop only that PID at the end. If you saved browser login state, delete `"${TMPDIR:-/tmp}/free-pi-ux-browser-state.json"` too.
3. **Catalog.** If `docs/ux-paths/catalog.md` is missing, stop and tell the user to run
   the ux-paths skill first.
4. **Folders.** `mkdir -p docs/ux-walker/stories docs/ux-walker/shots docs/ux-walker/fixes`. Before a story's
   first screenshot, also run `mkdir -p docs/ux-walker/shots/STORY-NNN` (agent-browser does not create it).
5. **Run history.** Load `docs/ux-walker/run-history.json`, or start with
   `{"runs": [], "stories": {}}`. Each story entry: `last_walked`, `status`
   (pass or fail), `findings_count`, `source_files_hash`, `fixes_merged_since`.
6. **Session.** Use `S=ux-walker-<domain>` (or the user's `--session`). Open the app:
   `agent-browser --session $S open <url>` then `agent-browser --session $S wait --load networkidle`
   (for apps with live connections, wait for a known element instead).
7. **Version check (optional).** `curl -s <url>/__version` or `<url>/version.json`. If it
   returns a git SHA that differs from `git rev-parse --short HEAD`, note that you may
   be testing an older build and continue.

## Step 1: Plan the walk

Read the catalog once. Write `docs/ux-walker/walk-plan.json` with one entry per story:
`{id, action, reason}`. Decide each action:

- `--full`: all stories are `walk`. `--focus topic`: only matching stories.
- Never walked: `walk`.
- Passed before and relevant source files unchanged since (`git log --since` on the
  files the story touches, or compare `source_files_hash`): `skip`.
- Passed before but source changed: `re-verify`.
- Failed before and fixes made since: `re-verify`. Failed with no fixes: `walk`.

Tell the user the counts (walk, re-verify, skip), then start.

## Step 2: Walk the stories, one at a time

Read `references/ux-audit-rubric.md` and `references/visual-inspection.md` once before
the first story. For each story in the plan, in order:

### 2a. Walk

A story in the catalog has: Type, Topic, Persona, Goal, Preconditions, Steps,
Variations, Edge Cases, and sometimes an Ideal path. Use these fields as written.

For each step:
1. `agent-browser --session $S snapshot -i`, find the target by text or role, act
   (`click @e3`, `fill @e2 "..."`, `open <url>`). See `references/action-patterns.md`.
2. Screenshot into `docs/ux-walker/shots/STORY-NNN/step-N.png`.
3. Check the step's expected result from the snapshot or `get text` / `get url`.
4. At each **distinct page state** (a new page or a major layout change, not every
   click): run the geometry audit, then make one look_at_image call (below).
5. Check `agent-browser --session $S errors` now and then. Console errors and failed
   requests often explain visible problems.

**Geometry audit** (measure first):
```bash
agent-browser --session $S eval --stdin < "$SKILL_DIR/references/geometry-audit.js"
```
It reports uneven sibling rows, overflow spills, wrapped controls and page horizontal
overflow. Confirm each hit before logging it.

**look_at_image** (one call per distinct page state, one specific question):
```
look_at_image(path="docs/ux-walker/shots/STORY-007/step-3.png",
  question="<the look-pass question from references/visual-inspection.md, trimmed to this screen>")
```
Each call uses part of the user's daily allowance. Do not call it for every step, do
not ask about the same image twice, and do not use it to measure. The answer comes
from another model and can be wrong: check any layout claim with `get box` or the
geometry audit before you log it.

**Responsive spot-check**, once per story at its main screen (skip for desktop-only
apps): `set viewport 390 844`, screenshot, run the geometry audit, `set viewport 1280 800`.
Only spend a look_at_image call if the audit reports something or the page looks odd.

**Audit the page state** against `references/ux-audit-rubric.md`: simplicity,
progressive disclosure, layout, visual correctness and consistency, hierarchy (one
clear primary action, nothing said twice), typography, feedback, error states, text
fit, accessibility basics. Ask "what could be removed without losing function?"

**Flow log** (write it as the last section of walk-report.md):
- Steps the story specified versus steps you actually needed. If the catalog has an
  Ideal path and you needed more steps, log a `flow` finding naming the friction.
- Each moment the persona would hesitate (control not found in the first snapshot,
  ambiguous label, unexpected navigation): a discoverability finding.
- Data the user re-enters that the app already knows: a `flow` finding.
- Information or controls shown on more than one screen: note it in the log.

If a step fails (element missing, unexpected state): screenshot, record the failure,
try to recover (back, reload), continue the remaining steps, and mark the story `fail`.

For an interaction bug that a still image cannot show, record a short video:
`record start docs/ux-walker/shots/STORY-NNN/finding-N.webm`, repeat the steps with
`wait 1000` between them, `record stop`. For a static bug one screenshot is enough.

### 2b. Write the files now

Before starting the next story, write:
- `stories/STORY-NNN/walk-report.md`: for each distinct screen, one sentence on what the
  screenshot shows plus the geometry result ("clean" or the hits); end with the flow log.
- `stories/STORY-NNN/findings.json`: array of objects:
  ```json
  {"id": "F-007-001", "story_id": "STORY-007",
   "severity": "critical|high|medium|low|suggestion",
   "category": "simplicity|disclosure|layout|visual|consistency|hierarchy|flow|happy-path|a11y|error-handling",
   "criterion": "which check failed", "score": "warn|fail",
   "description": "", "expected": "", "actual": "",
   "screenshot": "shots/STORY-007/finding-1.png",
   "suggested_fix": "or null", "files_likely_involved": ["src/Foo.tsx"]}
  ```
- Update the story's entry in `run-history.json`.

Every finding needs at least a screenshot path, and a measurement when the problem is
visual ("left edges differ by 7px"). Stories are a script, not a limit: log anything
else you notice. Do not read source code while walking. Read it only when you fix.

Keep only a one-line summary of the story in context ("STORY-007 fail, 3 findings:
1 high, 2 low"), then triage that story's findings and move on.

### 2c. Triage

Use `references/triage-rubric.md`. A finding is a **quick fix** only if it touches 2 or
fewer files, has an obvious fix, is low risk, and is medium severity or lower. Critical
and high findings, anything needing design thought, and anything touching 3 or more
files are written up as issues. Suggestions are only listed in the report. At most 10
quick fixes per run.

### 2d. Fix (one at a time)

For each quick fix, in order:
1. Read the relevant source files. Make the smallest change that resolves the finding.
   Only edit files inside the project folder; if the page is served from somewhere else, write the
   fix up as an issue instead.
   No refactoring, no nearby "improvements".
2. Run the project's build, type check or the nearest test (look in package.json).
3. Commit only the files you changed, with `fix(ux): <finding-id> <short description>`.
   Never `git add -A`. Work on the current branch unless the user says otherwise; if it
   is the default branch, create a branch first. Do not push.
4. Write `docs/ux-walker/fixes/<finding-id>.md`: what was wrong, what changed, build result.
5. Re-check the fix in the browser (reload, repeat the step, run the geometry audit,
   take a new screenshot). If it persists, revert your change and write it up as an issue.

If a fix breaks the build and you cannot repair it quickly, revert it and write an issue.

### 2e. Write up larger issues

For each finding that is not a quick fix, use `references/issue-template.md`.

- If `command -v gh` succeeds and `gh auth status` passes: `gh issue create` with the
  filled template (`--label ux-walker`; add other labels only if they exist).
- Otherwise save the filled template to `docs/ux-walker/issues/<finding-id>.md`.

Add a row to `docs/ux-walker/issues-filed.md`: issue (number or file), story, severity,
title, URL or path.

## Step 3: Re-walk fixed stories

After all stories are done, re-walk only the steps that had fixed findings, one story at
a time, with a fresh screenshot and audit. Mark the story `pass` if all findings are
resolved, otherwise `fail` and note what remains. Update `run-history.json` with the
run totals (stories walked, skipped, re-verified, findings, fixes, issues, passed, failed).

## Step 4: Report

Read the story files one at a time and build `docs/ux-walker/latest-report.md` from
`templates/latest-report-template.md`. Include:

1. Run metadata (date, URL, session, counts).
2. Findings by severity and by category.
3. Quick fixes applied (finding, files, verified or not).
4. Issues filed or saved (with paths or URLs).
5. UX audit summary: patterns across stories and systemic issues. The same audit defect
   on several screens is one systemic finding.
6. Flow friction table (story, actual versus ideal steps, hesitations) and information
   shown in more than one place. If flow or redundancy shows up in 3 or more stories,
   recommend running the ux-flow skill.
7. Top 5 recommendations.
8. Stories still failing, with reasons.

Finish with a short summary to the user: stories walked, pass and fail counts, fixes
made (with commit SHAs), issues written, and the path to the report. State plainly
what you did not verify.

## Error handling

| Situation | Action |
|-----------|--------|
| agent-browser cannot connect | Retry once. Run `agent-browser install` if the browser is missing. If it still fails, tell the user. |
| Step fails | Screenshot, recover, continue, mark the story `fail`. |
| look_at_image returns an error (daily allowance, rate limit) | Do not retry in a loop. Rely on the geometry audit and the snapshot for the rest of the run, say so in the report, and tell the user. |
| Fix breaks the build | Revert it and write an issue. |
| Catalog missing | Stop. Ask the user to run the ux-paths skill. |
| Nothing to walk | Report that all stories pass with no source changes. Suggest `--full`. |

## Rules

- Never delete screenshots, videos or reports during a run.
- Use test accounts and test data only. Do not click destructive actions against real data.
- Write each story's files before starting the next story.
- Do not push, and do not merge to the default branch.
