---
name: godot-game-ui
description: Auto-loaded for Godot projects (project.godot). Keeps GDScript checks, Control/Container anchors, and scene edits clean and verifiable.
---

# Godot Game & UI Builder

## Headless verification loop
1. After editing `.gd` or `.tscn` files, run a fast headless parse check if `godot` is on PATH:
   `godot --headless --quit --check-only` (or `--path . --headless --quit`).
2. Never edit binary `.scn`/`.res` files by hand; only edit text `.tscn`/`.tres`/`.gd` files and keep `[ext_resource]` IDs consistent.
3. Verify signal connections in `.tscn` match exact method names and parameter counts in the attached script.

## Control & UI layout rules
- Prefer `Container` nodes (`VBoxContainer`, `HBoxContainer`, `MarginContainer`, `GridContainer`) over hardcoded pixel `offset_*` values so HUDs scale cleanly across 16:9, ultrawide, and Steam Deck resolutions.
- Set `size_flags_horizontal` / `size_flags_vertical` explicitly instead of fighting container layouts with manual positions.
- For HUD overlays, anchor to screen edges (`PRESET_TOP_LEFT`, `PRESET_BOTTOM_WIDE`, etc.) inside a `CanvasLayer`.
- Keep `@onready` node paths in sync whenever renaming or reparenting nodes in a scene.
