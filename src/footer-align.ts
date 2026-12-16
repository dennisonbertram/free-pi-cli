// pi renders the footer as [cwd, stats, one joined line of extension statuses]. free-pi shows one
// line, like Devin's: the active model and the folder on the left, then the context meter (only once
// it is half full) and the credits statuses right-aligned, joined by " · ". pi's stats line (token
// counts, model id) is dropped, but its thinking mode is kept: it shows dim after the model, bare, the way Codex shows
// the reasoning effort, because pi lets you cycle levels (shift+tab) and nothing else on screen says which one is
// running. pi assigns `mode.footer` once, in its constructor, so
// we wrap that instance's render() and rebuild the lines after pi draws them. Wrapping keeps pi's own
// re-render and subscription behavior untouched. The empty-input placeholder uses the same wrapping on the editor.
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const MIN_GAP = 2;
const MIN_CWD = 8; // below this the cwd is unreadable; put the status on its own line instead
const MIN_FOLDER = 16; // next to the model, a folder cut shorter than this is dropped
const CREDITS_STATUS_KEY = "freepi-credits"; // pi-ads METER_STATUS_KEY
const CONTEXT_SHOWN_AT = 50; // percent; below this the context meter is noise
const LEADING_SGR = /^(?:\x1b\[[0-9;]*m)+/;
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;

export interface FooterInfo {
  /** The active model's short display name ("DeepSeek V4 Flash"). */
  model?: string;
  /** The active model is free: the name gets the fire and a "free" tag. */
  free?: boolean;
  /** A tag shown dim after the model name instead of the free tag ("your OpenRouter key" on a model on the user's key). */
  tag?: string;
  /** The active thinking mode ("high", "off"); shown dim and bare after the model, e.g. "Particle · high". */
  thinking?: string;
  /** Context window used, in percent (pi's getContextUsage); null or undefined when unknown. */
  contextPercent?: number | null;
  /** Extension statuses in pi's order. When absent, pi's own joined status line is used. */
  statuses?: string[];
}

/** "DeepSeek V4.1 Flash Ultrafast 🔥🔥🔥 · ~105x usage" -> "DeepSeek V4.1 Flash Ultrafast". */
export function shortModelName(pickerName: string | undefined): string | undefined {
  const base = pickerName?.split(" · ")[0]!.replace(/\u{1F525}/gu, "").replace(/\s+/g, " ").trim();
  return base || undefined;
}

export function footerLines(lines: string[], width: number, info: FooterInfo = {}): string[] {
  // pi's renderer throws on a line wider than the terminal, so every line is cut to the width.
  return footerLinesRaw(lines, width, info).map((l) => (visibleWidth(l) > width ? truncateToWidth(l, Math.max(0, width), "\u2026") : l));
}

const tidyStatus = (s: string) => s.replace("credits left today", "credits left").replace(/([AP]M) [A-Z]{2,5}\b/, "$1");

const LEVEL_MAX = 16; // the longest today is "medium"/"minimal"; a longer word is junk, not a level
const ANSI = /\x1b\[[0-9;]*m/g;

/**
 * A thinking mode safe to draw: "high" stays, "  high " trims, "off" is a mode like any other, and anything that could break
 * the footer line (control codes, ansi, a second word, a whole sentence) drops to undefined so the footer says nothing rather
 * than something wrong or something that eats the line. pi owns the mode, but a provider can still hand us junk.
 */
export function thinkingTag(level: unknown): string | undefined {
  if (typeof level !== "string") return undefined;
  const clean = level.replace(ANSI, "").replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
  return clean && clean.length <= LEVEL_MAX && !/\s/.test(clean) ? clean : undefined;
}

function footerLinesRaw(lines: string[], width: number, info: FooterInfo): string[] {
  const cwd = lines[0] ?? "";
  // pi adds the statuses line only when an extension set one; pi joins statuses with a bare space, so join them here.
  const statuses = info.statuses ?? (lines.length >= 3 ? [lines[lines.length - 1]!] : []);
  const status = statuses.map((s) => s.trim()).filter(Boolean).map(tidyStatus).join(dim(" · "));
  const pct = info.contextPercent;
  const context = pct != null && pct >= CONTEXT_SHOWN_AT ? `${Math.round(pct)}% context` : "";
  const right = [context ? (pct! >= 80 ? context : dim(context)) : "", status].filter(Boolean).join(dim(" · "));
  const level = thinkingTag(info.thinking);
  // Bare, not "thinking high": the mode is a word like the model's own tags, and the footer line is short.
  const suffix = level ? dim(` · ${level}`) : "";
  // The mode rides with the model, never alone: with no model there is no session to have set one.
  const model = info.model
    ? (info.tag ? `${info.model}${dim(` · ${info.tag}`)}` : info.free ? `\u{1F525} ${info.model}${dim(" · free")}` : info.model) + suffix
    : "";
  const leftFull = model ? `${model}${cwd ? `  ${cwd}` : ""}` : cwd;
  if (!right) return [truncateToWidth(leftFull, Math.max(0, width), "...")];
  const rightW = visibleWidth(right);
  let left = leftFull;
  if (visibleWidth(left) + MIN_GAP + rightW > width) {
    const room = width - MIN_GAP - rightW;
    if (room < Math.max(MIN_CWD, visibleWidth(model))) return [leftFull, right];
    // A folder cut to a few letters ("/priv...") says nothing: with a model to show, drop the folder instead.
    if (model && room < visibleWidth(model) + MIN_GAP + MIN_FOLDER) left = model;
    else {
      // Keep the cwd's dim style on the ellipsis, as pi does.
      const style = LEADING_SGR.exec(cwd)?.[0] ?? "";
      left = truncateToWidth(leftFull, room, style ? `${style}...\x1b[0m` : "...");
    }
  }
  return [left + " ".repeat(Math.max(MIN_GAP, width - visibleWidth(left) - rightW)) + right];
}

type PiFooter = {
  render(w: number): string[];
  /** pi's cached per-entry stats; getContextUsage itself walks the whole branch, too slow for every redraw. */
  getSessionStats?(): { contextUsage?: { percent: number | null } };
  footerData?: { getExtensionStatuses?(): ReadonlyMap<string, string> };
};

/** `model`: the active model's picker name and thinking level, read on every draw so /model and shift+tab show at once. */
export function installFooterRightAlign(
  mode: object,
  model: () => { name?: string; free?: boolean; tag?: string; thinking?: string } = () => ({}),
): void {
  const footer = (mode as { footer: PiFooter }).footer;
  const render = footer.render.bind(footer);
  footer.render = (w: number) => {
    // A session torn down mid-draw (/new, /resume, a fork) must not take the whole footer with it: draw pi's
    // own lines, with no model on the left, until the next session sets one.
    let m: { name?: string; free?: boolean; tag?: string; thinking?: string } = {};
    try {
      m = model() ?? {};
    } catch {
      m = {};
    }
    let contextPercent: number | null | undefined;
    let statuses: string[] | undefined;
    try {
      contextPercent = footer.getSessionStats?.()?.contextUsage?.percent;
      const map = footer.footerData?.getExtensionStatuses?.();
      // Same order and cleanup as pi (by key). pi collapses runs of spaces, which runs the credits meter's
      // "resets 9 PM   0 premium credits" together; in that one status the gap separates columns, so show a dot.
      if (map)
        statuses = [...map.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, t]) => {
            const flat = t.replace(/[\r\n\t]/g, " ").trim();
            return k === CREDITS_STATUS_KEY ? flat.replace(/ {2,}/g, dim(" · ")) : flat.replace(/ +/g, " ");
          });
    } catch {
      // fall back to pi's own lines
    }
    return footerLines(render(w), w, { model: m.tag ? m.name : shortModelName(m.name), free: m.free, tag: m.tag, contextPercent, statuses });
  };
}

