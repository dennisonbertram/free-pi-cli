// Side-by-side contact-sheet compositor + framed multi-image card.
// Kitty/iTerm2 terminals allow only one graphics placement per terminal row, so
// multi-image rows (2-4 screenshots) are composited into a single PNG contact sheet.
// Terminals with truecolor but no graphics protocol (VS Code, Windows Terminal, tmux,
// Alacritty) get crisp 24-bit half-block color thumbnails (2 vertical pixels per cell).
import {
  getCapabilities,
  Image,
  MouseRegion,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { createImageCard, openLocalImage, validateLocalImage, type ValidatedImage } from "./image-card";
import { decodePngSync, encodePngRgba, renderHalfBlock, type RgbaImage } from "./image-pixels";

export { decodePngSync, encodePngRgba, renderHalfBlock, type RgbaImage };

export interface ComposeGridOptions {
  columns?: number;
  cellWidth?: number;
  cellHeight?: number;
  gap?: number;
  bg?: readonly [number, number, number, number];
  border?: readonly [number, number, number, number];
}

/**
 * Composites 1..N RGBA images into a single side-by-side contact-sheet PNG
 * with aspect-preserving contain scaling and subtle dark framing between panels.
 */
export function composeImageGrid(
  items: readonly RgbaImage[],
  opts: ComposeGridOptions = {},
): RgbaImage & { png: Buffer; columns: number; rows: number } {
  if (items.length === 0) throw new Error("composeImageGrid requires at least one image");
  const columns = Math.max(1, Math.min(items.length, opts.columns ?? Math.min(4, items.length)));
  const rows = Math.ceil(items.length / columns);
  const cellW = Math.max(32, opts.cellWidth ?? 240);
  const cellH = Math.max(32, opts.cellHeight ?? 180);
  const gap = Math.max(0, opts.gap ?? 8);
  const bg = opts.bg ?? [24, 24, 27, 255];
  const border = opts.border ?? [63, 63, 70, 255];

  const outW = columns * cellW + (columns + 1) * gap;
  const outH = rows * cellH + (rows + 1) * gap;
  const out = new Uint8Array(outW * outH * 4);

  for (let i = 0; i < out.length; i += 4) {
    out[i] = bg[0];
    out[i + 1] = bg[1];
    out[i + 2] = bg[2];
    out[i + 3] = bg[3];
  }

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx]!;
    const col = idx % columns;
    const row = Math.floor(idx / columns);
    const ox = gap + col * (cellW + gap);
    const oy = gap + row * (cellH + gap);

    for (let x = ox; x < ox + cellW; x++) {
      for (const y of [oy, oy + cellH - 1]) {
        const p = (y * outW + x) * 4;
        out[p] = border[0]; out[p + 1] = border[1]; out[p + 2] = border[2]; out[p + 3] = border[3];
      }
    }
    for (let y = oy; y < oy + cellH; y++) {
      for (const x of [ox, ox + cellW - 1]) {
        const p = (y * outW + x) * 4;
        out[p] = border[0]; out[p + 1] = border[1]; out[p + 2] = border[2]; out[p + 3] = border[3];
      }
    }

    const innerW = cellW - 2;
    const innerH = cellH - 2;
    const scale = Math.min(innerW / Math.max(1, item.width), innerH / Math.max(1, item.height));
    const drawW = Math.max(1, Math.round(item.width * scale));
    const drawH = Math.max(1, Math.round(item.height * scale));
    const dx0 = ox + 1 + Math.floor((innerW - drawW) / 2);
    const dy0 = oy + 1 + Math.floor((innerH - drawH) / 2);

    for (let y = 0; y < drawH; y++) {
      const sy = Math.min(item.height - 1, Math.floor((y * item.height) / drawH));
      for (let x = 0; x < drawW; x++) {
        const sx = Math.min(item.width - 1, Math.floor((x * item.width) / drawW));
        const sIdx = (sy * item.width + sx) * 4;
        const dIdx = ((dy0 + y) * outW + (dx0 + x)) * 4;
        const a = item.rgba[sIdx + 3]! / 255;
        out[dIdx] = Math.round(item.rgba[sIdx]! * a + bg[0] * (1 - a));
        out[dIdx + 1] = Math.round(item.rgba[sIdx + 1]! * a + bg[1] * (1 - a));
        out[dIdx + 2] = Math.round(item.rgba[sIdx + 2]! * a + bg[2] * (1 - a));
        out[dIdx + 3] = 255;
      }
    }
  }

  return { width: outW, height: outH, rgba: out, png: encodePngRgba(outW, outH, out), columns, rows };
}

