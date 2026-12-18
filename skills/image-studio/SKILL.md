---
name: image-studio
description: Generate, vectorize, inspect, and locally render images. Defaults to Freepi generate_image (inline ImageCard), image_to_svg, look_at_image, and capture_screenshot; covers local OSS InvokeAI, SD WebUI, and Krita AI Diffusion only when offline GPU workflows are requested.
---

# Image Studio

Generate, inspect, and vectorize images with Freepi's built-in tools first, escalating to a single open-source local GPU studio only when offline generation, custom LoRAs, or interactive brush painting is explicitly requested.

## When to use what

| Goal | Use this first | Notes |
| --- | --- | --- |
| Generate an illustration, hero photo, banner, or UI asset | **Freepi `generate_image`** | Built in, zero local GPU required, displays inline `ImageCard` right in the terminal. |
| Create a crisp icon, logo, or vector mark | Write clean SVG directly or call **Freepi `image_to_svg`** (`tool_search`) | Editable vector output without raster blur. |
| Preview, compare, or visually inspect project images | **`capture_screenshot(mode="file")`** + **`look_at_image`** | Inline `ImageCard` preview + real visual Q&A. |
| Programmatic OG / social cards with exact typography | **`../launch-kit/SKILL.md`** (**Satori**) | HTML/JSX Flexbox -> crisp SVG/PNG; never ask a diffusion model to spell fine UI text. |
| Offline local GPU generation, custom LoRAs, or ControlNet | Pick **ONE** OSS backend: default **InvokeAI** (or **SD WebUI** only if already installed) | Never stack multiple local studios; ask before downloading multi-GB checkpoints. |
| Human interactive generative brush painting / layer inpainting | **Krita AI Diffusion** (GUI desktop plugin inside Krita) | Human-in-the-loop artist tool, not a headless CLI backend. |
| 3D models or CAD deliverables (`.stl`, `.obj`, `.glb`, `.step`) | **`../3d-cad/SKILL.md`** | Uses Blender / CadQuery + inline 3D preview. |

## 1. Freepi built-in image & vision workflow (default)

1. Generate assets with `generate_image` (saves under `images/` and renders inline in the terminal).
2. **Inspecting images on text-only models:** Freepi chat models are text-only — never assume raw image attachments work directly in chat. Always inspect project-local PNG/JPEG/WebP files (`<= 5 MB`) with `look_at_image(path=..., question=...)` and display them inline with `capture_screenshot(mode="file")`.
3. Convert raster icons/logos to clean vectors with `image_to_svg` (discover via `tool_search`; allow 1–3 min for cold GPU startup without retrying mid-call).

## 2. Local OSS GPU backends (only when explicitly requested)

Pick **one** backend — never install all three:

- **InvokeAI (default local OSS choice):** Modern node graph + unified canvas + FastAPI (`http://localhost:9090/docs`).
  - Install in a virtualenv with `uv venv .venv && uv sync` (or `python -m venv .venv`; install `uv` via `brew install uv` on macOS/Linux or `winget install astral-sh.uv` on Windows; never pipe remote install scripts to a shell), launch `invokeai-web`, and optionally connect `invokeai-mcp-server` in `~/.free-pi/agent/mcp.json` via `free-pi-cli mcp`.
- **SD WebUI (legacy fallback):** Only if the user already has `AUTOMATIC1111/stable-diffusion-webui` installed locally. Launch with `--api` (`http://127.0.0.1:7860/docs`) and optionally connect an OSS MCP bridge in `~/.free-pi/agent/mcp.json`.
- **Krita AI Diffusion (interactive artist GUI):** For hands-on painting/selection inpainting inside Krita 5.2.0+ (from `krita.org` + `Acly/krita-ai-diffusion` plugin `.zip` with Local Managed Server or an existing ComfyUI server). After the user exports PNGs into the project, preview with `capture_screenshot(mode="file")` or vectorize with `image_to_svg`.

Confirm disk space and GPU VRAM before downloading multi-GB model weights, and run long downloads via `../long-jobs/SKILL.md`.
