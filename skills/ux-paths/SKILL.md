---
name: ux-paths
description: Generates a catalog of realistic user journey stories (short feature exercises and long end-to-end flows) by reading the codebase. Use when asked to create stories, map user journeys, walk or map the app, generate ux paths or test scenarios, or find out what users can do.
---

# UX Paths: user journey story generator

Read the codebase and write a catalog of realistic user journeys: short stories
(one feature) and long stories (a complete workflow). The catalog feeds `ux-walker`
(walks stories in a browser) and `ux-flow` (critiques simplicity and redundancy).

This skill runs on the default model. Do not switch to a premium model for it.
Keep notes and files compact to save credits. There are no helper agents: you do
every step yourself, one unit at a time, in this one session.

## Parameters

- Focus area: optional text from the user (for example "checkout"). Still map the
  whole app, but write more stories for the focus.
- Output directory: `docs/ux-paths/`.
- Depth: `quick` = 5 topics, 3-5 stories each. `deep` (default) = 8-12 topics, 5-15 stories each.

## Work from files, not memory

The work is long, so the files are the state. After each unit, write its file
immediately and keep only a one-line summary in context (for example
"auth: 9 stories, 2 gaps"). If the session is compacted or restarted, do not start
over: list `docs/ux-paths/topics/`, compare with the topic list in
`discovery.md`, and continue with the first topic that has no file. Use the `todo`
tool to track the topic list.

## Step 0: setup

```bash
mkdir -p docs/ux-paths/topics
ls docs/ux-paths docs/ux-paths/topics   # resume if files already exist
```

## Step 1: discovery

Scan the code (grep, find, ls, read) and write `docs/ux-paths/discovery.md`.
Read `references/path-categories.md` (in this skill's folder) for the category list.
Find:

1. Application type (web app, mobile, desktop, CLI, API, library).
2. Entry points: routes, pages, screens, commands, endpoints.
3. Features: everything a user can do.
4. User roles (admin, member, guest, free, paid).
5. Navigation structure.
6. State transitions: login, logout, onboarding, setup, subscription changes.
7. Data entities and their create, read, update, delete actions.
8. Integrations: OAuth providers, external services, webhooks.
9. Error, empty and loading states.
10. Feature flags and permission-gated UI.

Search by framework: router config, page components, nav components, forms,
dialogs and confirmations, API routes, auth guards, config and env flags.

Use this format:

```markdown
# App Discovery: {App Name}

## Application Type
## Tech Stack
## User Roles
- {role}: {what they can do}
## Feature Map
### {Feature Area}
- {capability}
## Navigation Structure
## Data Entities
- {entity}: create / read / update / delete
## Integrations
- {service}: {what it does}
## Recommended Story Topics
1. {Topic} - {rationale}
(8-12 topics that together cover the whole app)
```

The Recommended Story Topics list is the work list for Step 2.

## Step 2: stories, one topic at a time

For each topic in order: read the code for that topic (components, routes,
handlers), write 5-15 stories to `docs/ux-paths/topics/{topic-slug}.md`, then move
to the next topic. Write the file before starting the next topic. Do not re-read
earlier topic files; the discovery file is enough context.

Story format:

```markdown
## STORY-{NNN}: {Descriptive Title}

**Type**: short | medium | long
**Topic**: {topic}
**Persona**: {who is doing this}
**Goal**: {what they want to accomplish}
**Preconditions**: {state that must exist first}
**Ideal path**: {fewest steps a well-designed UI could need: an integer plus one line of reasoning. ux-walker and ux-flow measure friction against this.}
**Alternate paths**: {other routes in the code to the same goal (different menu, shortcut, duplicate feature), or "none found"}

### Steps
1. {User action} -> {Expected result}

### Variations
- {Variation}: {what changes and why}

### Edge Cases
- {Edge case}: {what happens}
```

Number stories per topic file with temporary ids (STORY-001 within the file);
Step 3 renumbers them.

Sizes:

- Short (2-5 steps): one feature in isolation (change a setting, delete an item, search).
- Medium (5-15 steps): one workflow (create a resource and check it appears; hit an error, recover, finish).
- Long (15-40 steps): an end-to-end journey (discover, sign up, onboard, use the core feature, customize).

Realism rules:

- Reference only UI elements, routes and features that exist in the code, with the real button labels, menu items and page titles. Do not invent features.
- Use specific personas and plausible data. Good: "Maria, a team lead, adds 3 new hires before standup." Bad: "User clicks settings."
- Include moments where the user hesitates, errs or changes their mind.
- When the code has more than one route to the same goal, list all of them in **Alternate paths**. Duplicate paths are a redundancy signal for `ux-flow`; do not silently pick one. "None found" is a valid answer; an invented alternate path is not.
- Note when the same information shows on several surfaces (list, detail, sidebar). This feeds the Redundancy Candidates section.

## Step 3: consolidate

Read the topic files one at a time and build `docs/ux-paths/catalog.md`:

1. Assign sequential ids (STORY-001, STORY-002, ...) across all topics.
2. Merge near-duplicate stories.
3. Note cross-topic overlaps and add a few cross-topic stories.
4. Add a dependency graph (which stories must run before others).
5. Check coverage: every feature in `discovery.md` appears in at least one story. List gaps.
6. Build the Redundancy Candidates section from the Alternate paths fields and multi-surface notes.

If the topic files are too large to hold at once, append each topic's stories to
`catalog.md` as you read it and write the summary sections last.

Catalog format:

````markdown
# UX Path Catalog: {App Name}

Generated: {date}
Total Stories: {count}
Coverage: {features covered} / {total features} ({percentage})

## Summary
| Type | Count |
|------|-------|
| Short | {n} |
| Medium | {n} |
| Long | {n} |

## Coverage Matrix
| Feature Area | Stories | Gaps |
|--------------|---------|------|

## Story Dependency Graph
```text
STORY-001 (Create Account)
├── STORY-005 (Configure Settings)
└── STORY-008 (Create First Project)
```

## All Stories
### {Topic}
{stories}

## Redundancy Candidates
### Duplicate paths (same goal, multiple routes)
- {goal}: via {path A} and {path B}; {same result, or divergent?}
### Duplicate information (same fact, multiple surfaces)
- {info}: shown on {screen 1}, {screen 2}
### Overlapping features/tools
- {feature X} and {feature Y} both {capability}

## Gaps & Recommendations
````

## Step 4: report

Tell the user: total stories, counts by type, coverage percentage, notable gaps,
and the path `docs/ux-paths/catalog.md`.

## Tips

- Discovery is the foundation. A missed feature area becomes a gap in the whole catalog.
- Let the code decide the topics; do not force a fixed list.
- The happy path is one story. Error paths, edge cases and mobile viewports are worth capturing as variations.
- Re-run when the app changes; the catalog is a living document.
