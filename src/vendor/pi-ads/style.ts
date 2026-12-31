// ALL rendering/styling for pi-ads lives in this one module (R6). Blade
// Runner 2049-leaning terminal aesthetic: box-drawing frame, a scanline-style
// glyph accent (░▒▓) in the header, theme-aware accent color pulled from
// pi's active theme so the frame matches whatever theme the user has picked.
//
// Every function here is pure (string in, string out) so it's testable
// without a real pi TUI: callers pass a `ThemeLike` (the real `Theme` class
// from @earendil-works/pi-coding-agent satisfies this structurally) and an
// explicit `columns` width instead of reading the terminal directly.
import { createHash } from "node:crypto";
import { truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";
import type { AdCreative } from "@freepi/shared";

/** Structural subset of pi's `Theme` class actually used for styling. */
export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

// ---------------------------------------------------------------------------
// Sanitizer — strips ANSI/OSC/control sequences from every creative text
// field before it's ever assembled into a widget line. Ad copy is untrusted
// input; nothing here may reach the terminal un-neutralized.
// ---------------------------------------------------------------------------

const OSC_RE = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g; // ESC ] ... (BEL | ST)
const CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g; // ESC [ ... final byte
const C1_RE = /[\x80-\x9f]/g; // 8-bit C1 control range (alternate ESC triggers)
const C0_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g; // C0 controls + DEL, excl. \t\r\n (handled separately)

export function sanitizeText(input: string): string {
  return input
    .replace(OSC_RE, "")
    .replace(CSI_RE, "")
    .replace(/\x1b/g, "") // any leftover ESC byte from an unrecognized sequence
    .replace(C1_RE, "")
    .replace(/[\t\r\n]+/g, " ")
    .replace(C0_RE, "")
    .trim();
}

// ---------------------------------------------------------------------------
// Layout primitives
// ---------------------------------------------------------------------------

/**
 * Fit `text` to exactly `width` terminal cells: truncate with "…" when too wide,
 * pad with spaces when too narrow — on the right normally, on the left for a
 * right-aligned row. Measures cells (CJK and emoji take two), not JS string
 * length, so a row never overflows the terminal. `text` is already sanitized,
 * so it carries no escape sequences.
 */
function fit(text: string, width: number, right = false): string {
  const clipped = truncateToWidth(text, Math.max(0, width), "…");
  const pad = " ".repeat(Math.max(0, width - visibleWidth(clipped)));
  return right ? pad + clipped : clipped + pad;
}

/**
 * OSC 8 hyperlink. Terminals that support OSC 8 render `text` as clickable;
 * terminals that don't simply ignore the invisible control bytes and show
 * `text` as-is. We deliberately make `text` the human CTA (which names the
 * destination, e.g. "get the skill @ slop.cash") rather than the raw click
 * URL: the click URL is a long, random `/c/<token>` tracking redirect that
 * looks untrustworthy in the terminal and suppresses the click (first paid-ad
 * feedback, 2026-08-18). Clickable where OSC 8 is supported; a clean,
 * legible destination where it is not.
 */
export function osc8(text: string, url: string, id?: string): string {
  const params = id ? `id=${id}` : "";
  return `\x1b]8;${params};${url}\x07${text}\x1b]8;;\x07`;
}

// ---------------------------------------------------------------------------
// Ad rendering
// ---------------------------------------------------------------------------

/** Theme colour of the whole card (text and frame) while the mouse is over it: pi's warning colour (yellow), owner's pick 2026-11-24. */
export const AD_HOVER_COLOR = "warning";

/** Framed ad card: box-drawing border, glyph accent header, theme-aware accent. `hovered` recolours the whole card in AD_HOVER_COLOR. */
export function renderAdCard(
  creative: AdCreative,
  clickUrl: string,
  theme: ThemeLike,
  columns: number,
  hovered = false,
): string[] {
  const headline = sanitizeText(creative.headline);
  const body = sanitizeText(creative.body);
  const cta = sanitizeText(creative.cta);
  const url = sanitizeText(clickUrl);

  // -6, not -4: pi's TUI draws widget lines behind a 1-2 column gutter, so a
  // line built to exactly `columns` wraps its closing border onto the next
  // row (witnessed live at 80/100/140 cols on 2026-08-15).
  const innerWidth = Math.max(20, columns - 6);
  const label = " Sponsored ";
  const top = `┌${label}${"─".repeat(Math.max(0, innerWidth + 2 - label.length))}┐`;
  const bottom = `└${"─".repeat(innerWidth + 2)}┘`;

  // A short hex digest of the (sanitized) click URL, not the click
  // token itself, so the id visible in the escape stream is stable for
  // hover-grouping without doubling as a second copy of the tracker.
  const linkId = createHash("sha256").update(url).digest("hex").slice(0, 12);

  const text_ = hovered ? AD_HOVER_COLOR : "accent";
  const border = hovered ? AD_HOVER_COLOR : "borderAccent";
  const row = (text: string, opts?: { bold?: boolean; right?: boolean }): string => {
    const plain = fit(text, innerWidth, opts?.right);
    // truncateToWidth wraps its "…" in SGR resets; the text itself is sanitized (no escapes), so drop them and let one colour cover the row.
    let styled = theme.fg(text_, plain.replaceAll("\x1b[0m", ""));
    if (opts?.bold) styled = theme.bold(styled);
    const side = theme.fg(border, "│");
    return `${side} ${styled} ${side}`;
  };

  // R1/R2: every row — including both borders — carries the same OSC 8
  // link and id, so a terminal that groups by id treats the whole card as
  // one clickable link, not just the CTA row. The CTA row is right-aligned
  // (layout 2): house-ad art that prefixes headline/body with `░ ` still
  // lines up, and the CTA sits at the bottom-right where a pointer aims.
  const lines = [
    theme.fg(border, osc8(top, url, linkId)),
    osc8(row(headline, { bold: true }), url, linkId),
    osc8(row(body), url, linkId),
    // House ads that draw 3-row logo art (headline/body prefixed `░ `, art continued on the CTA row) keep the CTA left-aligned.
    osc8(row(`▸ ${cta}`, { right: !headline.startsWith("░") }), url, linkId),
    theme.fg(border, osc8(bottom, url, linkId)),
  ];
  return lines;
}

/** Below adMinColumns: one plain line, no frame. Still an OSC 8 link (degrades to plain text). */
export function renderPlainAdLine(
  creative: AdCreative,
  clickUrl: string,
  theme: ThemeLike,
  columns: number,
): string {
  const headline = sanitizeText(creative.headline);
  const cta = sanitizeText(creative.cta);
  const url = sanitizeText(clickUrl);
  // Same as the card — the CTA carries the destination; the raw tracker
  // URL is the OSC-8 target only, never visible text.
  const plain = truncateToWidth(`AD ▚ ${headline} — ${cta}`, Math.max(0, columns - 2), "…");
  return theme.fg("dim", osc8(plain, url));
}

/** Narrowest render width the framed card fits: 20 inner + 4 frame + 1 margin column. */
const CARD_MIN_COLUMNS = 25;

/**
 * How long the hover highlight may outlive the last mouse-motion event.
 * pi-tui dispatches "move" events only while the pointer is inside the
 * component — it has no pointer-leave event, no pointer-position query, and
 * extension input listeners never see mouse data (the TUI consumes every SGR
 * sequence first) — so the only way to revert the highlight when the pointer
 * leaves is a timer refreshed on each move. A pointer parked motionless on the
 * card loses its highlight after this interval (it comes back on the next
 * twitch); that is the closest "revert on leave" pi-tui's API allows. Inside
 * tmux/screen/zellij the TUI enables button-motion only (mode 1002), so no
 * hover events arrive there at all — the card simply never highlights.
 */
export const AD_HOVER_TTL_MS = 800;

/**
 * pi widget factory for an ad. pi calls `render(width)` with the live terminal
 * width on every paint, so the card (or the below-`adMinColumns` plain line)
 * is re-laid-out after a resize instead of keeping the width it had at fetch
 * time. Lines get one leading space, the same one-column margin pi gives a
 * string[] widget; the card is already built 2 columns narrower than `width`.
 * Only "move" mouse events are claimed — presses, clicks, drags and wheel
 * events fall through so the card's OSC 8 link and text selection keep
 * working exactly as before.
 */
export function adWidget(creative: AdCreative, clickUrl: string, adMinColumns: number, onPainted?: () => void) {
  let painted = false;
  return (tui: { requestRender?: () => void } | undefined, theme: ThemeLike) => {
    let hovered = false;
    // Whether the last render drew the framed card; the one-line fallback has
    // no highlight, so hover events there must not set state or repaint.
    let cardShown = false;
    let unhoverTimer: ReturnType<typeof setTimeout> | undefined;
    const armUnhover = () => {
      if (unhoverTimer) clearTimeout(unhoverTimer);
      unhoverTimer = setTimeout(() => {
        unhoverTimer = undefined;
        if (!hovered) return;
        hovered = false;
        tui?.requestRender?.();
      }, AD_HOVER_TTL_MS);
      unhoverTimer.unref?.();
    };
    return {
      // A line wider than `width` makes pi's renderer throw, so never draw the
      // card where it cannot fit (even if AD_MIN_COLUMNS is set low), and draw
      // nothing at all when there is no column to draw in.
      render: (width: number): string[] => {
        cardShown = width >= Math.max(adMinColumns, CARD_MIN_COLUMNS);
        if (width < 1) return [];
        // First non-empty paint: only now has the ad actually been shown (#1931). At 1-2
        // columns the plain line has no visible room (`columns - 2`), so nothing was shown.
        if (!painted && width >= 3) {
          painted = true;
          onPainted?.();
        }
        return (cardShown
          ? renderAdCard(creative, clickUrl, theme, width, hovered)
          : [renderPlainAdLine(creative, clickUrl, theme, width)]
        ).map((line) => ` ${line}`);
      },
      handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        // A left press starts a click or a text-selection drag: drop the hover
        // colour so the card looks normal under pi-tui's inverse selection, and
        // repaint — but return undefined so the press falls through unchanged.
        if (event.type === "press" && event.button === "left") {
          if (unhoverTimer) {
            clearTimeout(unhoverTimer);
            unhoverTimer = undefined;
          }
          if (hovered) {
            hovered = false;
            tui?.requestRender?.();
          }
          return undefined;
        }
        if (event.type !== "move" || !cardShown) return undefined;
        armUnhover();
        if (hovered) return { handled: true };
        hovered = true;
        return { handled: true, render: true };
      },
      invalidate() {},
      dispose() {
        if (unhoverTimer) {
          clearTimeout(unhoverTimer);
          unhoverTimer = undefined;
        }
      },
    };
  };
}

// ---------------------------------------------------------------------------
// Meter / error line
// ---------------------------------------------------------------------------

export function renderErrorLine(message: string, theme: ThemeLike): string {
  return theme.fg("error", message);
}

/** Warning-colored (not error) meter line, e.g. a low-credit or slow-lane nudge. */
export function renderWarningLine(message: string, theme: ThemeLike): string {
  return theme.fg("warning", message);
}