export const INPUT_PLACEHOLDER = 'Try "explain this repo" · /help for commands';
/** While a turn runs, Enter sends the text as a steering message (pi's streamingBehavior "steer"). */
export const STEER_PLACEHOLDER = "Type to steer while it works";

/**
 * pi's editor has no placeholder option. While the input is empty, show a dim hint after the
 * cursor on its first text row. `lines` are the editor's rendered rows: top border, text rows, bottom border.
 */
export function withPlaceholder(lines: string[], width: number, empty: boolean, hint: string = INPUT_PLACEHOLDER): string[] {
  if (!empty || lines.length < 3) return lines;
  // The text row is the cursor block plus plain-space padding; keep the cursor, replace the padding.
  const base = lines[1]!.replace(/ +$/, "");
  const room = Math.max(0, width - visibleWidth(base) - 1);
  return [lines[0]!, `${base} ${dim(truncateToWidth(hint, room, "…"))}`, ...lines.slice(2)];
}

export function installEditorPlaceholder(mode: object): void {
  const m = mode as { defaultEditor: { render(w: number): string[]; getText(): string }; session?: { isStreaming?: boolean } };
  const ed = m.defaultEditor;
  const render = ed.render.bind(ed);
  ed.render = (w: number) => withPlaceholder(render(w), w, ed.getText() === "", m.session?.isStreaming ? STEER_PLACEHOLDER : INPUT_PLACEHOLDER);
}

