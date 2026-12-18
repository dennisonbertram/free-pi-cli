---
name: 3d-cad
description: "Create or review 3D and CAD assets in STL, OBJ, GLB, or DXF where topology, dimensions, layers, transforms, or animation matter."
---

# 3D Cad

State the file units, world axes, origin and tolerances before modeling. Compare placements in world space after transforms. Preserve named components or CAD layers when the next operator needs to edit them. Check clearance at any required intermediate state as well as the endpoints. Flag incompatible dimensions or motion constraints as soon as they matter.

Reopen the exported file with an independent loader. For a printable solid, inspect connected shells, watertightness, winding and the open passage where required. A polygonal bore approximates an ideal circle. Check segment count and tolerances against that approximation. For terrain, inspect shared vertices and triangle orientation. For animation, inspect node names, keyframe times, target properties and interpolation.

When this project exposes `preview_3d_model`, call it on every exported `.stl` or `.obj` so the user sees a 2×2 studio-lit contact sheet (Front, Side, Top, Isometric) right in the terminal. For mesh models (`.stl`/`.obj`), prefer a short stdlib Python or Node generator rather than installing heavy CAD toolchains unless the user explicitly asks for STEP or B-rep solids.

When this project exposes `validate_deliverables`, use it to inspect the saved files and address concrete findings. Follow the task's stated file paths, fields, units, and source precedence. An unavailable tool leaves the relevant check unverified. Use a local deterministic check where it can establish the requirement and keep the verification effort proportional to the handoff.
