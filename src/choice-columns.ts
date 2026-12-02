// Two-column "A vs B" picker for ask_user (exactly two options with pros/cons). Rendering is pure so it can be
// tested at any width; the component resolves with the picked label, SOMETHING_ELSE, AGENT_DECIDES, or undefined (Esc/abort),
// the same values the list picker returns, so the tool's outcome mapping is shared.
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface ColumnSide { label: string; pros?: string[]; cons?: string[]; best_for?: string }
export interface ColumnStyle {
  accent(s: string): string; success(s: string): string; error(s: string): string; dim(s: string): string; bold(s: string): string;
}
export const STACK_BELOW = 72;
export const COLUMN_FOOTER = "left/right compare  enter select  o something else  d let the agent decide  esc cancel";

const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - visibleWidth(s)));

function cell(s: ColumnSide, w: number, st: ColumnStyle): string[] {
  const out: string[] = [];
  const add = (mark: string, t: string) => wrapTextWithAnsi(t, Math.max(1, w - 2)).forEach((l, i) => out.push((i ? "  " : mark + " ") + l));
  for (const p of s.pros ?? []) add(st.success("+"), p);
  for (const c of s.cons ?? []) add(st.error("-"), c);
  if (s.best_for) {
    if (out.length) out.push("");
    out.push(st.dim("Best for"));
    wrapTextWithAnsi(s.best_for, w).forEach((l) => out.push(l));
  }
  return out;
}

type View = { question: string; context?: string; sides: [ColumnSide, ColumnSide]; selected: 0 | 1 };

/** Lays out the picker in at most `rows` lines. Question, option titles and footer always stay; only the pros/cons area scrolls. */
function build(o: View, width: number, st: ColumnStyle, rows: number, scroll: number): { lines: string[]; maxScroll: number } {
  const budget = Math.max(8, rows - 3); // leave room for pi's own status lines under the picker
  const hw = Math.max(1, width - 2);
  const headAll = [...wrapTextWithAnsi(st.bold(o.question), hw), ...(o.context ? wrapTextWithAnsi(st.dim(o.context), hw) : [])];
  const headMax = Math.max(2, Math.floor(budget / 3));
  const head = headAll.slice(0, headMax).map((l, i, a) => " " + (i === a.length - 1 && headAll.length > headMax ? truncateToWidth(l, hw - 1) + "…" : l));
  head.push("");
  const foot = wrapTextWithAnsi(st.dim(COLUMN_FOOTER), hw).map((l) => " " + l);
  const title = (i: 0 | 1, w: number) => {
    const t = truncateToWidth(o.sides[i].label, Math.max(1, w - 2));
    return o.selected === i ? st.accent(st.bold("> " + t)) : "  " + t;
  };
  const hint = (from: number, n: number, total: number) => " " + st.dim(`up/down scroll (${from + 1}-${from + n} of ${total})`);
  const clamp = (lines: string[]) => lines.map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
  const windowed = (detail: string[], avail: number) => {
    if (detail.length <= avail) return { rows: detail, hint: [] as string[], max: 0 };
    const n = Math.max(1, avail - 1);
    const max = detail.length - n;
    const sc = Math.min(Math.max(0, scroll), max);
    return { rows: detail.slice(sc, sc + n), hint: [hint(sc, n, detail.length)], max };
  };

  if (width < STACK_BELOW) {
    const w = Math.max(1, width - 4);
    const cells = o.sides.map((s) => cell(s, w, st));
    const full = o.sides.flatMap((s, i) => [" " + title(i as 0 | 1, w + 2), ...cells[i]!.map((l) => "   " + l), ""]);
    if (head.length + full.length + foot.length <= budget) return { lines: clamp([...head, ...full, ...foot]), maxScroll: 0 };
    // Too tall: both titles stay, only the selected option's detail shows (left/right reveals the other).
    const titles = o.sides.map((_, i) => " " + title(i as 0 | 1, w + 2));
    const avail = Math.max(1, budget - head.length - titles.length - foot.length);
    const detail = cells[o.selected]!.map((l) => "   " + l);
    const win = windowed(detail, avail);
    return { lines: clamp([...head, ...titles, ...win.rows, ...win.hint, ...foot]), maxScroll: win.max };
  }
  const w = Math.floor((width - 8) / 2);
  const rule = (l: string, m: string, r: string) => " " + l + "─".repeat(w + 2) + m + "─".repeat(w + 2) + r;
  const rowOf = (x: string, y: string) => " │ " + pad(x, w) + " │ " + pad(y, w) + " │";
  const ca = cell(o.sides[0], w, st), cb = cell(o.sides[1], w, st);
  const total = Math.max(ca.length, cb.length);
  const fixed = head.length + 4 + foot.length; // top rule, titles, divider, bottom rule
  const avail = Math.max(1, budget - fixed);
  const n = total <= avail ? total : Math.max(1, avail - 1);
  const max = Math.max(0, total - n);
  const sc = Math.min(Math.max(0, scroll), max);
  const body: string[] = [];
  for (let i = sc; i < sc + n; i++) body.push(rowOf(ca[i] ?? "", cb[i] ?? ""));
  const more = max > 0 ? [hint(sc, n, total)] : [];
  return { lines: clamp([...head, rule("┌", "┬", "┐"), rowOf(title(0, w), title(1, w)), rule("├", "┼", "┤"), ...body, rule("└", "┴", "┘"), ...more, ...foot]), maxScroll: max };
}

