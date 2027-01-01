// Unified visual primitives for the Freepi CLI:
// - 24-bit purple -> mint gradient progress bars (graceful 16-color / NO_COLOR fallback)
// - Warm amber status bullets, mint checks, coral errors
// - Two-line editorial media/tool headers & progress rows
// - Clean `› prompt` user message formatting (replaces full-width tinted bars)
import { getCapabilities, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface ChromeColorOptions {
  trueColor?: boolean;
  noColor?: boolean;
}

const GRAD_START = [155, 107, 255] as const; // #9b6bff violet
const GRAD_END = [92, 225, 184] as const; // #5ce1b8 mint
const TRACK_RGB = [48, 48, 62] as const; // muted charcoal track
const AMBER_RGB = [245, 196, 81] as const; // #f5c451 warm amber
const MINT_RGB = [92, 225, 184] as const; // #5ce1b8 mint
const CORAL_RGB = [248, 113, 113] as const; // #f87171 coral
const MUTED_RGB = [138, 138, 154] as const; // #8a8a9a quiet gray

function colorFlags(opts?: ChromeColorOptions): { trueColor: boolean; noColor: boolean } {
  const noColor = opts?.noColor ?? Boolean(process.env.NO_COLOR);
  if (noColor) return { trueColor: false, noColor: true };
  const trueColor = opts?.trueColor ?? Boolean(getCapabilities().trueColor);
  return { trueColor, noColor: false };
}

function fgRgb(rgb: readonly [number, number, number], text: string): string {
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[39m`;
}

/** The violet -> mint gradient at `t` in `[0, 1]`. */
function gradientRgb(t: number): [number, number, number] {
  const at = (i: 0 | 1 | 2) => Math.round(GRAD_START[i] + (GRAD_END[i] - GRAD_START[i]) * t);
  return [at(0), at(1), at(2)];
}

/** Status bullet: warm amber ●/◐, mint ✓, coral ✗, or dim ·. */
export function statusBullet(kind: "running" | "done" | "error" | "info", opts?: ChromeColorOptions): string {
  const { trueColor, noColor } = colorFlags(opts);
  const glyph = kind === "running" ? "◐" : kind === "done" ? "●" : kind === "error" ? "✗" : "✓";
  if (noColor) return glyph;
  if (trueColor) {
    if (kind === "running" || kind === "done") return fgRgb(AMBER_RGB, glyph);
    if (kind === "error") return fgRgb(CORAL_RGB, glyph);
    return fgRgb(MINT_RGB, glyph);
  }
  if (kind === "running" || kind === "done") return `\x1b[33m${glyph}\x1b[39m`;
  if (kind === "error") return `\x1b[31m${glyph}\x1b[39m`;
  return `\x1b[32m${glyph}\x1b[39m`;
}

/**
 * Renders a smooth purple -> mint progress bar (`━━━━━━━━━━━━`).
 * `pct` is clamped to `[0, 1]`. Degrades cleanly on 16-color and NO_COLOR terminals.
 */
export function renderGradientBar(pct: number, width = 18, opts?: ChromeColorOptions): string {
  const w = Math.max(4, Math.floor(width));
  const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(1, pct)) : 0;
  const filled = Math.round(clamped * w);
  const { trueColor, noColor } = colorFlags(opts);
  if (noColor) {
    return `${"=".repeat(filled)}${"-".repeat(w - filled)}`;
  }
  if (!trueColor) {
    const fillStr = filled > 0 ? `\x1b[36m${"━".repeat(filled)}\x1b[39m` : "";
    const restStr = filled < w ? `\x1b[90m${"━".repeat(w - filled)}\x1b[39m` : "";
    return `${fillStr}${restStr}`;
  }
  let out = "";
  for (let i = 0; i < filled; i++) {
    const t = w > 1 ? i / (w - 1) : 1;
    const [r, g, b] = gradientRgb(t);
    out += `\x1b[38;2;${r};${g};${b}m━`;
  }
  if (filled > 0) out += "\x1b[39m";
  if (filled < w) {
    out += fgRgb(TRACK_RGB, "━".repeat(w - filled));
  }
  return out;
}

/** Frames of a dot gliding back and forth over `cells` columns (`··•●•··`), each frame the same width. */
export function pulseFrames(cells = 7, opts?: ChromeColorOptions): string[] {
  const { trueColor, noColor } = colorFlags(opts);
  const last = cells - 1;
  return Array.from({ length: last * 2 }, (_, step) => {
    const head = step <= last ? step : last * 2 - step;
    return Array.from({ length: cells }, (_, i) => {
      const distance = Math.abs(i - head);
      const glyph = distance === 0 ? "●" : distance === 1 ? "•" : "·";
      if (noColor) return glyph;
      if (distance > 1) return trueColor ? fgRgb(MUTED_RGB, glyph) : `\x1b[90m${glyph}\x1b[39m`;
      return trueColor ? fgRgb(gradientRgb(i / last), glyph) : `\x1b[36m${glyph}\x1b[39m`;
    }).join("");
  });
}

/** Formats a media/tool header line: `● Image: GPT Image · 2 files`. */
export function formatMediaHeader(
  title: string,
  meta: string,
  opts?: ChromeColorOptions & { maxWidth?: number; running?: boolean },
): string {
  const { trueColor, noColor } = colorFlags(opts);
  const bullet = statusBullet(opts?.running ? "running" : "done", opts);
  const titleStyled = noColor ? title : `\x1b[1m${title}\x1b[22m`;
  const metaStyled = !meta
    ? ""
    : noColor
      ? ` · ${meta}`
      : trueColor
        ? fgRgb(MUTED_RGB, ` · ${meta}`)
        : `\x1b[90m · ${meta}\x1b[39m`;
  const line = `${bullet} ${titleStyled}${metaStyled}`;
  return opts?.maxWidth && opts.maxWidth > 4 ? truncateToWidth(line, opts.maxWidth, "…") : line;
}

/** Formats a media progress row: `● images/mug.png  ━━━━━━━━━━━━━━━  done`. */
export function formatMediaProgress(
  label: string,
  pct: number,
  statusText: string,
  opts?: ChromeColorOptions & { maxWidth?: number; barWidth?: number; running?: boolean },
): string {
  const { trueColor, noColor } = colorFlags(opts);
  const bullet = statusBullet(opts?.running ? "running" : "done", opts);
  const barW = opts?.barWidth ?? 18;
  const bar = renderGradientBar(pct, barW, opts);
  const suffix = statusText
    ? noColor
      ? `  ${statusText}`
      : trueColor
        ? fgRgb(MUTED_RGB, `  ${statusText}`)
        : `\x1b[90m  ${statusText}\x1b[39m`
    : "";
  const maxLabelW = opts?.maxWidth ? Math.max(8, opts.maxWidth - barW - visibleWidth(suffix) - 6) : 48;
  const cleanLabel = truncateToWidth(label, maxLabelW, "…").replace(/\x1b\[0m/g, "");
  const labelStyled = noColor ? cleanLabel : trueColor ? fgRgb(MUTED_RGB, cleanLabel) : `\x1b[90m${cleanLabel}\x1b[39m`;
  const line = `${bullet} ${labelStyled}  ${bar}${suffix}`;
  return opts?.maxWidth && opts.maxWidth > 4 ? truncateToWidth(line, opts.maxWidth, "…") : line;
}

// Strips background SGR codes (40-47, 48;..., 100-107) while preserving foreground/bold styles and OSC 133 prompt markers.
const BG_SGR_RE = /\x1b\[(?:48;2;\d+;\d+;\d+|48;5;\d+|4[0-7]|10[0-7])m/g;
const LEADING_OSC_RE = /^((?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+)/;

/**
 * Converts pi's full-width tinted user-message block into clean `› prompt` lines
 * with quiet breathing room and no heavy background bar. Preserves leading OSC 133 prompt-zone codes.
 */
export function formatUserPromptLines(lines: string[], opts?: ChromeColorOptions): string[] {
  const { trueColor, noColor } = colorFlags(opts);
  const chevron = noColor ? "› " : trueColor ? fgRgb(MUTED_RGB, "› ") : "\x1b[90m› \x1b[39m";
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const plain = stripTerminalSequences(raw).trim();
    if (plain === "" && out.length === 0) continue;
    const oscMatch = LEADING_OSC_RE.exec(raw);
    const leadingOsc = oscMatch ? oscMatch[1]! : "";
    const body = (oscMatch ? raw.slice(leadingOsc.length) : raw)
      .replace(BG_SGR_RE, "")
      .replace(/^ +/, "")
      .replace(/ +(\x1b\[0m)?$/, "");
    out.push(out.length === 0 ? `${leadingOsc}${chevron}${body}` : `${leadingOsc}  ${body}`);
  }
  while (out.length > 0 && stripTerminalSequences(out[out.length - 1]!).trim() === "") {
    out.pop();
  }
  return out;
}
