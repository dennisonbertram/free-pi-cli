# Handoff contract

Declare the public requirements in the assignment. If the project supplies a handoff extension, the runner can mirror the requirements into `.freepi-task.json` using the installed adapter’s supported fields and check kinds. Keep runner-owned replay and mutation data in the broker. When no extension is available, apply the same requirements with the available local tools and record which checks could be verified.

| Property | Example declaration | Verification |
| --- | --- | --- |
| Base workbook driver | `deliver/liquidity.xlsx`, `Model!B2`, 120,000 integer USD cents | Read the saved editable cell before mutating a copy. Recalculate the copy. Verify the expected cells respond and any declared invariant cells stay fixed. |
| Closed JSON | `deliver/metrics.json`, `$.periods[*].cash_cents`, integer USD cents, exactly 12 entries in source period order | Validate every record and group repeated violations. Include a `period` key only if the declared schema permits it. |
| Exact native Word table | `deliver/allocation.docx`, header plus details keyed by `input/roster.csv` | Verify explicit headers, ordered unique IDs, and native cells. Enforce a detail-only table when that rule is stated. Check signed policy and numeric amounts separately. |
| Fillable PDF | `deliver/control.pdf`, existing `pool_cents` field, integer USD cents | Read the actual named form field. Render for appearance or pagination when required. |
| Native slide chart | `deliver/brief.pptx`, editable chart on slide 3, Base and Stress in thousands of USD | Inspect native categories and series. Reconcile against the governing source and scenario formula. Render separately for wrapping, layering, or clipping. |
| CAD geometry | `deliver/fixture.dxf`, millimeters, model-space `CUT_OUTER` and `CUT_HOLES` | Inspect the unit header, layers and entity types. If requested, verify closed-loop topology and dimensions from native geometry. |

Keep the user brief, effective input files, and contract consistent. Give an override precedence only for the fields and dates it governs. If the runner supplies an alternate workbook input or held-out replay fixture, use a disposable copy with private scratch. Keep test inputs and expected results outside the authoring workspace. The saved files and authoritative sources are evidence at handoff. Capture which checks passed, failed, or were unavailable.