export function renderColumns(o: View, width: number, st: ColumnStyle, rows = 1000, scroll = 0): string[] {
  return build(o, width, st, rows, scroll).lines;
}
export function columnsMaxScroll(o: View, width: number, st: ColumnStyle, rows: number): number {
  return build(o, width, st, rows, 0).maxScroll;
}

export function columnsComponent(
  o: { question: string; context?: string; sides: [ColumnSide, ColumnSide]; labels: [string, string]; else_: string; decide: string; signal?: AbortSignal },
  st: ColumnStyle,
  tui: { requestRender(): void; terminal?: { rows: number } },
  done: (r: string | undefined) => void,
) {
  let selected: 0 | 1 = 0;
  let scroll = 0;
  let lastWidth = 100;
  const rows = () => tui.terminal?.rows ?? 1000;
  let finished = false;
  const finish = (r: string | undefined) => { if (!finished) { finished = true; o.signal?.removeEventListener("abort", onAbort); done(r); } };
  const onAbort = () => finish(undefined);
  if (o.signal?.aborted) queueMicrotask(onAbort);
  else o.signal?.addEventListener("abort", onAbort, { once: true });
  return {
    invalidate() {},
    dispose() { o.signal?.removeEventListener("abort", onAbort); },
    render: (width: number) => { lastWidth = width; return renderColumns({ question: o.question, context: o.context, sides: o.sides, selected }, width, st, rows(), scroll); },
    handleInput(d: string) {
      if (matchesKey(d, "left") || matchesKey(d, "right") || matchesKey(d, "tab")) { selected = selected === 0 ? 1 : 0; scroll = 0; tui.requestRender(); }
      else if (matchesKey(d, "up") || matchesKey(d, "down")) {
        const max = columnsMaxScroll({ question: o.question, context: o.context, sides: o.sides, selected }, lastWidth, st, rows());
        scroll = Math.min(max, Math.max(0, scroll + (matchesKey(d, "down") ? 1 : -1)));
        tui.requestRender();
      }
      else if (matchesKey(d, "enter")) finish(o.labels[selected]);
      else if (d === "o") finish(o.else_);
      else if (d === "d") finish(o.decide);
      else if (matchesKey(d, "escape") || matchesKey(d, "ctrl+c")) finish(undefined);
    },
  };
}
