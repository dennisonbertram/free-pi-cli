---
name: cad-gltf
description: Build or verify editable GLB and glTF scenes where node hierarchy, shared mesh instances, world transforms, materials, or animation matter.
---

# glTF scenes

Write down each node's local frame, parent, and transform. Compose parent and child matrices to verify the world frame. glTF quaternions use x, y, z, w ordering, and q and −q represent the same rotation. Keep instance identity and geometry references when the deliverable requires a shared mesh or reusable scene graph.

Reopen the exported file and inspect its native node, mesh, and animation records. A scene parser can check world-space bounds and placements. Use the raw glTF node and accessor data to confirm mesh sharing and animation targets, interpolation, times, and values. For animated children, verify any required intermediate world pose, since a valid local keyframe can produce an incorrect world pose under a rotated parent.

Preserve named nodes, requested coordinate units, and native material parameters. Use a render for appearance and a parser for exact structure, pose, and reuse.
