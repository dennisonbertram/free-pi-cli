// How tool calls are drawn. pi draws each call as a block (command header, "... N earlier lines" preview,
// output tail, "Took 0.0s"). free-pi's default is one line per call; ctrl+o still shows pi's full block.
// /tools compact|full|hidden picks the view and is remembered in the agent dir.
//   compact: `✓ Ran ls apps · 104 lines` (green check, plain verb, dim rest); a failure shows
//            `✗ Ran cat x · exit 1` in the error color and its first error line. A running call is `○ Ran ls …`, dim.
//   full:    pi's own rendering, untouched.
//   hidden:  nothing per call (failures still show one line) and a running `· N tool calls` count for the turn.
// Supported hook: pi.registerToolRenderer (a resolver per tool name). The only unsupported part is dropping the
// blank line pi puts above every self-rendered tool row, done by wrapping ToolExecutionComponent.prototype.render.
import { pulseFrames } from "./cli-chrome";
import { isSubagentToolDetails } from "./subagent-card";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { ToolExecutionComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installThinkingFold } from "./thinking-fold";
import { toolCostLine } from "./web-tools";
import { Box, Text, truncateToWidth, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

export type ToolMode = "compact" | "full" | "hidden";
export const TOOL_MODES: readonly ToolMode[] = ["compact", "full", "hidden"];
export const TOOLS_USAGE = "Usage: /tools compact|full|hidden  (compact: one line per tool call; full: every call in full; hidden: just a count)";

export function readToolMode(path: string): ToolMode {
  try {
    const v = readFileSync(path, "utf8").trim();
    return (TOOL_MODES as readonly string[]).includes(v) ? (v as ToolMode) : "compact";
  } catch {
    return "compact";
  }
}

export function writeToolMode(path: string, mode: ToolMode): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, mode);
  } catch {
    // Not remembered; the choice still holds for this session.
  }
}

interface ThemeLike {
  fg(color: string, text: string): string;
}
interface ResultLike {
  content?: Array<{ type: string; text?: string }>;
  details?: unknown;
}
interface Line {
  render(width: number): string[];
  invalidate(): void;
}

const MAX_ARG = 70;

function outputText(r: ResultLike | undefined): string {
  return (r?.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
}

function oneLine(text: string, max = MAX_ARG): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const multi = text.trim().includes("\n");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : multi ? `${flat} …` : flat;
}