const OSC_PREFIX = /^(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))+/;
const isBlank = (line: string) => line.replace(OSC_PREFIX, "").replace(/\x1b\[[0-9;]*m/g, "").trim() === "";

/**
 * A user prompt's band without its blank top and bottom padding rows: pi already puts a blank line above it.
 * pi marks the first and last rows with terminal prompt-zone codes (OSC 133); those move to the new edge rows.
 */
export function trimBlankEdges(lines: string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && isBlank(lines[a]!)) a++;
  while (b > a && isBlank(lines[b - 1]!)) b--;
  if ((a === 0 && b === lines.length) || a === b) return lines;
  const start = OSC_PREFIX.exec(lines[0]!)?.[0] ?? "";
  const end = lines.length > 1 ? (OSC_PREFIX.exec(lines[lines.length - 1]!)?.[0] ?? "") : "";
  const out = lines.slice(a, b);
  if (b < lines.length) out[out.length - 1] = end + out[out.length - 1];
  // The prompt-start code goes first on its row: pi's prompt navigation looks for it at the start.
  if (a > 0) out[0] = start + out[0];
  return out;
}

/**
 * pi draws each user prompt as a band with an empty padded row above and below, on top of the blank spacer lines
 * around every message, so a prompt sits between two blank lines on each side. Drop the band's empty rows (one
 * blank line each side, like Devin). No supported hook exists for this; wrap the class's render once.
 */
export function installCompactUserMessages(cls: { prototype: object }): void {
  const proto = cls.prototype as { render(w: number): string[] };
  const render = proto.render;
  if ((render as { __freepiTrim?: boolean }).__freepiTrim) return;
  const wrapped = function (this: unknown, w: number): string[] {
    return trimBlankEdges(render.call(this, w));
  };
  (wrapped as { __freepiTrim?: boolean }).__freepiTrim = true;
  proto.render = wrapped;
}

/** Blank lines that push everything after the header to the bottom of a `rows`-high terminal. */
export function bottomPadding(headerHeight: number, otherHeight: number, rows: number): number {
  return Math.max(0, rows - headerHeight - otherHeight);
}

type Renderable = { render(w: number): string[] };

/**
 * pi draws top-down, so after the startup clear the header, ad box, input and status line sit at the
 * top. Pad below the header so they start at the bottom, like Claude Code. The padding shrinks as the
 * conversation grows, then is zero and everything scrolls normally. Call only on a TTY.
 */
export function installBottomPin(mode: object): void {
  const m = mode as unknown as Record<string, Renderable> & { documentContainer: { children: Renderable[] } };
  const render = m.headerContainer!.render.bind(m.headerContainer);
  let measuring = false;
  // The transcript is drawn right after the header in the same frame. Keep what pad() measured so that draw reuses it
  // instead of rendering a long transcript twice. Cleared in a microtask, so a stale copy can never reach a later frame.
  const stash = new Map<Renderable, { w: number; lines: string[] }>();
  const wrapped = new WeakSet<Renderable>();
  const measure = (c: Renderable, w: number): string[] => {
    if (!wrapped.has(c)) {
      wrapped.add(c);
      const draw = c.render.bind(c);
      c.render = (cw: number) => {
        const hit = stash.get(c); // kept until the microtask: a second draw in the same frame (fullscreen search) reuses it
        return hit && hit.w === cw ? hit.lines : draw(cw);
      };
    }
    const lines = c.render(w); // not yet stashed here: renders for real
    if (stash.size === 0) queueMicrotask(() => stash.clear());
    stash.set(c, { w, lines });
    return lines;
  };
  m.headerContainer!.render = (w: number) => {
    const lines = render(w);
    const rows = process.stdout.rows;
    if (!rows || measuring) return lines;
    measuring = true;
    try {
      return pad(lines, w, rows);
    } finally {
      measuring = false;
    }
  };
  const pad = (lines: string[], w: number, rows: number): string[] => {
    // Everything pi draws after the header, top to bottom.
    const below = [
      ...m.documentContainer.children.filter((c) => c !== m.headerContainer),
      ...["pendingMessagesContainer", "statusContainer", "widgetContainerAbove", "editorContainer", "widgetContainerBelow", "footerContainer"].map((k) => m[k]!),
    ];
    const docked = new Set(m.documentContainer.children);
    let other = 0;
    for (const c of below) {
      other += (docked.has(c) ? measure(c, w) : c.render(w)).length;
      if (lines.length + other >= rows) return lines; // already full: no padding needed
    }
    return [...lines, ...Array<string>(bottomPadding(lines.length, other, rows)).fill("")];
  };
}