export interface ImageGridCardOptions {
  cwd: string;
  paths: readonly string[];
  label?: string;
  showImages?: boolean;
  maxWidthCells?: number;
  maxHeightCells?: number;
  allowedRoots?: string[];
  theme: { fg: (color: "border" | "muted" | "toolOutput", text: string) => string };
  onOpen?: (absPath: string, index: number) => void;
}

function padLine(text: string, innerWidth: number): string {
  const w = visibleWidth(text);
  if (w >= innerWidth) return text;
  return `${text}${" ".repeat(innerWidth - w)}`;
}

/**
 * Renders 1..N vetted local images as a framed contact sheet.
 * - Single image: delegates directly to `createImageCard`.
 * - Multi-image (2..N PNGs): composites into one side-by-side PNG for Kitty/iTerm2,
 *   or renders a 24-bit half-block color grid on truecolor terminals without graphics.
 * - Clicking opens the panel under the cursor in the OS native viewer.
 */
export function createImageGridCard(opts: ImageGridCardOptions): Component {
  if (opts.paths.length === 1) {
    return createImageCard({
      cwd: opts.cwd,
      path: opts.paths[0]!,
      label: opts.label,
      showImages: opts.showImages,
      maxWidthCells: opts.maxWidthCells,
      maxHeightCells: opts.maxHeightCells,
      allowedRoots: opts.allowedRoots,
      theme: opts.theme,
      onOpen: opts.onOpen ? (p) => opts.onOpen!(p, 0) : undefined,
    });
  }

  const valid: Array<{ path: string; check: ValidatedImage & { ok: true }; decoded: RgbaImage | null }> = [];
  for (const p of opts.paths) {
    const check = validateLocalImage(opts.cwd, p, opts.allowedRoots);
    if (check.ok) {
      valid.push({ path: p, check, decoded: check.mime === "image/png" ? decodePngSync(check.data) : null });
    }
  }

  const caps = getCapabilities();
  const wantImages = opts.showImages ?? true;
  const canRenderGrid = wantImages && Boolean(caps.images || caps.trueColor);
  const gridEntries = canRenderGrid ? valid.filter((v) => v.decoded !== null) : [];
  const grid = gridEntries.length > 0 ? composeImageGrid(gridEntries.map((v) => v.decoded!)) : undefined;
  const maxW = opts.maxWidthCells ?? 76;
  const maxH = opts.maxHeightCells ?? 20;

  let inlineImg: Image | undefined;
  if (grid && wantImages && caps.images) {
    inlineImg = new Image(
      grid.png.toString("base64"),
      "image/png",
      { fallbackColor: (s) => opts.theme.fg("muted", s) },
      { maxWidthCells: maxW, maxHeightCells: maxH },
    );
  }

  const label = opts.label || `${valid.length} images`;
  let lastTermKey = "";
  let hitBox = { x0: 0, width: 0, y0: 0, height: 0 };
  const inner: Component = {
    render(width: number): string[] {
      const boxW = Math.max(12, Math.min(width, maxW + 4));
      const innerW = Math.max(8, boxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);
      const dim = (s: string) => opts.theme.fg("muted", s);
      const canClickOpen = valid.length > 0 && (Boolean(opts.onOpen) || (!process.env.SSH_CONNECTION && !process.env.SSH_TTY));
      const hint = canClickOpen ? "Click a panel to open full size" : opts.paths.join(", ");
      const chrome = (bw: number) => {
        const iw = Math.max(8, bw - 4);
        const t = truncateToWidth(label, Math.max(1, iw - 2), "…").replace(/\x1b\[0m/g, "");
        const tf = Math.max(0, bw - 5 - visibleWidth(t));
        const topLine = `${border("╭─ ")}${border(t)}${border(` ${"─".repeat(tf)}╮`)}`;
        const h = truncateToWidth(hint, iw, "…").replace(/\x1b\[0m/g, "");
        const bottomLine = border(`╰${"─".repeat(Math.max(0, bw - 2))}╯`);
        return { iw, topLine, h, bottomLine };
      };

      if (inlineImg) {
        const termKey = `${width}x${process.stdout.rows ?? 0}x${process.stdout.columns ?? 0}`;
        if (lastTermKey !== "" && lastTermKey !== termKey) {
          inlineImg.invalidate();
        }
        lastTermKey = termKey;
        const imgLines = inlineImg.render(innerW + 2);
        const firstLine = imgLines[0] ?? "";
        const hasKittySeq = getCapabilities().images === "kitty" && firstLine.includes("\x1b_G");
        const m = hasKittySeq ? /,c=(\d+)/.exec(firstLine) : null;
        const imgCols = m ? Number(m[1]) : innerW;
        const fitBoxW = m ? Math.max(Math.min(boxW, 28), Math.min(boxW, imgCols + 4)) : boxW;
        const { iw, topLine, h, bottomLine } = chrome(fitBoxW);
        const padLeft = m ? Math.max(0, Math.floor((fitBoxW - imgCols) / 2)) : 0;
        hitBox = { x0: padLeft, width: imgCols, y0: 1, height: Math.max(1, imgLines.length) };
        const framedImgLines =
          padLeft > 0 && imgLines.length > 0
            ? [`${" ".repeat(padLeft)}${imgLines[0]!}`, ...imgLines.slice(1)]
            : imgLines;
        return [
          topLine,
          ...framedImgLines,
          `${border("│")} ${padLine(dim(h), iw)} ${border("│")}`,
          bottomLine,
        ];
      }
      if (grid && wantImages && caps.trueColor) {
        const hb = renderHalfBlock(grid, innerW, Math.min(maxH, 14));
        const hbW = hb[0] ? visibleWidth(hb[0]) : innerW;
        const fitBoxW = Math.max(Math.min(boxW, 30), Math.min(boxW, hbW + 4));
        const { iw, topLine, h, bottomLine } = chrome(fitBoxW);
        const padLeft = Math.max(0, Math.floor((iw - hbW) / 2));
        hitBox = { x0: 2 + padLeft, width: hbW, y0: 1, height: Math.max(1, hb.length) };
        return [
          topLine,
          ...hb.map((l) => `${border("│")} ${" ".repeat(padLeft)}${padLine(l, iw - padLeft)} ${border("│")}`),
          `${border("│")} ${padLine(dim(h), iw)} ${border("│")}`,
          bottomLine,
        ];
      }
      const { iw, topLine, h, bottomLine } = chrome(boxW);
      hitBox = { x0: 0, width: boxW, y0: 0, height: 4 };
      const displayPaths = valid.length > 0 ? valid.map((v) => v.path) : opts.paths;
      const summary = displayPaths.map((p, i) => `[${i + 1}] ${p}`).join("  ");
      const sumTrim = truncateToWidth(summary, iw, "…").replace(/\x1b\[0m/g, "");
      return [
        topLine,
        `${border("│")} ${padLine(opts.theme.fg("toolOutput", sumTrim), iw)} ${border("│")}`,
        `${border("│")} ${padLine(dim(h), iw)} ${border("│")}`,
        bottomLine,
      ];
    },
    invalidate(): void {
      lastTermKey = "";
      inlineImg?.invalidate();
    },
  };

  return new MouseRegion(inner, (event: TuiMouseEvent) => {
    if (event.type !== "click" || event.button !== "left" || valid.length === 0) return undefined;
    const usesGrid = Boolean(inlineImg || (grid && wantImages && caps.trueColor));
    const targets = usesGrid ? gridEntries : valid;
    if (targets.length === 0) return undefined;
    const cols = usesGrid && grid ? grid.columns : targets.length;
    const rows = usesGrid && grid ? grid.rows : 1;
    // Map clicks strictly against the rendered image/card bounds so clicks on empty
    // terminal space to the right of the card are ignored and wide terminals hit the exact panel.
    const bx = hitBox.width > 0 ? hitBox : { x0: 0, width: event.width, y0: 0, height: event.height };
    if (bx.width > 0 && (event.x < bx.x0 || event.x >= bx.x0 + bx.width)) return undefined;
    if (bx.height > 0 && (event.y < bx.y0 || event.y >= bx.y0 + bx.height)) return undefined;
    const fracX = bx.width > 0 ? Math.max(0, Math.min(0.9999, (event.x - bx.x0) / bx.width)) : 0;
    const fracY = bx.height > 0 ? Math.max(0, Math.min(0.9999, (event.y - bx.y0) / bx.height)) : 0;
    const col = Math.floor(fracX * cols);
    const row = Math.floor(fracY * rows);
    const idx = Math.min(targets.length - 1, row * cols + col);
    const chosen = targets[idx]!;
    if (opts.onOpen) {
      opts.onOpen(chosen.check.realPath, idx);
      return { handled: true, render: false };
    }
    openLocalImage(opts.cwd, chosen.path, { allowedRoots: opts.allowedRoots });
    return { handled: true, render: false };
  });
}
