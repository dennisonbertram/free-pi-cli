// Framed inline terminal video card with 2x2 storyboard preview and click-to-open.
// Renders a 4-frame keyframe contact sheet (via ffmpeg when installed) through:
//   1. Kitty / Ghostty / WezTerm / iTerm2 full-resolution inline graphics
//   2. 24-bit truecolor half-block color preview on non-graphics truecolor terminals
//   3. Clean framed metadata card when ffmpeg is unavailable or images are disabled
// Clicking the card opens the vetted local video in the OS native player (disabled over SSH).
import { sanitizeLabel } from "./media-label";
import { sameFile } from "./safe-file";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import {
  getCapabilities,
  Image,
  MouseRegion,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import { formatMediaProgress } from "./cli-chrome";
import { sniffImageMime } from "./image-card";
import { applyRoundedCorners, decodePngSync, encodePngRgba, renderHalfBlock, type RgbaImage } from "./image-pixels";

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 5000;
const FFMPEG_MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_MAX_W = 58;
const DEFAULT_MAX_H = 18;

export type VideoFormat = "mp4" | "webm" | "avi";

const ALLOWED_VIDEO_EXTS: Record<VideoFormat, readonly string[]> = {
  mp4: [".mp4", ".mov", ".m4v"],
  webm: [".webm", ".mkv"],
  avi: [".avi"],
};

/** Sniff real video container magic bytes from the file header (never trusts extensions alone). */
export function sniffVideoFormat(header: Buffer): VideoFormat | undefined {
  if (header.length >= 8 && header.subarray(4, 8).toString("ascii") === "ftyp") {
    return "mp4";
  }
  if (
    header.length >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return "webm";
  }
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "AVI "
  ) {
    return "avi";
  }
  return undefined;
}

function isOutside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

export type ValidatedVideo =
  | { ok: true; realPath: string; format: VideoFormat; sizeBytes: number }
  | { ok: false; reason: string };

/**
 * Validates that `filePath` is a real, regular video file inside `allowedRoots` (default: `[cwd]`).
 * Reads only the first 16 bytes for magic-byte sniffing so large videos are never loaded into RAM.
 */