const IMAGE_MARKS = ["\x1b_G", "\x1b]1337;File="]; // Kitty and iTerm2 image sequences (pi-tui isImageLine); never cut those.

/** Cuts any line wider than `width` (pi's renderer throws on one). Image lines pass through. */
export function clampLines(lines: string[], width: number): string[] {
  return lines.map((l) => (IMAGE_MARKS.some((m) => l.includes(m)) || visibleWidth(l) <= width ? l : truncateToWidth(l, Math.max(0, width), "")));
}

const CLAMP_CACHE_MAX = 20000;

/**
 * `clampLines` with a per-container memo of line -> clamped line. Transcript lines repeat unchanged every frame, so
 * each is measured once per width. The cache resets on a width change; past CLAMP_CACHE_MAX the oldest entries are dropped one at a time. Image lines are never cached.
 */
export function createLineClamp(max = CLAMP_CACHE_MAX, clampOne: (lines: string[], width: number) => string[] = clampLines): { clamp(lines: string[], width: number): string[]; size(): number } {
  const cache = new Map<string, string>();
  let cachedWidth = -1;
  return {
    clamp(lines, width) {
      if (width !== cachedWidth) {
        cache.clear();
        cachedWidth = width;
      }
      return lines.map((l) => {
        if (IMAGE_MARKS.some((m) => l.includes(m))) return l; // never cache image payloads
        let out = cache.get(l);
        if (out === undefined) {
          out = clampOne([l], width)[0]!;
          cache.set(l, out);
          // Drop the oldest-inserted entry past the cap, so a huge transcript keeps most of its cache.
          if (cache.size > max) cache.delete(cache.keys().next().value!);
        }
        return out;
      });
    },
    size: () => cache.size,
  };
}

/**
 * Guard for lines free-pi does not own. pi's renderer throws "Rendered line N exceeds terminal width" and
 * ends the session when a line is a column too wide (wide characters, emoji or tabs in tool or HTML output).
 * Wrapping the section containers' render keeps that to a cut line.
 */
export function installWidthGuard(mode: object): void {
  const m = mode as unknown as Record<string, Renderable | undefined>;
  for (const k of ["headerContainer", "loadedResourcesContainer", "chatContainer", "pendingMessagesContainer", "statusContainer", "widgetContainerAbove", "editorContainer", "widgetContainerBelow", "footerContainer"]) {
    const c = m[k];
    if (!c || (c.render as { clampsWidth?: boolean }).clampsWidth) continue; // the chat clamps each child once (retry-failed-line.ts)
    const render = c.render.bind(c);
    const { clamp } = createLineClamp();
    c.render = (w: number) => clamp(render(w), w);
  }
}

/** pi's "Model: flash" / "Default model: free-pi/flash" status after /model, reworded with the model's display name. */
export function modelStatusText(message: string, nameFor: (id: string) => string | undefined): string {
  // "Model: <id>" (the id may itself hold a slash); "Default model: <provider>/<id>".
  const hit = /^Model: (\S+)$/.exec(message) ?? /^(Default) model: [^/\s]+\/(\S+)$/.exec(message);
  if (!hit) return message;
  const id = hit[2] ?? hit[1]!;
  // Not a free-pi model (a model on the user's key): leave pi's line for the BYO notice that replaces it.
  const name = shortModelName(nameFor(id));
  if (!name) return message;
  return hit[2] === undefined ? `✓ Model set to ${name}` : `✓ Default model set to ${name}`;
}

export function installModelStatus(mode: object, nameFor: (id: string) => string | undefined): void {
  const m = mode as { showStatus?: (message: string) => void };
  if (typeof m.showStatus !== "function") return;
  const show = m.showStatus.bind(mode);
  m.showStatus = (message: string) => show(typeof message === "string" ? modelStatusText(message, nameFor) : message);
}
