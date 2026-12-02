# Solution scoring rubric and decision template

You score the proposals yourself, one lens at a time. Do each lens as a separate pass
over all three proposals and write the scores down before moving to the next lens, so
the lenses stay independent.

## Lenses
- **Usability**: a first-time user doing the core task. Speed, discoverability,
  error-proneness, clarity of state and labels.
- **Visual craft**: hierarchy, rhythm, density, alignment, consistency with the design
  system and the rest of the app.
- **Engineering**: scope, risk, reuse of existing components and tokens, ease of
  testing, effect on other surfaces.

## Criteria (score 1 to 5; weight in brackets)
1. Meets every acceptance criterion of the cluster, measurably [x3]
2. Simplicity: fewer elements, steps and states for the user [x2]
3. Consistency: reuses system patterns; one concept, one look [x2]
4. Usability: task speed, error prevention, accessibility [x2]
5. Visual quality: hierarchy, density, whitespace, alignment [x2]
6. Effort and risk (5 = small and safe) [x1]

A proposal that fails criterion 1 is out, unless all fail it. Then name the graft that
makes the best one pass.

You may graft one concrete element from a runner-up into the winner if it improves the
winner without breaking its idea.

## Vision critique of mocks (optional)

If a proposal has a mock screenshot, make one `look_at_image` call per mock with a
critique question, for example: "This is a proposed layout for <purpose>. Name any
element that is unclear, crowded, misaligned or low contrast. Which element is the
primary action? What would a first-time user do first?" At most 3 calls per cluster, one
per mock. Treat the answer as one more opinion, not a vote. A vision model cannot click or
measure, so verify its claims in the mock with DOM measurements before using them. If it
rejects your chosen option, the decision document must answer its reasons.

## Decision document (decisions/{cluster}.md)

```markdown
# {cluster-id}: {title}

## Problem
{root cause, findings covered, evidence links, acceptance criteria}

## Options considered
| Option | Idea | Weighted score (Usability / Visual / Engineering) |
|--------|------|---------------------------------------------------|
| A Minimal | ... | 34 / 31 / 38 |
| B Restructure | ... | 41 / 44 / 33 |
| C Convention | ... | 39 / 40 / 35 |

(The numbers above only show the layout. Use your real scores.)

## Decision
{the chosen option, plus grafts, stated precisely enough to implement}

## Why this is the best
- Against A: ...
- Against C: ...
- Norms satisfied: L1, L3, H1 ...
- Costs and what it rules out: ...

## Implementation plan
{design-system changes first (tokens, CSS, components, catalog), then pages; files}

## Test plan
{failing-first tests: layout assertions, e2e, unit; viewports; states}
```
