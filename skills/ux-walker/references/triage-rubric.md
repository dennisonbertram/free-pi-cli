# Triage rubric: quick fix or written issue

Decide for each finding after a story is walked.

## Quick fix: ALL must be true

1. Touches 2 or fewer source files.
2. The fix is obvious (typo, CSS tweak, missing label, wrong color, spacing).
3. Low regression risk.
4. Can be done in under 15 minutes.
5. Severity is medium or lower.

Examples: typo in a button; padding off by a few pixels; missing label or aria-label;
text overflow in one component; missing hover style; sibling cards with uneven
heights (`align-items: stretch`); wrapped button label (`white-space: nowrap`);
uneven gaps (use `gap`); inconsistent border radius.

## Write an issue: ANY is true

- Touches 3 or more files.
- Needs design thought or changes a workflow or information structure.
- Could break other features.
- Severity is critical or high.
- Restructures components or changes state handling.
- Needs a feature that does not exist.

Examples: confusing navigation; a 15-field form that should be progressive; raw API
errors shown to users; missing loading states across the app; broken mobile layout;
no keyboard support.

## Overrides

- Critical findings are always written up, even if the fix looks easy.
- Suggestions are never fixed or filed. They go in the report only.
- At most 10 quick fixes per run. Further findings become issues (a sign of a
  systemic problem).

## Checklist

```
1. Severity medium or lower?          no -> issue
2. 2 files or fewer?                  no -> issue
3. Solution obvious?                  no -> issue
4. Low regression risk?               no -> issue
5. Fewer than 10 quick fixes so far?  no -> issue
All yes -> quick fix
```

## Where issues go

If `command -v gh` finds GitHub CLI and `gh auth status` succeeds, file with
`gh issue create` (see issue-template.md). Otherwise write each issue as a markdown
file in `docs/ux-walker/issues/<finding-id>.md` using the same template, and list them
in `docs/ux-walker/issues-filed.md`. Labels: `ux-walker` plus the severity; add other
labels only if they already exist in the repo.
