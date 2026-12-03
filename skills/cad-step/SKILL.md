---
name: cad-step
description: Build or verify exact solid CAD models for STEP exchange, including blind features, bores, cuts, and feature dimensions in a specified datum.
---

# STEP solids

Use a boundary-representation modeler when the assignment requires true analytic faces or solid exchange. Select the datum before sketching and distinguish radial dimensions from diameters. State which face each cut starts from and which material should remain at its floor. Recompute the solid before exporting. Keep an editable parametric source when the handoff requires it.

Reopen the exported STEP with an available solid kernel. Check units, number of solids, validity, bounds, and volume. For a blind feature, inspect cylindrical faces or sample interior and exterior points above and below the specified floor. For intersecting cuts, check the resulting shape and verify that regions meant to stay solid still contain material. Volume alone can agree for misplaced features.

If the available converter only returns triangles, use it to inspect bounds and approximate geometry. Keep analytic surfaces and solid validity unverified until a STEP-aware reader can check them.
