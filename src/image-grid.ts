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
import { formatMediaProgress } from "./cli-chrome";
import { createImageCard, openLocalImage, validateLocalImage, type ValidatedImage } from "./image-card";
import { applyRoundedCorners, decodePngSync, encodePngRgba, renderHalfBlock, type RgbaImage } from "./image-pixels";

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
  const gap = Math.max(0, opts.gap ?? 12);
  const bg = opts.bg ?? [0, 0, 0, 0];
  const radius = Math.max(8, Math.min(18, Math.round(Math.min(cellW, cellH) * 0.055)));

  const outW = columns * cellW + Math.max(0, columns - 1) * gap;
  const outH = rows * cellH + Math.max(0, rows - 1) * gap;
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
    const ox = col * (cellW + gap);
    const oy = row * (cellH + gap);

    const scale = Math.min(cellW / Math.max(1, item.width), cellH / Math.max(1, item.height));
    const drawW = Math.max(1, Math.round(item.width * scale));
    const drawH = Math.max(1, Math.round(item.height * scale));
    const panelBuf = new Uint8Array(drawW * drawH * 4);
    for (let y = 0; y < drawH; y++) {
      const sy = Math.min(item.height - 1, Math.floor((y * item.height) / drawH));
      for (let x = 0; x < drawW; x++) {
        const sx = Math.min(item.width - 1, Math.floor((x * item.width) / drawW));
        const sIdx = (sy * item.width + sx) * 4;
        const dIdx = (y * drawW + x) * 4;
        panelBuf[dIdx] = item.rgba[sIdx]!;
        panelBuf[dIdx + 1] = item.rgba[sIdx + 1]!;
        panelBuf[dIdx + 2] = item.rgba[sIdx + 2]!;
        panelBuf[dIdx + 3] = item.rgba[sIdx + 3]!;
      }
    }
    const roundedPanel = drawW >= 24 && drawH >= 24 ? applyRoundedCorners({ width: drawW, height: drawH, rgba: panelBuf }, radius) : { width: drawW, height: drawH, rgba: panelBuf };
    const dx0 = ox + Math.floor((cellW - drawW) / 2);
    const dy0 = oy + Math.floor((cellH - drawH) / 2);

    for (let y = 0; y < drawH; y++) {
      for (let x = 0; x < drawW; x++) {
        const sIdx = (y * drawW + x) * 4;
        const dIdx = ((dy0 + y) * outW + (dx0 + x)) * 4;
        out[dIdx] = roundedPanel.rgba[sIdx]!;
        out[dIdx + 1] = roundedPanel.rgba[sIdx + 1]!;
        out[dIdx + 2] = roundedPanel.rgba[sIdx + 2]!;
        out[dIdx + 3] = roundedPanel.rgba[sIdx + 3]!;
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

  const noColor = Boolean(process.env.NO_COLOR);
  const caps = getCapabilities();
  const wantImages = (opts.showImages ?? true) && !noColor;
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

  const sanitize = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
  const label = sanitize(opts.label || `${valid.length} images`) || "images";
  const safePaths = opts.paths.map((p) => sanitize(p));
  let lastTermKey = "";
  let renderedGridRect: { x: number; y: number; width: number; height: number } | undefined;

  const inner: Component = {
    render(width: number): string[] {
      if (width <= 0) return [];
      if (width < 12) return [truncateToWidth(label, width, "…")];
      const boxW = Math.max(12, Math.min(width, maxW + 4));
      const innerW = Math.max(8, boxW - 4);
      const border = (s: string) => opts.theme.fg("border", s);
      const dim = (s: string) => opts.theme.fg("muted", s);
      const title = truncateToWidth(label, Math.max(1, innerW - 2), "…").replace(/\x1b\[0m/g, "");
      const topFill = Math.max(0, boxW - 5 - visibleWidth(title));
      const top = `${border("╭─ ")}${border(title)}${border(` ${"─".repeat(topFill)}╮`)}`;
      const canClickOpen = valid.length > 0 && (Boolean(opts.onOpen) || (!process.env.SSH_CONNECTION && !process.env.SSH_TTY));
      const hint = canClickOpen ? "Click a panel to open full size" : safePaths.join(", ");
      const hintTrim = truncateToWidth(hint, innerW, "…").replace(/\x1b\[0m/g, "");
      const bottom = border(`╰${"─".repeat(Math.max(0, boxW - 2))}╯`);

      if (inlineImg) {
        const termKey = `${width}x${process.stdout.rows ?? 0}x${process.stdout.columns ?? 0}`;
        if (lastTermKey !== "" && lastTermKey !== termKey) {
          inlineImg.invalidate();
        }
        lastTermKey = termKey;
        const imgLines = inlineImg.render(innerW + 2);
        const firstLine = imgLines[0] ?? "";
        const hasKittySeq = getCapabilities().images === "kitty" && firstLine.includes("\x1b_G");
        const headerLine = formatMediaProgress(label, 1, "done", { maxWidth: width, barWidth: 16 });
        const indentedImgLines =
          imgLines.length > 0 && hasKittySeq
            ? [`  ${imgLines[0]!}`, ...imgLines.slice(1)]
            : imgLines;
        const kittyCols = hasKittySeq ? /,c=(\d+)/.exec(firstLine) : null;
        const itermCols = !hasKittySeq ? /;width=(\d+)/.exec(firstLine) : null;
        const imgCols = kittyCols ? Number(kittyCols[1]) : itermCols ? Number(itermCols[1]) : Math.min(width - 2, maxW);
        renderedGridRect = {
          x: hasKittySeq ? 2 : 0,
          y: 1,
          width: Math.max(1, imgCols),
          height: Math.max(1, imgLines.length),
        };
        const caption = `  ${dim(truncateToWidth(hint, Math.max(1, width - 2), "…").replace(/\x1b\[0m/g, ""))}`;
        return [headerLine, ...indentedImgLines, caption];
      }
      if (grid && wantImages && caps.trueColor) {
        const hb = renderHalfBlock(grid, innerW, Math.min(maxH, 14));
        const hbW = hb[0] ? visibleWidth(hb[0]) : innerW;
        renderedGridRect = { x: 2, y: 1, width: Math.max(1, hbW), height: Math.max(1, hb.length) };
        return [
          top,
          ...hb.map((l) => `${border("│")} ${padLine(l, innerW)} ${border("│")}`),
          `${border("│")} ${padLine(dim(hintTrim), innerW)} ${border("│")}`,
          bottom,
        ];
      }
      const displayPaths = valid.length > 0 ? valid.map((v) => sanitize(v.path)) : safePaths;
      const summary = displayPaths.map((p, i) => `[${i + 1}] ${p}`).join("  ");
      const sumTrim = truncateToWidth(summary, innerW, "…").replace(/\x1b\[0m/g, "");
      renderedGridRect = { x: 2, y: 1, width: Math.max(1, visibleWidth(sumTrim)), height: 1 };
      return [
        top,
        `${border("│")} ${padLine(opts.theme.fg("toolOutput", sumTrim), innerW)} ${border("│")}`,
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
    if (event.type !== "click" || event.button !== "left" || valid.length === 0) return undefined;
    const usesGrid = Boolean(inlineImg || (grid && wantImages && caps.trueColor));
    const targets = usesGrid ? gridEntries : valid;
    if (targets.length === 0) return undefined;
    const cols = usesGrid && grid ? grid.columns : targets.length;
    const rows = usesGrid && grid ? grid.rows : 1;
    const rect = renderedGridRect ?? { x: 0, y: 0, width: Math.max(1, event.width), height: Math.max(1, event.height) };
    const fracX = Math.max(0, Math.min(0.9999, (event.x - rect.x) / Math.max(1, rect.width)));
    const fracY = Math.max(0, Math.min(0.9999, (event.y - rect.y) / Math.max(1, rect.height)));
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