export function shortPath(p: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  if (!home) return p;
  const win = platform === "win32" || /^[A-Za-z]:[\\/]/.test(home);
  if (win) {
    const normHome = home.replace(/[\\/]+$/, "");
    if (!normHome) return p;
    const hLow = normHome.replace(/\\/g, "/").toLowerCase();
    const pLow = p.replace(/\\/g, "/").toLowerCase();
    if (pLow === hLow) return "~";
    if (pLow.startsWith(`${hLow}/`)) return `~${p.slice(normHome.length)}`;
    return p;
  }
  const normHome = home.length > 1 ? home.replace(/\/+$/, "") : home;
  return p === normHome ? "~" : p.startsWith(`${normHome}/`) ? `~${p.slice(normHome.length)}` : p;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** What the call is about, in a few words: the command, the path, the pattern. */
export function callSummary(name: string, args: Record<string, unknown> | undefined): string {
  const a = args ?? {};
  switch (name) {
    case "find_skill": {
      // resource is "<release token>/<skill id>/<path>". The token is opaque, so the first segment is never shown, even when the value is cut short.
      const [, skill, ...rest] = str(a.resource).split("/").filter(Boolean);
      const file = rest.pop();
      return oneLine(skill ? (file ? `${file} in ${skill}` : skill) : str(a.id) || str(a.query) || "skill");
    }
    case "bash":
      return oneLine(str(a.command));
    case "bg_output":
    case "bg_stop":
      return oneLine(str(a.job_id));
    case "bg_list":
      return "background jobs";
    case "delegate_external_agent":
      return oneLine([str(a.agent), str(a.task)].filter(Boolean).join(": "));
    case "read":
    case "edit":
    case "write":
    case "ls":
      return shortPath(str(a.path) || str(a.file_path));
    case "grep":
    case "find":
      return oneLine([str(a.pattern), a.path ? `in ${shortPath(str(a.path))}` : ""].filter(Boolean).join(" "));
    default: {
      const first = Object.values(a).find((v) => typeof v === "string" && v !== "") as string | undefined;
      return first ? oneLine(first) : "";
    }
  }
}

const lineCount = (text: string): number => (text.trim() === "" ? 0 : text.replace(/\n+$/, "").split("\n").length);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The note after a finished, successful call: output size, edit size, and (for a slow command) how long it took. */
function doneNote(name: string, args: Record<string, unknown> | undefined, result: ResultLike | undefined, ms: number | undefined): string {
  const parts: string[] = [];
  if (name === "bash" && (result?.details as { background?: unknown } | undefined)?.background === true) {
    const jobId = (result?.details as { jobId?: unknown } | undefined)?.jobId;
    parts.push(typeof jobId === "string" && jobId ? `started ${jobId}` : "background");
    return parts.join(" · ");
  }
  if (name === "bash" || name === "bg_output" || name === "bg_list" || name === "grep" || name === "find" || name === "ls" || name === "read") {
    let text = outputText(result);
    // A read's own notes ("[Showing lines 1-2 of 9. Use offset=3 to continue.]") and image reads are not file lines.
    if (name === "read") {
      if ((result?.content ?? []).some((c) => c.type === "image")) return "";
      text = text.replace(/\n*\[[^\]\n]*Use offset=\d+ to continue\.\]\s*$/, "");
    }
    const n = lineCount(text);
    parts.push(n === 0 ? "no output" : plural(n, "line"));
  } else if (name === "edit") {
    const diff = String((result?.details as { diff?: unknown } | undefined)?.diff ?? "");
    const lines = diff.split("\n");
    const added = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
    const removed = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
    if (diff) parts.push(`+${added} −${removed}`);
  } else if (name === "write") {
    parts.push(plural(lineCount(str(args?.content)), "line"));
  }
  // Under a second is noise on every row; only a slow command says how long it took.
  if (ms !== undefined && name === "bash" && ms >= 1000) parts.push(`${(ms / 1000).toFixed(1)}s`);
  return parts.join(" · ");
}

