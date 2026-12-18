---
name: launch-kit
description: Ship product launches with programmatic OG/social cards (Satori + resvg/sharp), public launch pages (freepi-sites), human-voice X post drafts (draft_tweet), terminal demos (VHS), and desktop/mobile visual QA.
---

# Launch Kit

Package a feature or product launch end to end — crisp OG cards, public landing page, demo clip, and launch copy — using Freepi built-ins plus free open-source tools.

## When to use what

| Deliverable | Use this first | Notes |
| --- | --- | --- |
| Programmatic `1200×630` OG / changelog / social cards with exact typography | **Satori** (`satori` + `@resvg/resvg-js` or `sharp`, or `@vercel/og` in Next.js) | Deterministic HTML/JSX Flexbox -> crisp SVG/PNG. |
| Custom hero artwork, illustrations, or vector logos | **Freepi `generate_image`** or **`image_to_svg`** (`../image-studio/SKILL.md`) | Composite generated artwork into Satori/HTML cards. |
| Public launch page, changelog site, or waitlist form | **`../freepi-sites/SKILL.md`** (`create_website` / `manage_websites`) | Live hosted page with optional `private-inbox` waitlist; use `create_artifact` for local-only previews. |
| Human-sounding X / Twitter launch post or thread | **Freepi `draft_tweet`** (discover via `tool_search`) | Drafts & ranks copy only — never posts automatically. |
| Terminal / CLI demo GIF or MP4 | **`../video-toolkit/SKILL.md`** (**VHS** `.tape` or `create_video`) | VHS for real terminal captures; `create_video` for AI motion clips. |
| Pre-launch visual & flow QA | **`../pixel-perfect/SKILL.md`** + **`capture_screenshot`** + **`look_at_image`** + **`../browser/SKILL.md`** | Measure desktop (`1440×900`), mobile (`390×844`), and OG card legibility before shipping. |

## 1. Programmatic OG & social cards with Satori (OSS)

Use Satori whenever a launch image needs sharp typography, badges, or dynamic data (version numbers, stats, titles):

1. Install:
   ```bash
   bun add satori @resvg/resvg-js
   ```
   *(Or `npm install satori @resvg/resvg-js`; inside Next.js App Router, `@vercel/og` wraps Satori directly.)*
2. **Rules that prevent Satori errors:**
   - Pass explicit `.ttf`, `.otf`, or `.woff` font `Buffer`s in `fonts: [...]` (Satori does not read system fonts or `.woff2`).
   - Use Flexbox layouts only (`display: "flex"`, `flexDirection`, `gap`, `alignItems`, `justifyContent` — CSS Grid is not supported).
   - Target `1200×630` for Open Graph / X summary cards.
3. Render SVG via `satori(element, { width: 1200, height: 630, fonts })`, rasterize to PNG with `@resvg/resvg-js` (`new Resvg(svg).render().asPng()`), and save to `public/og.png`.
4. Preview the saved PNG inline with `capture_screenshot(mode="file")` and check text legibility/contrast with `look_at_image`.

## 2. Complete launch checklist

1. **OG card:** Render `public/og.png` (`1200×630`) with Satori and verify with `look_at_image`.
2. **Demo asset:** Record a short terminal clip with VHS (`../video-toolkit/SKILL.md`) or balanced screenshot at desktop + mobile widths.
3. **Launch page:** Publish with `../freepi-sites/SKILL.md` (or update the app's landing page) and run `../ux-walker/SKILL.md` / `../browser/SKILL.md` to confirm zero broken links or console errors.
4. **Launch copy:** Use `draft_tweet` (`tool_search`) to produce concise, human-voice drafts — never leak secrets, internal URLs, or free-allowance dollar amounts in public launch assets.
