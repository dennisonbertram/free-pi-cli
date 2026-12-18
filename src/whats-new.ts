// "What's new" on startup and before updating.
// - Post-update: shows a framed rollup of highlights since the last-seen
//   version once, then advances last-seen-version.
// - Pre-update (when a newer CLI is available on /client-version): shows a
//   framed card of what's new in the newer release(s) even before the user
//   updates, so they can decide to update & launch now or continue immediately.
// Best-effort by construction — any file I/O error never throws or blocks launch.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareVersions, type ChangelogEntry } from "@freepi/shared";
import { Text } from "@earendil-works/pi-tui";
import { getLastSeenUpdateOfferPath, getLastSeenVersionPath } from "./paths";
import { highlightsFor, whatsNewSince } from "./changelog";

const DEFAULT_CARD_WIDTH = 72;
const MIN_CARD_WIDTH = 36;
const MAX_CARD_WIDTH = 84;

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";
const BRIGHT_WHITE = "\x1b[97m";

export interface WhatsNewCardOptions {
  title: string;
  subtitle?: string;
  entries: readonly ChangelogEntry[];
  footer?: string;
  /** Terminal width in columns; defaults to stdout columns or 72. */
  width?: number;
  /** Wrap borders/headings in ANSI color codes. Defaults to false (plain text). */
  color?: boolean;
}

/** Width-independent data for a What's New card so TUI widgets can re-layout on terminal resize. */
export type WhatsNewCardSpec = Omit<WhatsNewCardOptions, "width" | "color">;

/** Word-wraps a single line to at most `maxWidth` visible characters, hard-breaking overlong tokens. */
function wrapLine(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [text];
  const words = text.trim().split(/\s+/);
  if (words.length === 0 || (words.length === 1 && words[0] === "")) return [""];
  const lines: string[] = [];
  let current = "";
  const pushWord = (word: string) => {
    if (word.length <= maxWidth) {
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxWidth) {
        current += ` ${word}`;
      } else {
        lines.push(current);
        current = word;
      }
      return;
    }
    if (current) {
      lines.push(current);
      current = "";
    }
    for (let i = 0; i < word.length; i += maxWidth) {
      const chunk = word.slice(i, i + maxWidth);
      if (i + maxWidth < word.length) lines.push(chunk);
      else current = chunk;
    }
  };
  for (const word of words) pushWord(word);
  if (current) lines.push(current);
  return lines;
}

/**
 * Formats one or more release entries into a crisp Unicode-framed card.
 * Plain text by default (safe for TUI widgets and tests); pass `color: true`
 * for pre-TUI terminal output.
 */
export function formatWhatsNewCard(opts: WhatsNewCardOptions): string {
  const rawWidth = opts.width ?? (typeof process.stdout?.columns === "number" ? process.stdout.columns - 2 : DEFAULT_CARD_WIDTH);
  const minWidth = Math.min(MIN_CARD_WIDTH, Math.max(16, rawWidth));
  const boxWidth = Math.max(minWidth, Math.min(MAX_CARD_WIDTH, rawWidth));
  const inner = Math.max(8, boxWidth - 4); // "│ " + content + " │"

  const c = (code: string, text: string) => (opts.color ? `${code}${text}${RESET}` : text);
  const border = (text: string) => c(CYAN, text);

  const maxTitleText = Math.max(1, boxWidth - 6); // "╭─" + " " + title + " " + "─╮"
  const safeTitle =
    opts.title.length > maxTitleText
      ? maxTitleText <= 1
        ? opts.title.slice(0, maxTitleText)
        : `${opts.title.slice(0, maxTitleText - 1)}…`
      : opts.title;
  const titleLabel = ` ${safeTitle} `;
  const topFill = Math.max(1, boxWidth - 2 - titleLabel.length - 1);
  const top = `${border("╭─")}${c(BOLD + BRIGHT_WHITE, titleLabel)}${border("─".repeat(topFill) + "╮")}`;
  const bottom = border(`╰${"─".repeat(boxWidth - 2)}╯`);

  const row = (plain: string, styled?: string) => {
    const pad = Math.max(0, inner - plain.length);
    return `${border("│")} ${styled ?? plain}${" ".repeat(pad)} ${border("│")}`;
  };

  const lines: string[] = [top];

  if (opts.subtitle) {
    for (const seg of wrapLine(opts.subtitle, inner)) {
      lines.push(row(seg, c(DIM, seg)));
    }
  }

  const multiVersion = opts.entries.length > 1;
  opts.entries.forEach((entry, idx) => {
    if (multiVersion) {
      if (idx > 0 || opts.subtitle) lines.push(row(""));
      const hdr = `v${entry.version}`;
      lines.push(row(hdr, c(BOLD + CYAN, hdr)));
    } else if (opts.subtitle) {
      lines.push(row(""));
    }
    for (const h of entry.highlights) {
      const wrapped = wrapLine(h, Math.max(12, inner - 2));
      wrapped.forEach((seg, i) => {
        const prefix = i === 0 ? "• " : "  ";
        const plain = `${prefix}${seg}`;
        const styled = i === 0 ? `${c(CYAN, "•")} ${c(BRIGHT_WHITE, seg)}` : `  ${c(BRIGHT_WHITE, seg)}`;
        lines.push(row(plain, styled));
      });
    }
  });

  if (opts.footer) {
    lines.push(row(""));
    for (const seg of wrapLine(opts.footer, inner)) {
      lines.push(row(seg, c(DIM, seg)));
    }
  }

  lines.push(bottom);
  return lines.join("\n");
}