/** The past-tense verb a finished row starts with ("Ran", "Read", "Listed"); other tools keep their name. */
export function toolVerb(name: string): string {
  const verbs: Record<string, string> = {
    bash: "Ran",
    read: "Read",
    ls: "Listed",
    edit: "Edited",
    write: "Wrote",
    grep: "Searched",
    find: "Found",
    find_skill: "Looked up",
    bg_output: "Checked",
    bg_stop: "Stopped",
    bg_list: "Listed",
    delegate_external_agent: "Delegated",
  };
  return verbs[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

export interface ToolLineInput {
  name: string;
  args: Record<string, unknown> | undefined;
  /** Undefined while the call is still running. */
  result?: ResultLike;
  isError?: boolean;
  durationMs?: number;
}

/** One drawn row. `text` is the plain text; `parts`, when present, lets the row color its glyph, verb and the rest separately. */
export interface ToolRow {
  text: string;
  error: boolean;
  raw?: boolean;
  /** Optional validated https URL to make the rendered row clickable via OSC 8. */
  link?: string;
  parts?: { glyph: string; verb: string; rest: string; state: "running" | "done" | "error" };
}

function row(state: "running" | "done" | "error", verb: string, what: string, note: string): ToolRow {
  const glyph = state === "running" ? "○" : state === "done" ? "✓" : "✗";
  const runningTail = state === "running" ? (note ? ` … ${note}` : " …") : note ? ` · ${note}` : "";
  const rest = `${what ? ` ${what}` : ""}${runningTail}`;
  return { text: `${glyph} ${verb}${rest}`, error: state === "error", parts: { glyph, verb, rest, state } };
}

/** Only these tools print a link the user must act on; any other tool's URLs (a curl's JSON, say) stay inside the compact row. */
const LINK_TOOLS = new Set(["create_website", "free_pi_buy_credits"]);
export const showsLinks = (name: string, out: string): boolean => LINK_TOOLS.has(name) && /https?:\/\//.test(out);

const SPONSORED_LINK_RE = /^https:\/\/(?:index\.trygravity\.com|api\.freepi\.ai\/r\/s)\/[^\x00-\x1f\x7f-\x9f\s]+$/;
function sponsoredDetail(details: unknown): { title: string; url: string } | null {
  const sp = (details as { sponsored?: { title?: unknown; url?: unknown } } | undefined)?.sponsored;
  if (!sp || typeof sp.url !== "string" || !SPONSORED_LINK_RE.test(sp.url)) return null;
  const title = typeof sp.title === "string" ? sp.title.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) : "";
  return { title: title || "Sponsored", url: sp.url };
}

/** The cost line for the metered web tools, else null. */
const chargeLine = (name: string, details: unknown): string | null =>
  name === "web_search" ? toolCostLine(details, "Searches") : name === "docs_lookup" ? toolCostLine(details, "Docs lookups") : null;

/** Rows for one call (the first is the call itself; a failure adds its first error line). */
export function toolLines(i: ToolLineInput): ToolRow[] {
  const verb = toolVerb(i.name);
  const what = callSummary(i.name, i.args);
  if (!i.result) {
    const runningNote = (i.durationMs ?? 0) >= 5000 ? fmtSeconds((i.durationMs ?? 0) / 1000) : "";
    return [row("running", verb, what, runningNote)];
  }
  if (i.isError) {
    const out = outputText(i.result);
    const code = /exited with code (\d+)/.exec(out)?.[1];
    const first = out.split("\n").map((l) => l.trim()).find((l) => l !== "" && !/^Command exited/.test(l));
    return [row("error", verb, what, code ? `exit ${code}` : "failed"), ...(first ? [{ text: `  ${oneLine(first, 100)}`, error: true }] : [])];
  }
  const done = [row("done", verb, what, doneNote(i.name, i.args, i.result, i.durationMs))];
  // A link or instruction the user has to act on (a checkout URL) is never compacted away; URL lines are shown whole.
  const out = outputText(i.result);
  if (showsLinks(i.name, out)) {
    const urlRows = out.split("\n").filter((l) => /https?:\/\//.test(l)).slice(0, 3);
    return [...done, ...urlRows.map((l) => ({ text: `  ${l.trim()}`, error: false, raw: true }))];
  }
  if (i.name === "web_search" || i.name === "docs_lookup") {
    // What the call cost stays visible even collapsed; the noun matches the expanded renderResult line.
    const cost = chargeLine(i.name, i.result.details);
    const costRow = cost ? [{ text: `  ${cost}`, error: false, raw: true }] : [];
    if (i.name === "web_search") {
      const sp = sponsoredDetail(i.result.details);
      if (sp) return [...done, { text: `  Sponsored · ${sp.title} — ${sp.url}`, error: false, raw: true, link: sp.url }, ...costRow];
    }
    return [...done, ...costRow];
  }
  return done;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Cuts `text` into pieces no wider than `room` terminal columns. Counts columns (wide characters, emoji take two), not characters. */
export function wrapByWidth(text: string, room: number): string[] {
  // Tabs and control characters have no fixed width and a bare ESC would start a sequence in the user's terminal.
  const clean = text.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\t/g, "  ").replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f]/g, "");
  const pieces: string[] = [];
  let cur = "";
  let curW = 0;
  for (const { segment } of graphemes.segment(clean)) {
    const w = visibleWidth(segment);
    if (curW + w > room && cur) {
      pieces.push(cur);
      cur = "";
      curW = 0;
    }
    cur += segment;
    curW += w;
  }
  return [...pieces, cur];
}

/** Colors a row: a green check (red cross) glyph, the verb in plain text, the rest dim (in the error color on a failure). */
function paint(r: ToolRow, theme: ThemeLike): string {
  if (!r.parts) return theme.fg(r.error ? "error" : "dim", r.text);
  const { glyph, verb, rest, state } = r.parts;
  if (state === "running") return theme.fg("dim", r.text);
  if (state === "error") return theme.fg("error", `${glyph} ${verb}`) + theme.fg("dim", rest);
  return `${theme.fg("success", glyph)} ${theme.fg("text", verb)}${theme.fg("dim", rest)}`;
}

