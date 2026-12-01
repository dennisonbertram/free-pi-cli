---
name: data-models
description: "Deliver reproducible data analysis, mathematical models, or command-line solvers with precise input and output contracts."
---

# Data Models

Write down the data grain, effective date, units and tie-break order before deriving a result. Preserve the original inputs. Keep holdout labels out of training and freeze preprocessing before applying it to holdout. Avoid denominator drift caused by joins, filters or aggregation.

Keep the executable interface exact. Test the specified command from a disposable working directory, using the delivered script and source path. Parse stdout separately from diagnostic logs. Check the actual JSON fields, numeric units and array order. Use one edge case that would distinguish a correct algorithm from a plausible shortcut, such as an optimum tie, zero denominator, or maximum at an interval boundary.

When this project exposes `validate_deliverables`, use it to inspect the saved files and address concrete findings. Follow the task's stated file paths, fields, units, and source precedence. An unavailable tool leaves the relevant check unverified. Use a local deterministic check where it can establish the requirement and keep the verification effort proportional to the handoff.
