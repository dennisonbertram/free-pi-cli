---
name: documents-pdf
description: "Create or revise Word documents and PDFs when the job depends on source fidelity, editable tables, pagination, or PDF fields."
---

# Documents Pdf

Construct a source table or timeline before drafting decisions from inconsistent records. For each material value, match the governing source and cutoff in the brief. Keep source dates distinct from proposed dates. Link rows across tables using stable IDs.

For an editable Word deliverable, use native Word tables and headings. Set page dimensions, margins and table widths explicitly when pagination is part of the request. Keep header rows with their tables. Use a render to count pages, then inspect the densest page or the page break most likely to fail.

For a PDF, first determine whether the customer needs extractable text, a filled form or a flattened copy. Preserve interactive fields when requested and read back the stored field value. Check signature or appearance handling against the brief. Give source filenames and page locators when they matter to a decision.

When this project exposes `validate_deliverables`, use it to inspect the saved files and address concrete findings. Follow the task's stated file paths, fields, units, and source precedence. An unavailable tool leaves the relevant check unverified. Use a local deterministic check where it can establish the requirement and keep the verification effort proportional to the handoff.
