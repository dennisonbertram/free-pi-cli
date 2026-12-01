---
name: knowledge-work
description: Prepare and verify artifact handoffs for knowledge-work tasks with exact acceptance rules, multiple sources, or linked deliverables. Use for runner-managed assignments and cross-file review where saved outputs need reproducible checks.
---

# Knowledge work handoffs

Use the task's domain skill for authoring. Use this skill to bind the artifact handoff and verify the saved work.

## Bind the handoff

- Resolve each required output against the assignment root. Record its exact path, file format, and required native objects, such as a named sheet, editable table, fillable PDF field, native chart, or model-space layer.
- For structured outputs, record field paths, type, unit and scale, rounding or tolerance, ordering, and null behavior where applicable. Declare each object's extra-key policy explicitly. Say where optional totals, annotations, or supporting schedules belong.
- Bind authority per field or decision. Identify the source path plus its governing sheet, column, section, or field. Record override scope, effective cutoff, tie-break rule, and any explicitly allowed fallback. Keep a record of unresolved conflicts that change the answer.
- Apply a specialized checker when the stated method, source layout, output units, and edge-case rules match its assumptions. When eligibility is uncertain, run applicable format and agreement checks and keep the specialized assertion unverified. Similar filenames or field names alone are weak evidence.

## Verify saved artifacts

Inspect the saved native file and its values. For linked outputs, reconcile the same quantities across files and independently verify important quantities against their authoritative source. Run public execution checks on the same input as the saved result. Verify changed-input behavior with a runner-controlled copy when the work must recalculate or replay.

Use the available authoritative tool for the required property. When it fails, use a fallback that can inspect the same property and record its coverage. A native Office or PDF parser can inspect structure, formulas, and fields. Render and recalculate separately when required. A mesh parser can inspect units and geometry when supported. Keep visual, execution, or numeric checks unverified when the fallback cannot observe them.

Group repeated findings by output path and field pattern. Include representative occurrences, affected count, and units when relevant. A repair should address a specific artifact problem. Treat unavailable runtimes, renderers, or brokers as infrastructure findings.

## Supporting references

- For a runner-owned contract and concrete file checks, read [Handoff contract](references/handoff-contract.md).
- For accounting and statistical applicability, read [Accounting and statistics](references/accounting-statistics.md).
