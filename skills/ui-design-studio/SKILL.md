---
name: ui-design-studio
description: Build and theme React/Tailwind UIs, shadcn/ui token systems (tweakcn + shadcn MCP), and drag-and-drop React page editors (Puck), verified with Freepi create_artifact, capture_screenshot, look_at_image, and ux-visual.
---

# UI Design Studio

Design, theme, and visually verify React and web interfaces using Freepi's built-in preview/QA loop plus free open-source design tools.

## When to use what

| Goal | Use this first | Notes |
| --- | --- | --- |
| Quick static prototype or visual mockup for local review | **Freepi `create_artifact`** | Self-contained HTML in `artifacts/design/`, zero setup. |
| Publishable landing page, docs, or waitlist form | **`../freepi-sites/SKILL.md`** (`create_website`) | Hosted directly on Freepi Sites with optional `freepi.db` / `private-inbox`. |
| Customize shadcn/ui & Tailwind v3/v4 color/radius/font tokens | Edit `globals.css` / `DESIGN.md` directly, or apply a **tweakcn** OSS preset | Use `npx shadcn@latest add` or optional `npx shadcn@latest mcp`; no paid accounts. |
| Embed a drag-and-drop React visual page builder in an app | **`@puckeditor/core`** (MIT OSS React library) | `<Puck />` + `<Render />`, store JSON locally or in app DB (never require Puck Cloud). |
| Verify visual quality across desktop & mobile | **`../pixel-perfect/SKILL.md`** + **`capture_screenshot`** + **`look_at_image`** + **`../ux-visual/SKILL.md`** | Measure layout/spacing/typography in the browser at desktop (`1440×900`) and mobile (`390×844`) before calling UI done. |
| 3D models or CAD assets (`.stl`, `.obj`, `.glb`, `.step`) | **`../3d-cad/SKILL.md`** | Keeps 3D modeling separate from 2D UI work. |

## 1. Visual verification loop (always do this)

After editing UI or theme tokens:
1. Start or check the local dev server.
2. Capture both desktop and mobile views with `capture_screenshot(mode="url")` (renders inline `ImageCard`s in the terminal) or follow `../ux-visual/SKILL.md`.
3. Inspect the rendered screenshots with `look_at_image` to catch contrast, overflow, spacing, or alignment issues before reporting done.

## 2. HTML, PHP/Blade & responsive media basics

Not every UI is React/shadcn — for plain HTML, PHP/Blade, Laravel, or Jinja templates:
- Always include `<meta name="viewport" content="width=device-width, initial-scale=1">`.
- Constrain embedded `<video>`, `<img>`, and `<iframe>` elements (`max-width: 100%; height: auto; aspect-ratio`) and pair `loading="lazy"` with explicit width/height attributes to prevent layout shift (CLS).
- Verify desktop (`1440×900`) and mobile (`390×844`) with `../pixel-perfect/SKILL.md`, `capture_screenshot(mode="url")`, and `look_at_image`.

## 3. Theme systems with tweakcn & shadcn/ui (optional OSS)

- Prefer editing existing CSS custom properties (`:root` / `.dark` in `globals.css`) when tokens already exist.
- To pull a curated shadcn/ui theme preset from the open-source tweakcn registry:
  ```bash
  npx shadcn@latest add https://tweakcn.com/r/themes/<preset-id>.json
  ```
- For component discovery inside Freepi, optionally add `npx shadcn@latest mcp` to `~/.free-pi/agent/mcp.json` via `free-pi-cli mcp`.
- If the user wants a live visual theme picker, clone and run `jnsahaj/tweakcn` locally (`npm install && npm run dev`).

## 3. Drag-and-drop React editor with Puck (optional OSS)

When the user wants non-engineers to edit page layouts visually inside a React/Next.js app:

1. Install the open-source core package:
   ```bash
   npm install @puckeditor/core
   ```
2. Import `@puckeditor/core/dist/index.css` and define a typed `Config` mapping the app's own design-system components.
3. Render `<Puck config={config} data={initialData} onPublish={saveJson} />` on the editor route and `<Render config={config} data={savedData} />` on the public route.
4. Persist the JSON tree in the project's existing database, local JSON file, or Freepi Sites `freepi.db` — do not require Puck Cloud.
