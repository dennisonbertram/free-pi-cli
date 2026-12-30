// pi renders the footer as [cwd, stats, one joined line of extension statuses]. free-pi shows one
// line, like Devin's: the active model and the folder on the left, then the context meter (only once
// it is half full) and the credits statuses right-aligned, joined by " · ". pi's stats line (token
// counts, model id, "thinking off") is dropped. pi assigns `mode.footer` once, in its constructor, so
// we wrap that instance's render() and rebuild the lines after pi draws them. Wrapping keeps pi's own
// re-render and subscription behavior untouched. The empty-input placeholder uses the same wrapping on the editor.
import { homedir } from "node:os";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatUserPromptLines } from "./cli-chrome";
import { classifyFolder } from "./onboarding";

const MIN_GAP = 2;
const MIN_CWD = 8; // below this the cwd is unreadable; put the status on its own line instead
const MIN_FOLDER = 16; // next to the model, a folder cut shorter than this is dropped
const CREDITS_STATUS_KEY = "freepi-credits"; // pi-ads METER_STATUS_KEY
// Percent from which the context meter shows. It used to be 50, which on an 850k-token model hides
// the meter until ~425k tokens (and on 1M+ models even later): users hit "conversation is too long"
// with no warning. Show it from the first percent; 0/unknown stays hidden so a fresh session is clean.
const CONTEXT_SHOWN_AT = 1;
const LEADING_SGR = /^(?:\x1b\[[0-9;]*m)+/;
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;

export interface FooterInfo {
  /** The active model's short display name ("DeepSeek V4 Flash"). */
  model?: string;
  /** The active model is free: the name gets the fire and a "free" tag. */
  free?: boolean;
  /** A tag shown dim after the model name instead of the free tag ("your OpenRouter key" on a model on the user's key). */
  tag?: string;
  /** Active reasoning/thinking level ("off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"). */
  thinkingLevel?: string;
  /** Whether the active model supports reasoning/thinking. False renders "thinking: n/a". */
  supportsThinking?: boolean;
  /** Context window used, in percent (pi's getContextUsage); null or undefined when unknown. */
  contextPercent?: number | null;
  /** Extension statuses in pi's order. When absent, pi's own joined status line is used. */
  statuses?: string[];
}

/**
 * Formats the reasoning/thinking level as an explicit, non-colour-dependent label.
 * Models that do not support reasoning show "thinking: n/a" (or "think: n/a" when narrow).
 */
export function formatThinkingLabel(
  thinkingLevel: string | undefined,
  supportsThinking: boolean | undefined,
  compact = false,
): string | undefined {
  if (supportsThinking === false) {
    return compact ? "think: n/a" : "thinking: n/a";
  }
  if (thinkingLevel === undefined && supportsThinking === undefined) {
    return undefined;
  }
  const normalized = thinkingLevel?.trim().toLowerCase();
  const level = normalized || "off";
  return compact ? `think: ${level}` : `thinking: ${level}`;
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

function buildPrefix(
  modelBase: string,
  thinkingLevel: string | undefined,
  supportsThinking: boolean | undefined,
  compact: boolean,
): string {
  const think = formatThinkingLabel(thinkingLevel, supportsThinking, compact);
  if (!think) return modelBase;
  return modelBase ? `${modelBase}${dim(" · ")}${think}` : think;
}

function truncateWithCwdStyle(text: string, cwd: string, width: number): string {
  // Keep the cwd's dim style on the ellipsis, as pi does.
  const style = LEADING_SGR.exec(cwd)?.[0] ?? "";
  return truncateToWidth(text, width, style ? `${style}...\x1b[0m` : "...");
}

function fitLeftForBudget(
  modelBase: string,
  info: FooterInfo,
  cwd: string,
  budget: number,
  minFolder: number,
): string | undefined {
  const fullPrefix = buildPrefix(modelBase, info.thinkingLevel, info.supportsThinking, false);
  const fullLeft = fullPrefix ? `${fullPrefix}${cwd ? `  ${cwd}` : ""}` : cwd;
  if (visibleWidth(fullLeft) <= budget) return fullLeft;

  if (fullPrefix) {
    // A folder cut to a few letters ("/priv...") says nothing: drop it below minFolder so model + thinking stay intact.
    if (cwd && budget >= visibleWidth(fullPrefix) + MIN_GAP + minFolder) {
      return truncateWithCwdStyle(fullLeft, cwd, budget);
    }
    if (budget >= Math.max(MIN_CWD, visibleWidth(fullPrefix))) return fullPrefix;
    const compactPrefix = buildPrefix(modelBase, info.thinkingLevel, info.supportsThinking, true);
    if (compactPrefix !== fullPrefix && budget >= Math.max(MIN_CWD, visibleWidth(compactPrefix))) {
      return compactPrefix;
    }
    return undefined;
  }

  if (budget >= MIN_CWD) return truncateWithCwdStyle(cwd, cwd, budget);
  return undefined;
}

function fitStandaloneLeft(modelBase: string, info: FooterInfo, cwd: string, width: number): string {
  const fitted = fitLeftForBudget(modelBase, info, cwd, width, MIN_FOLDER);
  if (fitted !== undefined) return fitted;

  const fullPrefix = buildPrefix(modelBase, info.thinkingLevel, info.supportsThinking, false);
  if (cwd && fullPrefix && width >= visibleWidth(fullPrefix) + MIN_GAP + MIN_CWD) {
    return truncateWithCwdStyle(`${fullPrefix}  ${cwd}`, cwd, width);
  }
  if (fullPrefix && visibleWidth(fullPrefix) <= width) return fullPrefix;

  const compactPrefix = buildPrefix(modelBase, info.thinkingLevel, info.supportsThinking, true);
  if (compactPrefix && visibleWidth(compactPrefix) <= width) return compactPrefix;

  const compactThink = formatThinkingLabel(info.thinkingLevel, info.supportsThinking, true);
  if (compactThink) {
    const thinkW = visibleWidth(compactThink);
    const sepW = 3; // " · "
    if (modelBase && width >= thinkW + sepW + 3) {
      return `${truncateToWidth(modelBase, width - sepW - thinkW, "\u2026")}${dim(" · ")}${compactThink}`;
    }
    if (width >= thinkW) return compactThink;
    return truncateToWidth(compactPrefix || cwd, Math.max(0, width), "\u2026");
  }

  const fallback = fullPrefix ? `${fullPrefix}${cwd ? `  ${cwd}` : ""}` : cwd;
  return truncateToWidth(fallback, Math.max(0, width), "...");
}

function footerLinesRaw(lines: string[], width: number, info: FooterInfo): string[] {
  const cwd = lines[0] ?? "";
  // pi adds the statuses line only when an extension set one; pi joins statuses with a bare space, so join them here.
  const statuses = info.statuses ?? (lines.length >= 3 ? [lines[lines.length - 1]!] : []);
  const status = statuses.map((s) => s.trim()).filter(Boolean).map(tidyStatus).join(dim(" · "));
  const pct = info.contextPercent;
  const context = pct != null && pct >= CONTEXT_SHOWN_AT ? `${Math.round(pct)}% context` : "";
  const right = [context ? (pct! >= 80 ? context : dim(context)) : "", status].filter(Boolean).join(dim(" · "));
  const modelBase = info.model
    ? info.tag
      ? `${info.model}${dim(` · ${info.tag}`)}`
      : info.free
        ? `\u{1F525} ${info.model}${dim(" · free")}`
        : info.model
    : "";

  if (!right) return [fitStandaloneLeft(modelBase, info, cwd, width)];

  const rightW = visibleWidth(right);
  const left = fitLeftForBudget(modelBase, info, cwd, width - MIN_GAP - rightW, MIN_FOLDER);
  if (left === undefined) return [fitStandaloneLeft(modelBase, info, cwd, width), right];
  return [left + " ".repeat(Math.max(MIN_GAP, width - visibleWidth(left) - rightW)) + right];
}

type FooterModelInfo = {
  name?: string;
  free?: boolean;
  tag?: string;
  thinkingLevel?: string;
  supportsThinking?: boolean;
};

type FooterSessionLike = {
  thinkingLevel?: string;
  supportsThinking?: () => boolean;
  model?: { reasoning?: boolean };
};

type PiFooter = {
  render(w: number): string[];
  /** pi's cached per-entry stats; getContextUsage itself walks the whole branch, too slow for every redraw. */
  getSessionStats?(): { contextUsage?: { percent: number | null } };
  footerData?: { getExtensionStatuses?(): ReadonlyMap<string, string> };
  session?: FooterSessionLike;
};

/** `model`: the active model's picker name (and optional reasoning state), read on every draw so /model and /thinking switches show at once. */
export function installFooterRightAlign(mode: object, model: () => FooterModelInfo = () => ({})): void {
  const footer = (mode as { footer: PiFooter }).footer;
  const render = footer.render.bind(footer);
  footer.render = (w: number) => {
    const m = model();
    const session = footer.session ?? (mode as { session?: FooterSessionLike }).session;
    const supportsThinking =
      m.supportsThinking ??
      (typeof session?.supportsThinking === "function"
        ? session.supportsThinking()
        : session?.model?.reasoning !== undefined
          ? Boolean(session.model.reasoning)
          : undefined);
    const thinkingLevel = m.thinkingLevel ?? session?.thinkingLevel;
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
    return footerLines(render(w), w, {
      model: m.tag ? m.name : shortModelName(m.name),
      free: m.free,
      tag: m.tag,
      thinkingLevel,
      supportsThinking,
      contextPercent,
      statuses,
    });
  };
}

export const INPUT_PLACEHOLDER = 'Try "explain this repo" · /help for commands';
export const INPUT_PLACEHOLDER_EMPTY = 'Try "build a small web app" · /help for commands';
export const INPUT_PLACEHOLDER_GENERAL = 'Try "check disk & memory" or "start a new project" · /help for commands';
/** While a turn runs, Enter sends the text as a steering message (pi's streamingBehavior "steer"). */
export const STEER_PLACEHOLDER = "Type to steer while it works";

/** Empty-input hint tailored to the launch folder (project, empty, or home/general). */
export function inputPlaceholderForFolder(cwd: string = process.cwd(), home: string = homedir()): string {
  switch (classifyFolder(cwd, home)) {
    case "project":
      return INPUT_PLACEHOLDER;
    case "empty":
      return INPUT_PLACEHOLDER_EMPTY;
    case "general":
      return INPUT_PLACEHOLDER_GENERAL;
  }
}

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

export function installEditorPlaceholder(mode: object, placeholder: string = INPUT_PLACEHOLDER): void {
  const m = mode as { defaultEditor: { render(w: number): string[]; getText(): string }; session?: { isStreaming?: boolean } };
  const ed = m.defaultEditor;
  const render = ed.render.bind(ed);
  ed.render = (w: number) => withPlaceholder(render(w), w, ed.getText() === "", m.session?.isStreaming ? STEER_PLACEHOLDER : placeholder);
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
    return formatUserPromptLines(trimBlankEdges(render.call(this, w)));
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
  // Every container measured by pad() is drawn right after the header in the same frame. Keep what pad()
  // measured so that draw reuses it instead of rendering twice. Cleared in a microtask, so a stale copy can never reach a later frame.
  const stash = new Map<Renderable, { w: number; lines: string[] }>();
  const wrapped = new WeakSet<Renderable>();
  const measure = (c: Renderable, w: number): string[] => {
    if (!wrapped.has(c)) {
      wrapped.add(c);
      const draw = c.render.bind(c);
      c.render = (cw: number) => {
        const hit = stash.get(c); // kept until the microtask: a second draw in the same frame (dock / fullscreen search) reuses it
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
      ...["pendingMessagesContainer", "statusContainer", "widgetContainerAbove", "editorContainer", "widgetContainerBelow", "footerContainer"].map((k) => m[k]),
    ];
    let other = 0;
    for (const c of below) {
      if (!c) continue;
      other += measure(c, w).length;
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
 *
 * Idempotent: already-wrapped containers carry `clampsWidth` and are skipped, and each call re-scans the
 * mode for `*Container` fields, so containers pi creates after install (fullscreen roots, future layout
 * containers) are picked up by the next call. The known list includes the fullscreen `documentContainer`
 * and the viewport `fullscreenLayoutRoot`, which used to rely only on their children being guarded.
 */
export function installWidthGuard(mode: object): void {
  const m = mode as unknown as Record<string, Renderable | undefined>;
  const keys = new Set([
    "documentContainer",
    "fullscreenLayoutRoot",
    "headerContainer",
    "loadedResourcesContainer",
    "chatContainer",
    "pendingMessagesContainer",
    "statusContainer",
    "widgetContainerAbove",
    "editorContainer",
    "widgetContainerBelow",
    "footerContainer",
  ]);
  for (const k of Object.keys(m)) if (k.endsWith("Container")) keys.add(k);
  for (const k of keys) {
    const c = m[k];
    if (!c || typeof c.render !== "function") continue;
    if ((c.render as { clampsWidth?: boolean }).clampsWidth) continue; // already guarded; the chat clamps each child once (retry-failed-line.ts)
    const render = c.render.bind(c);
    const { clamp } = createLineClamp();
    const clamped = (w: number) => clamp(render(w), w);
    (clamped as { clampsWidth?: boolean }).clampsWidth = true;
    c.render = clamped;
  }
}

/** pi's "Model: flash" / "Default model: free-pi/flash" status after /model, reworded with the model's display name. */
export function modelStatusText(
  message: string,
  nameFor: (id: string) => string | undefined,
  opts?: { hasHistory?: boolean },
): string {
  // "Model: <id>" (the id may itself hold a slash); "Default model: <provider>/<id>".
  const hit = /^Model: (\S+)$/.exec(message) ?? /^(Default) model: [^/\s]+\/(\S+)$/.exec(message);
  if (!hit) return message;
  const id = hit[2] ?? hit[1]!;
  // Not a free-pi model (a model on the user's key): leave pi's line for the BYO notice that replaces it.
  const name = shortModelName(nameFor(id));
  if (!name) return message;
  const base = hit[2] === undefined ? `✓ Model set to ${name}` : `✓ Default model set to ${name}`;
  return opts?.hasHistory
    ? `${base} · switching models reloads the prompt cache on your next message (/new starts fresh)`
    : base;
}

export function installModelStatus(
  mode: object,
  nameFor: (id: string) => string | undefined,
  hasHistory?: () => boolean,
): void {
  const m = mode as { showStatus?: (message: string) => void };
  if (typeof m.showStatus !== "function") return;
  const show = m.showStatus.bind(mode);
  m.showStatus = (message: string) =>
    show(typeof message === "string" ? modelStatusText(message, nameFor, { hasHistory: hasHistory?.() }) : message);
}