/**
 * Returns the what's-new card to show after an upgrade, or undefined when
 * nothing should show. Rules:
 *   - first run (no marker) → seed the marker, show nothing (a new user gets
 *     the onboarding intro, not a "what's new");
 *   - marker older than cliVersion (an update) with recorded highlights → roll
 *     up highlights from lastSeen..cliVersion (up to 3 versions / 8 bullets),
 *     show once, advance the marker;
 *   - otherwise (same version, downgrade, or no highlights for cliVersion) →
 *     show nothing.
 * The marker is always advanced to cliVersion.
 */
/**
 * Responsive TUI component for a What's New card: re-formats the box to the
 * live terminal `width` on every render so resizing never wraps or shatters
 * box borders. Falls back to `Text` if given a legacy pre-formatted string.
 */
export function createWhatsNewCardComponent(
  specOrText: WhatsNewCardSpec | string,
  theme: { fg(color: string, text: string): string },
): { render(width: number): string[]; invalidate(): void } {
  if (typeof specOrText === "string") {
    const clean = specOrText.replace(/^\n+|\n+$/g, "");
    const text = new Text(theme.fg("accent", clean), 1, 0);
    return {
      render: (width: number) => text.render(width),
      invalidate: () => text.invalidate(),
    };
  }
  let cachedWidth = -1;
  let cachedLines: string[] = [];
  return {
    render(width: number): string[] {
      if (width === cachedWidth) return cachedLines;
      const cardWidth = Math.max(16, width - 2);
      const rendered = formatWhatsNewCard({ ...specOrText, width: cardWidth, color: false });
      cachedWidth = width;
      cachedLines = rendered.split("\n").map((line) => ` ${theme.fg("accent", line)}`);
      return cachedLines;
    },
    invalidate(): void {
      cachedWidth = -1;
      cachedLines = [];
    },
  };
}

/**
 * Returns the structured what's-new card spec to show after an upgrade, or
 * undefined when nothing should show. Advances the last-seen-version marker.
 */
export function maybeWhatsNewSpec(cliVersion: string, agentDir?: string): WhatsNewCardSpec | undefined {
  try {
    const path = getLastSeenVersionPath(agentDir);
    const lastSeen = existsSync(path) ? readFileSync(path, "utf-8").trim() : undefined;
    writeMarker(path, cliVersion); // always advance the marker to the running version

    if (lastSeen === undefined) return undefined; // first run: seeded, nothing to announce
    if (compareVersions(lastSeen, cliVersion) !== -1) return undefined; // not an upgrade

    const currentHighlights = highlightsFor(cliVersion);
    if (!currentHighlights || currentHighlights.length === 0) return undefined;

    const entries = whatsNewSince(lastSeen, cliVersion, undefined, { maxVersions: 3, maxBullets: 8 });
    if (entries.length === 0) return undefined;

    const title =
      entries.length > 1
        ? `What's new in Freepi ${cliVersion} (since ${lastSeen})`
        : `What's new in Freepi ${cliVersion}`;

    return {
      title,
      entries,
      footer: "Press Esc to dismiss · /whats-new anytime",
    };
  } catch {
    return undefined;
  }
}

export function maybeWhatsNew(cliVersion: string, agentDir?: string): string | undefined {
  const spec = maybeWhatsNewSpec(cliVersion, agentDir);
  return spec ? formatWhatsNewCard(spec) : undefined;
}

/**
 * Returns release highlights strictly newer than `cliVersion` up to `latest`
 * from the server's `/client-version` `whats_new` payload.
 */
export function whatsNewForUpdate(
  cliVersion: string,
  latest: string | undefined,
  serverWhatsNew: readonly ChangelogEntry[] | undefined,
): ChangelogEntry[] {
  if (!latest || !serverWhatsNew || serverWhatsNew.length === 0) return [];
  return whatsNewSince(cliVersion, latest, serverWhatsNew, { maxVersions: 3, maxBullets: 6 });
}

/**
 * True when we have not yet shown the pre-update "What's new" offer for
 * `latest`. Best-effort: returns true on missing file, false on error.
 */
export function shouldOfferUpdateWhatsNew(latest: string, agentDir?: string): boolean {
  try {
    const path = getLastSeenUpdateOfferPath(agentDir);
    if (!existsSync(path)) return true;
    const seen = readFileSync(path, "utf-8").trim();
    if (!seen) return true;
    return compareVersions(seen, latest) === -1;
  } catch {
    return false;
  }
}

/** Records that the user was shown the pre-update "What's new" offer for `latest`. */
export function markUpdateWhatsNewSeen(latest: string, agentDir?: string): void {
  try {
    writeMarker(getLastSeenUpdateOfferPath(agentDir), latest);
  } catch {}
}

function writeMarker(path: string, version: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, version, "utf-8");
}