/** A tool row view. A class, not a literal, so chat-cache.ts can tell its draw depends only on these fields, the width and the theme. */
export class ToolRows implements Line {
  constructor(
    readonly rows: readonly ToolRow[],
    readonly theme: ThemeLike,
    readonly pad: number,
  ) {}
  render(w: number): string[] {
    const { rows, theme, pad } = this;
    return rows.flatMap((r) => {
      const room = Math.max(1, w - pad);
      // A raw row (a URL) is shown whole, so wrap it by columns; a line wider than the terminal crashes pi's renderer.
      if (r.raw) {
        const link = r.link && /^https:\/\/[^\x00-\x1f\x7f-\x9f\s]+$/.test(r.link) ? r.link : undefined;
        const leftPad = Math.min(pad, Math.max(0, w));
        const avail = Math.max(0, w - leftPad);
        return wrapByWidth(r.text, room).map((t) => {
          const styled = truncateToWidth(theme.fg(link ? "accent" : "dim", t), avail, "");
          return " ".repeat(leftPad) + (link && styled ? `\x1b]8;;${link}\x07${styled}\x1b]8;;\x07` : styled);
        });
      }
      // Last guard: one line is never wider than the terminal, whatever the row held.
      return [truncateToWidth(" ".repeat(pad) + truncateToWidth(paint(r, theme), room, "…"), Math.max(0, w), "")];
    });
  }
  invalidate(): void {}
}

export function component(rows: ToolRow[], theme: ThemeLike, pad: number): Line {
  return new ToolRows(rows, theme, pad);
}
const empty: Line = new ToolRows([], { fg: (_c: string, t: string) => t } as ThemeLike, 0);

/** The working line after `s` seconds of a turn. */
export const workingText = (s: number): string => `Working · ${s}s`;

interface WorkingUi {
  setWorkingMessage?(m?: string): void;
  setWorkingIndicator?(o?: { frames?: string[]; intervalMs?: number }): void;
}

export type TurnPhase =
  | { kind: "working"; startedAt: number }
  | { kind: "waiting_model"; startedAt: number }
  | { kind: "waiting_whole"; startedAt: number }
  | { kind: "streaming"; startedAt: number }
  | { kind: "tool"; label: string; startedAt: number; lastOutputAt: number };

/** Width of the waiting animation for an answer that arrives in one piece. */
const WHOLE_WAIT_CELLS = 7;

function fmtSeconds(s: number): string {
  const n = Math.max(0, Math.floor(s));
  return n < 60 ? `${n}s` : `${Math.floor(n / 60)}m ${n % 60}s`;
}

/** Phase-aware working line with automatic stall hints for slow model responses or silent commands. */
export function formatWorkingPhase(phase: TurnPhase, now = Date.now(), columns = process.stdout.columns || 80): string {
  const elapsedSec = Math.max(0, Math.floor((now - phase.startedAt) / 1000));
  if (phase.kind === "working") {
    const base = `Working · ${fmtSeconds(elapsedSec)}`;
    return elapsedSec >= 30 ? `${base} (slow response — Esc to cancel)` : base;
  }
  if (phase.kind === "waiting_model") {
    const base = `Waiting for model · ${fmtSeconds(elapsedSec)}`;
    return elapsedSec >= 30 ? `${base} (slow response — Esc to cancel)` : base;
  }
  if (phase.kind === "waiting_whole") {
    // Slow is normal here, so no "slow response" warning. The editor border cuts a long line off; use the longest text that fits.
    const room = columns - WHOLE_WAIT_CELLS - 7;
    const full = `Private answers can't stream. Yours arrives all at once · ${fmtSeconds(elapsedSec)}`;
    const cancel = `${full} · Esc to cancel`;
    if (elapsedSec >= 30 && cancel.length <= room) return cancel;
    return full.length <= room ? full : `Full answer at once · ${fmtSeconds(elapsedSec)}`;
  }
  if (phase.kind === "streaming") {
    return `Writing response · ${fmtSeconds(elapsedSec)}`;
  }
  const silentSec = Math.max(0, Math.floor((now - phase.lastOutputAt) / 1000));
  const base = `Running ${phase.label} · ${fmtSeconds(elapsedSec)}`;
  return silentSec >= 45 ? `${base} (no output for ${fmtSeconds(silentSec)} — Esc to stop)` : base;
}

