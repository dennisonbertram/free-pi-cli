// One summary line per agent turn instead of a "Thinking…" line per step.
//   Thought ×6 · Ran 8 commands · 1m 42s · ctrl+t to expand
// While thinking is hidden (the default), the first thinking line of a turn becomes this summary, later thinking lines
// vanish, and every tool row except the latest one vanishes. A failed row and a row with a link the user must act on
// stay (tool-view.ts pins them). ctrl+t shows everything as pi draws it; a click on the summary opens that step's thinking.
// pi has no hook for this, so it wraps AssistantMessageComponent / ToolExecutionComponent render (as tool-view.ts already does).
import { AssistantMessageComponent, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** pi prints this label for each hidden thinking run; the wrapper finds it by text and swaps it. */
export const THINKING_LABEL = "Thinking…";

export interface Turn {
  start: number;
  end?: number;
  thinking: object[];
  tools: object[];
  bashOnly: boolean;
  reads: number;
  edits: number;
  writes: number;
  commands: number;
  otherTools: number;
  failed: number;
  toolNames: Map<string, number>;
}

export const newTurn = (start = Date.now()): Turn => ({
  start,
  thinking: [],
  tools: [],
  bashOnly: true,
  reads: 0,
  edits: 0,
  writes: 0,
  commands: 0,
  otherTools: 0,
  failed: 0,
  toolNames: new Map(),
});

export function recordTurnTool(t: Turn, toolName: string): void {
  if (toolName === "read") t.reads++;
  else if (toolName === "edit") t.edits++;
  else if (toolName === "write") t.writes++;
  else if (toolName === "bash") t.commands++;
  else {
    t.otherTools++;
    t.toolNames.set(toolName, (t.toolNames.get(toolName) ?? 0) + 1);
  }
}

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function summarizeActions(t: Turn): string {
  const typedTotal = t.reads + t.edits + t.writes + t.commands + t.otherTools;
  if (typedTotal === 0) {
    const n = t.tools.length;
    if (n === 0) return "";
    return t.bashOnly ? `Ran ${n} command${n === 1 ? "" : "s"}` : `${n} tool call${n === 1 ? "" : "s"}`;
  }
  const parts: string[] = [];
  if (t.reads > 0) parts.push(`read ${t.reads} file${t.reads === 1 ? "" : "s"}`);
  if (t.edits > 0) parts.push(`edited ${t.edits} file${t.edits === 1 ? "" : "s"}`);
  if (t.writes > 0) parts.push(`wrote ${t.writes} file${t.writes === 1 ? "" : "s"}`);
  if (t.commands > 0) parts.push(`ran ${t.commands} command${t.commands === 1 ? "" : "s"}`);
  if (t.otherTools > 0) {
    if (t.toolNames.size === 1) {
      const [name, count] = [...t.toolNames.entries()][0]!;
      parts.push(count === 1 ? `called ${name}` : `called ${name} ${count} times`);
    } else {
      parts.push(`${t.otherTools} tool call${t.otherTools === 1 ? "" : "s"}`);
    }
  }
  const joined = parts.join(", ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

export function summaryText(t: Turn, now = Date.now(), opts: { colorFailures?: boolean } = {}): string {
  const actions = summarizeActions(t);
  const failTag = t.failed > 0
    ? opts.colorFailures
      ? `\x1b[31m${t.failed} failed\x1b[39m`
      : `${t.failed} failed`
    : "";
  return [
    `Thought ×${t.thinking.length}`,
    actions,
    failTag,
    elapsed((t.end ?? now) - t.start),
    "ctrl+t to expand",
    t.edits > 0 || t.writes > 0 ? "/undo to revert" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Puts `text` where the label was; pi pads that line to the full width, so the padding is dropped (it would overflow a longer text). */
const swap = (l: string, text: string): string => {
  const at = l.indexOf(THINKING_LABEL);
  const sgr = l.slice(0, at).match(/\x1b\[[0-9;]*m/g)?.join("") ?? "";
  const patched = sgr ? text.replaceAll("\x1b[39m", `\x1b[39m${sgr}`) : text;
  return l.slice(0, at) + patched + l.slice(at + THINKING_LABEL.length).replace(/ +$/, "");
};

/** Lines of one assistant message: its first thinking line becomes the summary (if it opens the turn), other thinking lines go. */
export function foldAssistantLines(lines: string[], t: Turn, self: object, summary: (t: Turn) => string): string[] {
  if (!lines.some((l) => stripTerminalSequences(l).trim() === THINKING_LABEL)) return lines;
  if (!t.thinking.includes(self)) t.thinking.push(self);
  const text = summary(t);
  const first = t.thinking[0] === self;
  const out = lines.flatMap((l) => {
    if (stripTerminalSequences(l).trim() !== THINKING_LABEL) return [l];
    // keep pi's left padding and italic dim styling: only the words change
    return first ? [swap(l, text)] : [];
  });
  // a message that was only thinking leaves just its spacer lines: draw nothing
  return out.every((l) => stripTerminalSequences(l).trim() === "") ? [] : out;
}

/** Whether a tool row is drawn: pinned rows (failed, link) and the turn's latest row stay. */
export function toolRowVisible(t: Turn, self: object, pinned: boolean): boolean {
  return pinned || t.tools[t.tools.length - 1] === self || t.thinking.length === 0;
}

export interface FoldHost {
  mode(): string;
  /** True when this tool row must never be folded away (failed, or carries a link). */
  pinned(toolCallId: string): boolean;
}

// Module state: pi re-runs the extension factory on /new, /resume and fork, but the render wrappers are installed once on
// pi's prototypes, so what they read must outlive any one install.
const state = { current: undefined as Turn | undefined, hidden: true /* pi-launch starts hidden */, host: { mode: () => "compact", pinned: () => false } as FoldHost };
const owner = new WeakMap<object, Turn>();
const countedFailed = new WeakSet<object>();
// Components first drawn while no turn is running (resume, compaction, /new history) are owned by this marker for good,
// so a later turn cannot adopt them.
const HISTORY = newTurn(0);
const open = (): Turn | undefined => (state.current && state.current.end === undefined ? state.current : undefined);

/** The turn still running, if any (chat-cache.ts never caches a component first drawn during it). */
export const openTurn = (): object | undefined => open();

/**
 * For chat-cache.ts: everything the fold wrappers below read for `c` besides its own fields and the width, as one string;
 * undefined when the output cannot be keyed (not yet adopted by a turn, or its turn is still running).
 * An assistant row's wrapper also sets `state.hidden` from the row; a skipped draw does the same here so later rows see it.
 */
export function foldKey(c: object, kind: "assistant" | "tool"): string | undefined {
  if (kind === "assistant") state.hidden = (c as { hideThinkingBlock?: boolean }).hideThinkingBlock ?? state.hidden;
  const mode = state.host.mode();
  const tool = c as { expanded?: boolean; toolCallId?: string; executionStarted?: boolean; isPartial?: boolean };
  const active = state.hidden && (kind === "assistant" ? mode !== "full" : mode === "compact" && !tool.expanded);
  const base = `${state.hidden}|${mode}`;
  if (!active) return base;
  const t = owner.get(c);
  if (!t) return undefined; // the next draw adopts it
  if (t === HISTORY) return `${base}|history`;
  if (t.end === undefined) return undefined;
  const turn = `${base}|${t.start}|${t.end}|${t.thinking.length}|${t.tools.length}|${t.bashOnly}|${t.reads}|${t.edits}|${t.writes}|${t.commands}|${t.otherTools}|${t.failed}`;
  if (kind === "assistant") return `${turn}|${t.thinking[0] === c}`;
  return `${turn}|${t.tools[t.tools.length - 1] === c}|${state.host.pinned(tool.toolCallId ?? "")}|${tool.executionStarted}|${tool.isPartial}`;
}

/** Fits the summary to the pane; a narrow pane drops the key hint, then truncates. */
export function fitSummary(t: Turn, width: number, now = Date.now()): string {
  const full = summaryText(t, now, { colorFailures: true });
  const room = Math.max(1, width - 2);
  const short = full.replace(" · ctrl+t to expand", "");
  return truncateToWidth(visibleWidth(full) <= room ? full : short, room, "…");
}

/** Installs the render wrappers once; each call points them at this session's host and returns its turn controls. */
export function installThinkingFold(host: FoldHost): { startTurn(): void; endTurn(): void } {
  state.host = host;

  const A = AssistantMessageComponent.prototype as unknown as { render(w: number): string[]; setHideThinkingBlock(h: boolean): void };
  if (!(A.render as { __fold?: boolean }).__fold) {
    const render = A.render;
    const wrapped = function (this: object, w: number): string[] {
      const lines = render.call(this, w);
      // pi resets this per session (createRuntime) without calling setHideThinkingBlock, so trust the component.
      state.hidden = (this as { hideThinkingBlock?: boolean }).hideThinkingBlock ?? state.hidden;
      if (!state.hidden) return lines;
      if (state.host.mode() === "full") return lines.map((l) => (stripTerminalSequences(l).trim() === THINKING_LABEL ? l.replace(THINKING_LABEL, "Thinking… (ctrl+t to show)") : l));
      // Only a turn that is still running adopts new components; one rebuilt later (compaction, resume) is history.
      if (!owner.has(this)) owner.set(this, open() ?? HISTORY);
      const t = owner.get(this);
      if (!t || t === HISTORY) return lines.map((l) => (stripTerminalSequences(l).trim() === THINKING_LABEL ? swap(l, truncateToWidth("Thought · ctrl+t to expand", Math.max(1, w - 2), "…")) : l));
      return foldAssistantLines(lines, t, this, (tt) => fitSummary(tt, w));
    };
    (wrapped as { __fold?: boolean }).__fold = true;
    A.render = wrapped as never;
    const set = A.setHideThinkingBlock;
    A.setHideThinkingBlock = function (this: object, h: boolean) {
      state.hidden = h;
      return set.call(this, h);
    };
  }

  const T = ToolExecutionComponent.prototype as unknown as {
    render(w: number): string[];
    toolCallId: string;
    toolName: string;
    expanded?: boolean;
    executionStarted?: boolean;
    isPartial?: boolean;
    result?: { isError?: boolean };
  };
  if (!(T.render as { __fold?: boolean }).__fold) {
    const render = T.render;
    const wrapped = function (this: typeof T, w: number): string[] {
      const lines = render.call(this, w);
      if (!state.hidden || state.host.mode() !== "compact" || this.expanded) return lines;
      if (!owner.has(this)) {
        const t = open();
        owner.set(this, t ?? HISTORY);
        if (t) {
          t.tools.push(this);
          if (this.toolName !== "bash") t.bashOnly = false;
          recordTurnTool(t, this.toolName);
        }
      }
      const t = owner.get(this);
      if (t && t !== HISTORY && this.result?.isError && !countedFailed.has(this)) {
        countedFailed.add(this);
        t.failed++;
      }
      if (t === HISTORY) return lines;
      // A running row stays: with parallel calls the last declared call is not the one in flight.
      const running = !!this.executionStarted && !!this.isPartial;
      return !t || toolRowVisible(t, this, state.host.pinned(this.toolCallId) || running) ? lines : [];
    };
    (wrapped as { __fold?: boolean }).__fold = true;
    T.render = wrapped as never;
  }

  return {
    startTurn: () => (state.current = newTurn()),
    endTurn: () => {
      if (state.current) state.current.end = Date.now();
    },
  };
}
