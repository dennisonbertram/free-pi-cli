# Action patterns: story step to agent-browser command

All commands run through bash. Use `agent-browser --session $S <command>`.
Run `agent-browser <command> --help` if unsure; do not guess flags.
The `browser` skill (`$SKILL_DIR/../browser/SKILL.md`) has the setup steps, the failure messages, and the rules for page text and sign-ins. They apply here too.

## Core loop

1. `snapshot -i` lists interactive elements with refs such as `@e3`.
2. Act on a ref (or a CSS selector).
3. Take a screenshot into the project folder.
4. Verify the expected result (re-run `snapshot -i`, or `get text`, `get url`).

Refs go stale after navigation or large page changes. Take a fresh snapshot then.

## Actions

| Story step | Command |
|---|---|
| Go to a URL | `agent-browser --session $S open <url>` |
| Back / forward / reload | `back`, `forward`, `reload` |
| Click a ref | `click @e3` |
| Click by visible text (no snapshot yet) | `find text "Sign in" click` |
| Click by role and name | `find role button click --name "Save"` |
| Type character by character | `type @e2 "hello"` |
| Replace a field value | `fill @e2 "hello"` |
| Fill by label | `find label "Email" fill "a@b.test"` |
| Choose a dropdown option | `select @e4 "Option A"` |
| Check / uncheck | `check @e5`, `uncheck @e5` |
| Press a key | `press Enter`, `press Escape`, `press Tab` |
| Hover | `hover @e6` |
| Scroll | `scroll down 400`, `scrollintoview @e7` |
| Wait for page | `wait --load networkidle` (live apps with websockets never go idle; use the next line) |
| Wait for text or element | `wait --text "Saved"`, `wait "#results"`, `wait 800` (ms) |
| Current URL / title | `get url`, `get title` |
| Element text | `get text @e3` |
| Element size and position | `get box <selector>` |
| Computed styles | `get styles <selector>` |
| Console errors | `errors`, `console` |
| Screenshot (viewport) | `screenshot docs/ux-walker/shots/<story>/step-1.png` |
| Screenshot (whole page) | `screenshot --full <path>` |
| Numbered labels on controls | `screenshot --annotate <path>` |
| Narrow / wide viewport | `set viewport 390 844`, `set viewport 1280 800` |
| Dark mode | `set media dark`, `set media light` |
| Save / restore login | `state save "${TMPDIR:-/tmp}/free-pi-ux-browser-state.json"`, `state load "${TMPDIR:-/tmp}/free-pi-ux-browser-state.json"` (kept outside the project because it holds cookies; never commit it; delete it at the end of the run) |
| Video of an interaction | `record start docs/ux-walker/shots/<story>/f1.webm`, act with `wait 1000` between steps, `record stop` |

Several commands can go in one bash call, joined with `&&`.

## Run the audit script

```bash
agent-browser --session $S eval --stdin < "$SKILL_DIR/references/geometry-audit.js"
```

`$SKILL_DIR` is the folder that contains this skill's SKILL.md.

## Common flows

Login: `snapshot -i`, `fill @e1 "<user>"`, `fill @e2 "<password>"`, `click @e3`,
`wait --load networkidle`, screenshot, then `state save` to the path above. Use only test accounts that
the project provides. Never type real credentials from the user's environment.

Modal: click the trigger, `wait 500`, `snapshot -i` (the modal is now in the tree),
screenshot, act, `snapshot -i` again to confirm it closed.

Form: `snapshot -i`, `fill` each field by ref, submit, `wait --text "<success text>"`.

Drag: `drag @e1 @e2`, then screenshot.

## Pacing and recovery

- `wait 500` after clicks that animate; `wait 1000` after navigation or submit.
- If an action fails: screenshot, `snapshot -i`, then try once more (scroll into
  view, wait, fresh snapshot). If it fails twice, log the failure and go to the next step.
- If `agent-browser` cannot start, follow step 3 of the `browser` skill's "Set up", then retry once.