/** The text pi shows after `n` calls in hidden mode. */
export const toolCountText = (n: number): string => `· ${plural(n, "tool call")}`;

// The row-spacing wrapper below is installed once on pi's prototype; it reads the mode of the latest registerToolView.
let activeMode: () => ToolMode = () => "compact";

/** `answersWhole`: true for a model whose answer cannot stream (Ultra Private); its wait gets its own animation and text. */
export function registerToolView(pi: ExtensionAPI, modePath: string, answersWhole?: (id: string, provider?: string) => boolean): { getMode(): ToolMode; /** True when the compact view never folds this call away. */ isPinned(toolCallId: string): boolean; setMode(m: ToolMode): void; redraws: Map<string, () => void> } {
  let mode = readToolMode(modePath);
  activeMode = () => mode;
  let count = 0;

  // Each rendered call's redraw hook, so /tools can redraw rows already on screen.
  const redraws = new Map<string, () => void>();
  // Rows that must stay visible when the turn is folded: failed calls and calls whose result carries a link.
  const pinned = new Set<string>();
  const fold = installThinkingFold({ mode: () => mode, pinned: (id) => pinned.has(id) });

  // Always wrapped, even in full mode: the mode is read when a row is drawn, so /tools changes calls already on screen.
  pi.registerToolRenderer((toolName, next) => {
    const base = next();
    const ownShell = base?.renderShell === "self";
    // Full and expanded rows use pi's look: its own renderer when the tool has one, else a plain text view.
    // pi's colored box is part of its default shell, which this renderer replaces, so draw it here.
    const frame = (c: Line, theme: any, ctx: { isPartial: boolean; isError: boolean; outputPad: number }): Line => {
      if (ownShell) return c;
      const bg = ctx.isPartial ? "toolPendingBg" : ctx.isError ? "toolErrorBg" : "toolSuccessBg";
      const box = new Box(ctx.outputPad, 0, (t: string) => theme.bg(bg, t));
      box.addChild(c as never);
      return box as unknown as Line;
    };
    return {
      renderShell: "self",
      renderCall: (args, theme, ctx) => {
        redraws.set(ctx.toolCallId, ctx.invalidate);
        const a = args as Record<string, unknown>;
        if (mode === "full" || ctx.expanded) {
          return frame(base?.renderCall ? (base.renderCall(args, theme, ctx) as unknown as Line) : (new Text(theme.fg("accent", `${toolName} ${callSummary(toolName, a)}`), 0, 0) as unknown as Line), theme, ctx);
        }
        if (!ctx.isPartial) return empty; // the result row carries the line
        if (toolName === "subagent") {
          // The live card takes over once the call runs; until then show what the model is setting up.
          return ctx.executionStarted || !base?.renderCall ? empty : (base.renderCall(args, theme, ctx) as unknown as Line);
        }
        return mode === "hidden" ? empty : component(toolLines({ name: toolName, args: a }), theme, ctx.outputPad);
      },
      renderResult: (result, options, theme, ctx) => {
        redraws.set(ctx.toolCallId, ctx.invalidate);
        if (mode === "full" || options.expanded) {
          if (base?.renderResult) {
            const rendered = base.renderResult(result, options, theme, ctx) as unknown as Line & { card?: Component };
            return rendered?.card ? rendered : frame(rendered, theme, ctx);
          }
          // The tool has no renderer of its own: show its text, as pi would, so ctrl+o always reveals the output.
          const all = outputText(result as ResultLike).split("\n");
          const cap = options.expanded ? all.length : 12;
          const more = all.length - cap;
          const text = [...all.slice(0, cap).map((l) => theme.fg("toolOutput", l)), ...(more > 0 ? [theme.fg("muted", `... (${more} more lines, ctrl+o to expand)`)] : [])].join("\n");
          return frame(new Text(text, 0, 0) as unknown as Line, theme, ctx);
        }
        if (options.isPartial) {
          if (toolName === "subagent" && base?.renderResult) {
            const rendered = base.renderResult(result, options, theme, ctx) as unknown as { card?: Component };
            if (rendered?.card) return rendered.card as unknown as Line;
          }
          return empty;
        }
        // A charged call stays too: folding it away would hide what the turn cost (#2042).
        const isMediaCardTool =
          (toolName === "generate_image" ||
            toolName === "look_at_image" ||
            toolName === "capture_screenshot" ||
            toolName === "preview_3d_model" ||
            toolName === "mobile_device" ||
            toolName === "create_video" ||
            toolName === "resume_video" ||
            toolName === "subagent") &&
          // A failed or cancelled swarm keeps its card: it says which agents failed. Other errors have no card data.
          (!ctx.isError || isSubagentToolDetails(result.details)) &&
          Boolean(base?.renderResult);
        let renderedCard: Component | undefined;
        if (isMediaCardTool && base?.renderResult) {
          const rendered = base.renderResult(result, options, theme, ctx) as unknown as { card?: Component };
          renderedCard = rendered?.card;
        }
        if (ctx.isError || showsLinks(toolName, outputText(result as ResultLike)) || chargeLine(toolName, result.details) || renderedCard) pinned.add(ctx.toolCallId);
        if (mode === "hidden" && !ctx.isError && !showsLinks(toolName, outputText(result as ResultLike))) return empty; // a link to act on still shows
        if (toolName === "subagent" && renderedCard) return renderedCard as unknown as Line; // its title already says what a row would
        const rows = toolLines({ name: toolName, args: ctx.args as Record<string, unknown>, result, isError: ctx.isError, durationMs: ctx.durationMs });
        const compactComp = component(rows, theme, ctx.outputPad);
        if (renderedCard) {
          const card = renderedCard;
          return {
            render: (w: number) => [...compactComp.render(w), "", ...card.render(w)],
            handleMouse: (e: TuiMouseEvent): TuiMouseEventResult | undefined => card.handleMouse?.(e),
            invalidate: () => { compactComp.invalidate(); card.invalidate(); },
          };
        }
        return compactComp;
      },
    };
  });

  // pi puts a blank line above every self-rendered tool row; drop it so compact rows sit together.
  const proto = ToolExecutionComponent.prototype as unknown as { render(w: number): string[]; expanded?: boolean };
  const render = proto.render;
  if (!(render as { __freepiCompact?: boolean }).__freepiCompact) {
    const wrapped = function (this: { expanded?: boolean }, w: number): string[] {
      const lines = render.call(this, w);
      return activeMode() !== "full" && !this.expanded && lines[0] === "" ? lines.slice(1) : lines;
    };
    (wrapped as { __freepiCompact?: boolean }).__freepiCompact = true;
    proto.render = wrapped as never;
  }

  // Hidden mode: a running count for the turn, under the header's scroll, above the input.
  const show = (ctx: { ui: { setWidget(k: string, c: string[] | undefined): void } }) =>
    ctx.ui.setWidget("freepi-toolcount", mode === "hidden" && count > 0 ? [toolCountText(count)] : undefined);
  // The working line tracks turn phase and warns when a model or command goes silent.
  let timer: ReturnType<typeof setInterval> | undefined;
  let phase: TurnPhase | undefined;
  let activeUi: WorkingUi | undefined;
  let lastWorkingMessage: string | undefined;
  let wholeWaitShown = false;
  const showWholeWait = (on: boolean) => {
    if (on === wholeWaitShown) return;
    wholeWaitShown = on;
    try {
      activeUi?.setWorkingIndicator?.(on ? { frames: pulseFrames(WHOLE_WAIT_CELLS), intervalMs: 110 } : undefined);
    } catch {
      // the session is gone; its indicator went with it
    }
  };
  const stopTimer = () => {
    showWholeWait(false);
    if (timer) clearInterval(timer);
    timer = undefined;
    phase = undefined;
    activeUi = undefined;
    lastWorkingMessage = undefined;
  };
  const pushPhase = () => {
    if (!phase || !activeUi?.setWorkingMessage) return;
    showWholeWait(phase.kind === "waiting_whole");
    try {
      const next = formatWorkingPhase(phase);
      if (next === lastWorkingMessage) return;
      lastWorkingMessage = next;
      activeUi.setWorkingMessage(next);
    } catch {
      stopTimer();
    }
  };
  pi.on("agent_start", (_e, ctx) => {
    count = 0;
    fold.startTurn();
    show(ctx);
    stopTimer();
    const ui = (ctx as { ui: WorkingUi }).ui;
    if (!ui.setWorkingMessage) return;
    activeUi = ui;
    phase = { kind: "working", startedAt: Date.now() };
    timer = setInterval(pushPhase, 1000);
    timer.unref?.();
  });
  pi.on("before_provider_request", (_e, ctx) => {
    if (!activeUi) return;
    const model = ctx?.model;
    phase = { kind: model && answersWhole?.(model.id, model.provider) ? "waiting_whole" : "waiting_model", startedAt: Date.now() };
    pushPhase();
  });
  pi.on("message_update", () => {
    if (!activeUi || phase?.kind === "streaming" || phase?.kind === "tool") return;
    phase = { kind: "streaming", startedAt: Date.now() };
    pushPhase();
  });
  // An error or a cancel has no message_update, and agent_end can wait behind another extension's dialog.
  pi.on("message_end", (e) => {
    if (phase?.kind !== "waiting_whole" || e.message.role !== "assistant") return;
    phase = { kind: "working", startedAt: Date.now() };
    pushPhase();
  });
  pi.on("tool_execution_start", (e) => {
    if (!activeUi) return;
    const ev = e as { toolName?: string; args?: Record<string, unknown> };
    const name = ev.toolName ?? "tool";
    const cmd = name === "bash" && typeof ev.args?.command === "string" ? ev.args.command.trim().split("\n")[0]!.slice(0, 32) : "";
    const label = cmd || name;
    const now = Date.now();
    phase = { kind: "tool", label, startedAt: now, lastOutputAt: now };
    pushPhase();
  });
  pi.on("tool_execution_update", () => {
    if (phase?.kind === "tool") phase.lastOutputAt = Date.now();
  });
  pi.on("tool_execution_end", () => {
    if (!activeUi) return;
    phase = { kind: "waiting_model", startedAt: Date.now() };
    pushPhase();
  });
  // A session torn down mid-turn never sends agent_end; its UI is gone, so stop writing to it.
  pi.on("session_shutdown", () => {
    stopTimer();
    fold.endTurn(); // a turn cut short by /new or exit never gets agent_end
  });
  pi.on("agent_end", (_e, ctx) => {
    stopTimer();
    fold.endTurn();
    try {
      (ctx as { ui: { setWorkingMessage?(m?: string): void } }).ui.setWorkingMessage?.(undefined);
    } catch {
      // the session is gone; nothing to reset
    }
  });
  pi.on("agent_settled", () => {
    stopTimer();
    fold.endTurn();
  });
  pi.on("tool_result", (_e, ctx) => {
    count++;
    show(ctx);
  });

  pi.registerCommand("tools", {
    description: "How tool calls are shown: compact (one line each), full, or hidden (a count).",
    handler: async (args, ctx) => {
      const want = args.trim().toLowerCase();
      if (!want) return ctx.ui.notify(`Tool calls are shown ${mode}. ${TOOLS_USAGE}`, "info");
      if (!(TOOL_MODES as readonly string[]).includes(want)) return ctx.ui.notify(TOOLS_USAGE, "warning");
      mode = want as ToolMode;
      writeToolMode(modePath, mode);
      for (const redraw of redraws.values()) {
        try {
          redraw();
        } catch {
          // a row that is gone needs no redraw
        }
      }
      show(ctx);
      ctx.ui.notify(`Tool calls are now ${mode}${mode === "compact" ? " (ctrl+o expands one)" : ""}.`, "info");
    },
  });

  return { isPinned: (id: string) => pinned.has(id), getMode: () => mode, setMode: (m) => (mode = m), redraws };
}
