// Reusable framed inline image card with SGR MouseRegion click-to-expand.
// Renders an inline pi-tui Image (Kitty/Ghostty/WezTerm/Warp/iTerm2) inside a
// clean box with a clickable caption bar; clicking opens the vetted local image
// in the OS native viewer (or triggers an in-TUI overlay lightbox on Shift+click / SSH).
import { spawn } from "node:child_process";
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
import { applyRoundedCorners, decodePngSync, encodePngRgba, renderHalfBlock, type RgbaImage } from "./image-pixels";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_W = 56;
const DEFAULT_MAX_H = 24;

export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** Sniff real image magic bytes; never trusts file extensions alone. */
export function sniffImageMime(buf: Buffer): ImageMime | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return "image/gif";
  }
  return undefined;
}

const ALLOWED_EXTS: Record<ImageMime, readonly string[]> = {
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "image/webp": [".webp"],
  "image/gif": [".gif"],
};

function isOutside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

export type ValidatedImage =
  | { ok: true; realPath: string; data: Buffer; mime: ImageMime }
  | { ok: false; reason: string };

/**
 * Validates that `filePath` is a real, regular image file contained within one of
 * `allowedRoots` (default: `[cwd]`), with O_NONBLOCK to avoid blocking on FIFOs.
 */
export function validateLocalImage(
  cwd: string,
  filePath: string,
  allowedRoots?: string[],
): ValidatedImage {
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
    const at = statSync(realPath);
    if (st.dev !== at.dev || st.ino !== at.ino || !st.isFile()) {
      return { ok: false, reason: "not_a_file" };
    }
    if (st.size === 0 || st.size > MAX_IMAGE_BYTES) {
      return { ok: false, reason: "size_out_of_bounds" };
    }
    const data = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, data, offset, st.size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const slice = data.subarray(0, offset);
    const mime = sniffImageMime(slice);
    if (!mime) return { ok: false, reason: "not_an_image" };
    return { ok: true, realPath, data: slice, mime };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export interface OpenLocalImageOptions {
  allowedRoots?: string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
}

/**
 * Opens a vetted local image in the OS native viewer (Preview / xdg-open / Windows Photos).
 * Disabled over SSH sessions and strictly gated by `validateLocalImage`.
 */
export function openLocalImage(
  cwd: string,
  filePath: string,
  opts: OpenLocalImageOptions = {},
): boolean {
  const env = opts.env ?? process.env;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  const check = validateLocalImage(cwd, filePath, opts.allowedRoots);
  if (!check.ok) return false;
  const ext = extname(check.realPath).toLowerCase();
  if (!ALLOWED_EXTS[check.mime].includes(ext)) return false;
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

export interface ImageCardOptions {
  cwd: string;
  path: string;
  label?: string;
  showImages?: boolean;
  maxWidthCells?: number;
  maxHeightCells?: number;
  allowedRoots?: string[];
  theme: { fg: (color: "border" | "muted" | "toolOutput", text: string) => string };
  onOpen?: (absPath: string) => void;
  onOverlay?: (img: ValidatedImage & { ok: true }) => void;
}

function padLine(text: string, innerWidth: number): string {
  const w = visibleWidth(text);
  if (w >= innerWidth) return text;
  return `${text}${" ".repeat(innerWidth - w)}`;
}

function sanitizeLabel(s: string): string {
  return s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

/**
 * Creates a framed inline image card wrapped in a pi-tui `MouseRegion`.
 * Left-click opens the image full size in the OS viewer; Shift+click (or SSH) invokes `onOverlay` if provided.
 */
export function createImageCard(opts: ImageCardOptions): Component {
  const validated = validateLocalImage(opts.cwd, opts.path, opts.allowedRoots);
  const safePath = sanitizeLabel(opts.path);
  const label = sanitizeLabel(opts.label || basename(opts.path)) || "image";
  const headerLabel = sanitizeLabel(opts.label || opts.path) || label;
  const noColor = Boolean(process.env.NO_COLOR);
  const caps = getCapabilities();
  const supportsInline = Boolean((opts.showImages ?? true) && !noColor && caps.images);
  const supportsTrueColor = Boolean((opts.showImages ?? true) && !noColor && caps.trueColor);
  const maxW = opts.maxWidthCells ?? DEFAULT_MAX_W;
  const maxH = opts.maxHeightCells ?? DEFAULT_MAX_H;

  let inlineImg: Image | undefined;
  let halfBlockImg: RgbaImage | null = null;
  if (validated.ok && supportsInline) {
    let imgBuf = validated.data;
    if (validated.mime === "image/png") {
      const decoded = decodePngSync(validated.data);
      if (decoded && decoded.width >= 24 && decoded.height >= 24) {
        const radius = Math.max(8, Math.min(20, Math.round(Math.min(decoded.width, decoded.height) * 0.045)));
        imgBuf = encodePngRgba(decoded.width, decoded.height, applyRoundedCorners(decoded, radius).rgba);
      }
    }
    inlineImg = new Image(
      imgBuf.toString("base64"),
      validated.mime,
      { fallbackColor: (s) => opts.theme.fg("muted", s) },
      { maxWidthCells: maxW, maxHeightCells: maxH },
    );
  } else if (validated.ok && supportsTrueColor && validated.mime === "image/png") {
    halfBlockImg = decodePngSync(validated.data);
  }

  let lastTermKey = "";
  const inner: Component = {
    render(width: number): string[] {
      if (width <= 0) return [];
      if (width < 8) return [truncateToWidth(label, width, "…")];
      const boxW = Math.max(8, Math.min(width, maxW + 4));
      const innerW = Math.max(4, boxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);
      const dim = (s: string) => opts.theme.fg("muted", s);
      const title = truncateToWidth(label, Math.max(1, innerW - 2), "…").replace(/\x1b\[0m/g, "");
      const topFill = Math.max(0, boxW - 5 - visibleWidth(title));
      const top = `${border("╭─ ")}${border(title)}${border(` ${"─".repeat(topFill)}╮`)}`;
      const canClickOpen = validated.ok && (Boolean(opts.onOpen) || Boolean(opts.onOverlay) || (!process.env.SSH_CONNECTION && !process.env.SSH_TTY));
      const hint = canClickOpen ? "Click to open full size" : safePath;
      const hintTrim = truncateToWidth(hint, innerW, "…").replace(/\x1b\[0m/g, "");
      const bottom = border(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`);

      if (inlineImg) {
        // Force a fresh Kitty/iTerm2 transmission when the terminal resizes (even when boxW stays
        // clamped at maxW + 4), so terminals that drop Kitty placements on resize/\x1b[2J redraw cleanly.
        const termKey = `${width}x${process.stdout.rows ?? 0}x${process.stdout.columns ?? 0}`;
        if (lastTermKey !== "" && lastTermKey !== termKey) {
          inlineImg.invalidate();
        }
        lastTermKey = termKey;
        // Inline Kitty/iTerm2 lines carry raw graphics escape sequences and empty reserved rows
        // that pi-tui's TuiMainScreen.getKittyImageReservedRows requires to stay empty ("").
        const imgLines = inlineImg.render(innerW + 2);
        const kittyCap = getCapabilities().images === "kitty";
        const firstLine = imgLines[0] ?? "";
        const hasKittySeq = kittyCap && firstLine.includes("\x1b_G");
        // Borderless rounded-corner Kitty/iTerm2 layout matching the Freepi editorial chrome:
        //   ● path  ━━━━━━━━━━━━━━━  done
        //     <rounded-corner inline image, 2-col indent>
        //     Click to open full size
        if (kittyCap && !hasKittySeq) {
          // Kitty text fallback (e.g. non-PNG without transcoder): keep crisp frame
          const fitBoxW = boxW;
          const fitInnerW = Math.max(4, fitBoxW - 4);
          const fitTitle = truncateToWidth(label, Math.max(1, fitInnerW - 2), "…").replace(/\x1b\[0m/g, "");
          const fitTopFill = Math.max(0, fitBoxW - 5 - visibleWidth(fitTitle));
          const fitTop = `${border("╭─ ")}${border(fitTitle)}${border(` ${"─".repeat(fitTopFill)}╮`)}`;
          const fitHint = truncateToWidth(hint, fitInnerW, "…").replace(/\x1b\[0m/g, "");
          const fitBottom = border(`╰${"─".repeat(Math.max(0, fitBoxW - 2))}╯`);
          return [
            fitTop,
            ...imgLines.map((l) => `${border("│")} ${padLine(truncateToWidth(l, fitInnerW, "…"), fitInnerW)} ${border("│")}`),
            `${border("│")} ${padLine(dim(fitHint), fitInnerW)} ${border("│")}`,
            fitBottom,
          ];
        }
        const headerLine = formatMediaProgress(headerLabel, 1, "done", { maxWidth: width, barWidth: 16 });
        const indentedImgLines =
          imgLines.length > 0 && hasKittySeq
            ? [`  ${imgLines[0]!}`, ...imgLines.slice(1)]
            : imgLines;
        const caption = `  ${dim(truncateToWidth(hint, Math.max(1, width - 2), "…").replace(/\x1b\[0m/g, ""))}`;
        return [headerLine, ...indentedImgLines, caption];
      }
      if (halfBlockImg) {
        const hbLines = renderHalfBlock(halfBlockImg, innerW, Math.min(maxH, 14));
        return [
          top,
          ...hbLines.map((l) => `${border("│")} ${padLine(l, innerW)} ${border("│")}`),
          `${border("│")} ${padLine(dim(hintTrim), innerW)} ${border("│")}`,
          bottom,
        ];
      }
      const fallbackText = `[Image: ${safePath}]`;
      const fbTrim = truncateToWidth(fallbackText, innerW, "…").replace(/\x1b\[0m/g, "");
      return [
        top,
        `${border("│")} ${padLine(opts.theme.fg("toolOutput", fbTrim), innerW)} ${border("│")}`,
        `${border("│")} ${padLine(dim(hintTrim), innerW)} ${border("│")}`,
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
    if (event.shift && opts.onOverlay) {
      opts.onOverlay(validated);
      return { handled: true, render: true };
    }
    if (opts.onOpen) {
      opts.onOpen(validated.realPath);
      return { handled: true, render: false };
    }
    const opened = openLocalImage(opts.cwd, opts.path, { allowedRoots: opts.allowedRoots });
    if (!opened && opts.onOverlay) {
      opts.onOverlay(validated);
      return { handled: true, render: true };
    }
    return { handled: true, render: false };
  });
}