export function validateLocalVideo(
  cwd: string,
  filePath: string,
  allowedRoots?: string[],
): ValidatedVideo {
  let fd: number | undefined;
  try {
    const inputRoots = allowedRoots && allowedRoots.length > 0 ? allowedRoots : [cwd];
    const rawRoots = inputRoots.map((r) => resolve(r));
    const realRoots = inputRoots.map((r) => {
      try { return realpathSync(r); } catch { return resolve(r); }
    });
    const baseRoot = rawRoots[0]!;
    const candidate = resolve(baseRoot, filePath);
    if (realRoots.every((r) => isOutside(r, candidate)) && rawRoots.every((r) => isOutside(r, candidate))) {
      return { ok: false, reason: "outside_allowed_roots" };
    }
    if (!statSync(candidate).isFile()) return { ok: false, reason: "not_a_file" };
    fd = openSync(candidate, constants.O_RDONLY | constants.O_NONBLOCK);
    const realPath = realpathSync(candidate);
    if (realRoots.every((r) => isOutside(r, realPath))) {
      return { ok: false, reason: "outside_allowed_roots" };
    }
    const st = fstatSync(fd);
    if (!sameFile(fstatSync(fd, { bigint: true }), statSync(realPath, { bigint: true })) || !st.isFile()) {
      return { ok: false, reason: "not_a_file" };
    }
    if (st.size === 0 || st.size > MAX_VIDEO_BYTES) {
      return { ok: false, reason: "size_out_of_bounds" };
    }
    const header = Buffer.alloc(16);
    const n = readSync(fd, header, 0, header.length, 0);
    const format = sniffVideoFormat(header.subarray(0, n));
    if (!format) return { ok: false, reason: "not_a_video" };
    return { ok: true, realPath, format, sizeBytes: st.size };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface OpenLocalVideoOptions {
  allowedRoots?: string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
}

/**
 * Opens a vetted local video in the OS native player (QuickTime / xdg-open / Windows Media).
 * Disabled over SSH sessions and gated by `validateLocalVideo` + extension-vs-format check.
 */
export function openLocalVideo(
  cwd: string,
  filePath: string,
  opts: OpenLocalVideoOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  const check = validateLocalVideo(cwd, filePath, opts.allowedRoots);
  if (!check.ok) return false;
  const ext = extname(check.realPath).toLowerCase();
  if (!ALLOWED_VIDEO_EXTS[check.format].includes(ext)) return false;
  const platform = opts.platform ?? process.platform;
  const spawnFn = opts.spawnImpl ?? spawn;
  try {
    if (platform === "darwin") {
      spawnFn("open", [check.realPath], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      return true;
    }
    if (platform === "win32") {
      spawnFn("rundll32", ["url.dll,FileProtocolHandler", check.realPath], { stdio: "ignore", detached: true })
        .on("error", () => {})
        .unref();
      return true;
    }
    if (platform === "linux") {
      spawnFn("xdg-open", [check.realPath], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface VideoMetadata {
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
}

export type ExecFileSyncLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; stdio: ["ignore", "pipe", "ignore"] },
) => Buffer;

const defaultExec: ExecFileSyncLike = (file, args, options) => execFileSync(file, args, options);

function parseFps(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const parts = raw.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return Math.round((num / den) * 10) / 10;
    }
    return undefined;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : undefined;
}

/** Probes video dimensions, duration, and fps using `ffprobe` (returns `{}` if unavailable). */
export function probeVideoMeta(realPath: string, execImpl: ExecFileSyncLike = defaultExec): VideoMetadata {
  try {
    const out = execImpl(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", realPath],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 256 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    );
    const parsed = JSON.parse(out.toString("utf8")) as {
      streams?: Array<{ width?: number; height?: number; r_frame_rate?: string }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    const width = typeof stream?.width === "number" && stream.width > 0 ? stream.width : undefined;
    const height = typeof stream?.height === "number" && stream.height > 0 ? stream.height : undefined;
    const durRaw = parsed.format?.duration ? Number(parsed.format.duration) : NaN;
    const durationSec = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : undefined;
    const fps = parseFps(stream?.r_frame_rate);
    return { width, height, durationSec, fps };
  } catch {
    return {};
  }
}

/**
 * Extracts a 2x2 storyboard PNG (4 evenly spaced keyframes) directly to memory via `ffmpeg`.
 * Uses fast pre-input `-ss` keyframe seeking when duration > 1s so even multi-GB videos complete in ~150ms.
 * Returns `null` if `ffmpeg` is unavailable or fails.
 */
export function extractVideoStoryboard(
  realPath: string,
  durationSec: number | undefined,
  execImpl: ExecFileSyncLike = defaultExec,
): Buffer | null {
  try {
    const tileW = 320;
    const tileH = 180;
    const gap = 6;
    const scalePad = `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=0x16161c`;
    let args: string[];
    if (durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 1) {
      const fracs = [0.08, 0.35, 0.65, 0.9];
      const inputs: string[] = [];
      for (const f of fracs) {
        inputs.push("-ss", (durationSec * f).toFixed(3), "-i", realPath);
      }
      const filter = [
        `[0:v]${scalePad}[v0]`,
        `[1:v]${scalePad}[v1]`,
        `[2:v]${scalePad}[v2]`,
        `[3:v]${scalePad}[v3]`,
        `[v0][v1][v2][v3]xstack=inputs=4:layout=0_0|w0+${gap}_0|0_h0+${gap}|w0+${gap}_h0+${gap}:fill=0x16161c`,
      ].join(";");
      args = ["-nostdin", "-v", "error", ...inputs, "-filter_complex", filter, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"];
    } else {
      args = [
        "-nostdin",
        "-v",
        "error",
        "-i",
        realPath,
        "-vf",
        `${scalePad},tile=2x2:padding=${gap}:margin=${gap}:color=0x16161c`,
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "pipe:1",
      ];
    }
    const png = execImpl("ffmpeg", args, {
      timeout: FFMPEG_TIMEOUT_MS,
      maxBuffer: FFMPEG_MAX_BUFFER,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!png || png.length < 24 || sniffImageMime(png) !== "image/png") return null;
    return png;
  } catch {
    return null;
  }
}

export function formatDuration(sec: number): string {
  if (Number(sec.toFixed(1)) < 60) return `${sec.toFixed(1)}s`;
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const rem = total % 60;
  return `${m}m${String(rem).padStart(2, "0")}s`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function padLine(text: string, innerWidth: number): string {
  const w = visibleWidth(text);
  return w >= innerWidth ? text : `${text}${" ".repeat(innerWidth - w)}`;
}

export interface VideoCardOptions {
  cwd: string;
  path: string;
  label?: string;
  showImages?: boolean;
  maxWidthCells?: number;
  maxHeightCells?: number;
  allowedRoots?: string[];
  theme: { fg: (color: "border" | "muted" | "toolOutput", text: string) => string };
  onOpen?: (absPath: string) => void;
  execImpl?: ExecFileSyncLike;
}

/**
 * Creates a framed inline video card with a 2x2 storyboard preview (when `ffmpeg` is available)
 * and a clickable MouseRegion that opens the video in the OS native player.
 */
export function createVideoCard(opts: VideoCardOptions): Component {
  const validated = validateLocalVideo(opts.cwd, opts.path, opts.allowedRoots);
  const safePath = sanitizeLabel(opts.path);
  const label = sanitizeLabel(opts.label || basename(opts.path)) || "video";
  const noColor = Boolean(process.env.NO_COLOR);
  const caps = getCapabilities();
  const wantImages = (opts.showImages ?? true) && !noColor;
  const maxW = opts.maxWidthCells ?? DEFAULT_MAX_W;
  const maxH = opts.maxHeightCells ?? DEFAULT_MAX_H;

  const meta: VideoMetadata = validated.ok ? probeVideoMeta(validated.realPath, opts.execImpl) : {};
  const storyboardPng =
    validated.ok && wantImages && (caps.images || caps.trueColor)
      ? extractVideoStoryboard(validated.realPath, meta.durationSec, opts.execImpl)
      : null;

  let inlineImg: Image | undefined;
  let halfBlockImg: RgbaImage | null = null;
  if (storyboardPng && caps.images) {
    let imgBuf = storyboardPng;
    const decoded = decodePngSync(storyboardPng);
    if (decoded && decoded.width >= 24 && decoded.height >= 24) {
      const radius = Math.max(10, Math.min(20, Math.round(Math.min(decoded.width, decoded.height) * 0.045)));
      imgBuf = encodePngRgba(decoded.width, decoded.height, applyRoundedCorners(decoded, radius).rgba);
    }
    inlineImg = new Image(
      imgBuf.toString("base64"),
      "image/png",
      { fallbackColor: (s) => opts.theme.fg("muted", s) },
      { maxWidthCells: maxW, maxHeightCells: maxH },
    );
  } else if (storyboardPng && caps.trueColor) {
    halfBlockImg = decodePngSync(storyboardPng);
  }

  const metaParts: string[] = [];
  if (validated.ok) metaParts.push(validated.format.toUpperCase());
  if (meta.width && meta.height) metaParts.push(`${meta.width}×${meta.height}`);
  if (meta.durationSec !== undefined) metaParts.push(formatDuration(meta.durationSec));
  if (meta.fps !== undefined) metaParts.push(`${meta.fps}fps`);
  if (validated.ok && metaParts.length <= 1) metaParts.push(formatSize(validated.sizeBytes));
  const metaSummary = metaParts.join(" · ");

  let lastTermKey = "";
  const inner: Component = {
    render(width: number): string[] {
      if (width <= 0) return [];
      if (width < 8) return [truncateToWidth(label, width, "…")];
      const capBoxW = Math.max(8, Math.min(width, maxW + 4));
      const capInnerW = Math.max(4, capBoxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);
      const dim = (s: string) => opts.theme.fg("muted", s);
      const canClickOpen = validated.ok && (Boolean(opts.onOpen) || (!process.env.SSH_CONNECTION && !process.env.SSH_TTY));
      const hint = canClickOpen
        ? metaSummary ? `▶ ${metaSummary} · Click to play` : "▶ Click to play"
        : metaSummary || safePath;

      const chrome = (boxW: number) => {
        const innerW = Math.max(4, boxW - 4);
        const title = truncateToWidth(label, Math.max(1, innerW - 2), "…").replace(/\x1b\[0m/g, "");
        const topFill = Math.max(0, boxW - 5 - visibleWidth(title));
        const top = `${border("╭─ ")}${border(title)}${border(` ${"─".repeat(topFill)}╮`)}`;
        const footer = truncateToWidth(hint, innerW, "…").replace(/\x1b\[0m/g, "");
        const bottom = border(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`);
        return { innerW, top, footer, bottom };
      };

      if (inlineImg) {
        const termKey = `${width}x${process.stdout.rows ?? 0}x${process.stdout.columns ?? 0}`;
        if (lastTermKey !== "" && lastTermKey !== termKey) {
          inlineImg.invalidate();
        }
        lastTermKey = termKey;
        const imgLines = inlineImg.render(capInnerW + 2);
        const first = imgLines[0] ?? "";
        const hasKittySeq = getCapabilities().images === "kitty" && first.includes("\x1b_G");
        const headerLine = formatMediaProgress(label, 1, "done", { maxWidth: width, barWidth: 16 });
        const indentedLines =
          imgLines.length > 0 && hasKittySeq
            ? [`  ${imgLines[0]!}`, ...imgLines.slice(1)]
            : imgLines;
        const caption = `  ${dim(truncateToWidth(hint, Math.max(1, width - 2), "…").replace(/\x1b\[0m/g, ""))}`;
        return [headerLine, ...indentedLines, caption];
      }

      if (halfBlockImg) {
        const hb = renderHalfBlock(halfBlockImg, capInnerW, Math.min(maxH, 14));
        const hbW = hb[0] ? visibleWidth(hb[0]) : capInnerW;
        const boxW = Math.max(Math.min(capBoxW, 30), Math.min(capBoxW, hbW + 4));
        const { innerW, top, footer, bottom } = chrome(boxW);
        const padLeft = Math.max(0, Math.floor((innerW - hbW) / 2));
        return [
          top,
          ...hb.map((l) => `${border("│")} ${" ".repeat(padLeft)}${padLine(l, innerW - padLeft)} ${border("│")}`),
          `${border("│")} ${padLine(dim(footer), innerW)} ${border("│")}`,
          bottom,
        ];
      }

      const { innerW, top, footer, bottom } = chrome(capBoxW);
      const fb = truncateToWidth(`[Video: ${safePath}]`, innerW, "…").replace(/\x1b\[0m/g, "");
      return [
        top,
        `${border("│")} ${padLine(opts.theme.fg("toolOutput", fb), innerW)} ${border("│")}`,
        `${border("│")} ${padLine(dim(footer), innerW)} ${border("│")}`,
        bottom,
      ];
    },
    invalidate(): void {
      lastTermKey = "";
      inlineImg?.invalidate();
    },
  };

  return new MouseRegion(inner, (event: TuiMouseEvent) => {
    if (event.type !== "click" || event.button !== "left") return undefined;
    if (!validated.ok) return undefined;
    if (opts.onOpen) {
      opts.onOpen(validated.realPath);
      return { handled: true, render: false };
    }
    openLocalVideo(opts.cwd, opts.path, { allowedRoots: opts.allowedRoots });
    return { handled: true, render: false };
  });
}
