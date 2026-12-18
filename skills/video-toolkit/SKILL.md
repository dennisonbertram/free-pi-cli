---
name: video-toolkit
description: Create and process videos and terminal demos. Routes AI video generation to Freepi create_video first, terminal demos to VHS (.tape), deterministic edits/soft-subs to ffmpeg, and offline portrait lip-sync or hardsub inpainting to SadTalker / Subtitle Remover.
---

# Video Toolkit

Generate AI clips, record crisp terminal demos, and run local video post-processing — always choosing the lightest, cleanest tool for the job.

## When to use what

| Goal | Use this first | Notes |
| --- | --- | --- |
| Generate an AI video clip (text, start image, or audio-driven) | **Freepi `create_video`** (`../../skills-gated/create-video/SKILL.md` when enabled) | Built in, zero local GPU needed; runs in background (`resume_video` to check). If unavailable, use `generate_image` + `ffmpeg` or VHS. |
| Record a deterministic terminal / CLI / TUI demo GIF or MP4 | **VHS** (declarative `.tape` file; `brew install vhs` / `winget` / `go install`) | Free OSS, crisp fonts, repeatable, never uses AI video credits. |
| Trim, concat, resize, extract frames, add audio, or strip soft subtitles | **`ffmpeg`** directly | Instant and lossless (`ffmpeg -i in.mp4 -c copy -sn out.mp4` strips soft subs). |
| Offline talking-head MP4 from 1 portrait + 1 speech `.wav`/`.mp3` | Prefer **`create_video`** with `start_image` + `audio` first; **SadTalker** for offline/exact lip-sync | Heavy local PyTorch workflow (4–6 GB+ VRAM); confirm before downloading checkpoints. |
| Erase burned-in hardsubtitles over moving video | Try `ffmpeg` crop/delogo first; **Subtitle Remover** (`video-subtitle-remover`) only for moving-frame AI inpainting | Heavy local GPU workflow; run under `../long-jobs/SKILL.md`. |

## 1. Scriptable terminal demos with VHS (OSS)

Use whenever the user wants a GIF, MP4, or WebM of a CLI/TUI workflow:

1. Install VHS (bundles or requires `ffmpeg` and `ttyd`): `brew install vhs` (macOS/Linux), `scoop install vhs` / `winget` (Windows), or `go install github.com/charmbracelet/vhs@latest`.
2. Write a `.tape` script (`Output demo.mp4`, `Set Width 1200`, `Set Height 720`, `Set FontSize 18`, `Set Padding 20`, `Type`, `Enter`, `Sleep`) and run `vhs demo.tape`.
3. **Never** include `.env` files, tokens, or secrets in recorded output, and never run `vhs publish` without explicit user consent.
4. Preview generated GIFs inline via `capture_screenshot(mode="file")` and verify frame quality with `look_at_image`.

## 2. Deterministic edits with `ffmpeg` (default for post-processing)

- Strip soft subtitle tracks in 1 second: `ffmpeg -i in.mp4 -c copy -sn out.mp4`
- Web-ready MP4 (fast streaming + universal browser playback): `ffmpeg -i in.mp4 -c:v libx264 -pix_fmt yuv420p -movflags +faststart out.mp4`
- Extract a poster frame or keyframes to inspect with `look_at_image`: `ffmpeg -i in.mp4 -vf fps=1 frames/f-%02d.png`

## 3. Offline portrait lip-sync with SadTalker (optional heavy OSS)

Use only when `create_video` is unavailable or the user explicitly needs offline audio-driven lip-sync:

- Require explicit user consent for real faces/voices and confirm before downloading multi-GB checkpoints.
- Audition the input `.wav` in Freepi's inline audio card and inspect the portrait with `look_at_image`.
- Clone `OpenTalker/SadTalker` into a dedicated Python 3.8 virtualenv, install PyTorch + `ffmpeg`, and run:
  ```bash
  python inference.py --driven_audio voice.wav --source_image portrait.png --preprocess crop --size 512 --still
  ```
- Run long installs/renders via `../long-jobs/SKILL.md`.

## 4. Burned-in hardsubtitle removal (optional heavy OSS)

Only after confirming `ffmpeg -c copy -sn` (soft subs) or a simple crop/delogo will not suffice:

- Confirm GPU availability and disk space before cloning `YaoFANGUK/video-subtitle-remover` into a Python 3.10+ virtualenv (`python ./backend/main.py` with `STTN`/`LAMA`/`ProPainter` in `backend/config.py`).
- Extract before/after frames with `ffmpeg` and verify clean inpainting with `look_at_image`.
