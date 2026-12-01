---
name: cad-print-mesh
description: Build or validate STL or OBJ manufacturing meshes where connected material, winding, through passages, feature depth, or mesh resolution matters.
---

# Printable meshes

Confirm the coordinate unit with the brief. STL does not store a reliable unit declaration. Express the scale in the saved coordinates and keep any requested units manifest consistent.

Build connected material with one boundary surface per required solid. After tessellation and export, reopen the mesh and check shell count, watertightness, winding, and positive signed volume. Check that interior walls and shoulder faces remain present at transitions. Use planar slices on both sides of a change in bore diameter or depth to verify the actual opening. A good-looking top view can hide a blocked passage or a missing shoulder.

Check polygonal approximation against the task’s own tolerance. Area and volume of a faceted circle can differ from the ideal circle. Verify exact facet count when specified and use the requested format and binary encoding.
