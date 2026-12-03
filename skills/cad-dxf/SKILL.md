---
name: cad-dxf
description: Create or verify native DXF profiles with specified units, layers, line and arc geometry, closed paths, or placement transforms.
---

# Native DXF profiles

Set the model-space units and datum from the governing source. Keep construction, engraving, and cut geometry on their declared layers. Resolve local dimensions first, then apply rotation and translation in the stated order. For a reflection, transform the intended arc sweep and recheck its endpoints and direction.

Preserve each requested native entity type. Check the actual model-space entities and their multiplicities after export. For outlines made from lines and arcs, join endpoints at the drawing tolerance, verify separate closed loops, and check arc radii, sweeps, and tangency where specified. A duplicate segment can leave the bounds unchanged. An arc with the complementary sweep can share the same endpoints.

Reopen the DXF with a parser such as ezdxf when available. Read `$INSUNITS`, model-space layers and elevations, and circle radii rather than diameters. Use a render to inspect appearance. Use native geometry for numeric and topology checks.
