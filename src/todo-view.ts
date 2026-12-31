import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
// Pure rendering for the todo list: the live widget above the input box and
// the progress line shown in the conversation. Everything here is UI-only
// text; none of it is ever put in tool result content (the model's context).
export interface Todo {
  id: number;
  text: string;
  done: boolean;
}

/** Colors the renderers need; todo-tool.ts maps pi's Theme onto this, tests use a plain one. */
export interface TodoStyle {
  bold(s: string): string;
  dim(s: string): string;
  accent(s: string): string;
  error(s: string): string;
}

export const PLAIN_STYLE: TodoStyle = { bold: (s) => s, dim: (s) => s, accent: (s) => s, error: (s) => s };

const GAP = "  ";

/** Cut `text` to `max` display columns (CJK- and ANSI-aware), ending in an ellipsis when it was cut. */
export function truncate(text: string, max: number): string {
  return max <= 0 ? "" : truncateToWidth(text, max, "…");
}

function counts(todos: readonly Todo[]) {
  return { done: todos.filter((t) => t.done).length, total: todos.length };
}

/**
 * Widget lines for a list, at most 5. One line when everything fits in `width`:
 *   Todos 2/4  ✓ done  ▸ first open  ○ later open
 * otherwise a header, the first open item, up to two more open items, and a
 * "+N more" line. Empty list -> no lines.
 */
export function widgetLines(todos: readonly Todo[], width: number, st: TodoStyle = PLAIN_STYLE): string[] {
  if (todos.length === 0) return [];
  const { done, total } = counts(todos);
  const header = `Todos ${done}/${total}`;
  const firstOpen = todos.findIndex((t) => !t.done);

  const marks = todos.map((t, i) => (t.done ? `✓ ${t.text}` : i === firstOpen ? `▸ ${t.text}` : `○ ${t.text}`));
  const compactLength = visibleWidth([header, ...marks].join(GAP));
  if (compactLength <= width) {
    return [
      [
        st.bold(header),
        ...todos.map((t, i) => (t.done ? st.dim(marks[i]!) : i === firstOpen ? st.accent(st.bold(marks[i]!)) : st.dim(marks[i]!))),
      ].join(GAP),
    ];
  }

  const lines = [st.bold(truncate(header, width))];
  const open = todos.filter((t) => !t.done);
  if (open.length === 0) {
    lines.push(st.dim(truncate("✓ All done", width)));
    return lines;
  }
  open.slice(0, 3).forEach((t, i) => {
    const line = truncate(`${i === 0 ? "▸" : "○"} ${t.text}`, width);
    lines.push(i === 0 ? st.accent(st.bold(line)) : st.dim(line));
  });
  // The most recently finished item stays visible too, so progress is seen, not just what's left.
  const lastDone = [...todos].reverse().find((t) => t.done);
  if (lastDone) lines.push(st.dim(truncate(`✓ ${lastDone.text}`, width)));
  const more = open.length - 3;
  if (more > 0) lines.push(st.dim(truncate(`+${more} more · /todos for all`, width)));
  return lines;
}

export interface TodoDetails {
  action: "list" | "add" | "toggle" | "clear";
  todos: Todo[];
  nextId: number;
  /** The item an add or toggle touched, for the progress line. */
  item?: Todo;
  error?: string;
}

/** The conversation progress line(s) for a finished todo call. */
export function resultLines(d: TodoDetails, st: TodoStyle = PLAIN_STYLE, width = Infinity): string[] {
  // pi crashes the TUI on an over-wide line, so cut each finished line by display width (ANSI- and CJK-aware).
  return rawResultLines(d, st).map((line) => (Number.isFinite(width) ? truncateToWidth(line, Math.max(0, width), "…") : line));
}

function rawResultLines(d: TodoDetails, st: TodoStyle): string[] {
  if (d.error) return [st.error(`Error: ${d.error}`)];
  if (d.action === "clear") return [`${st.accent("●")} ${st.bold("todo")} cleared`];
  const { done, total } = counts(d.todos);
  const head = `${st.accent("●")} ${st.bold("todo")} ${done}/${total}`;
  let first = head;
  if (d.item && d.action === "add") first = `${head}${GAP}+ ${d.item.text}`;
  if (d.item && d.action === "toggle") first = `${head}${GAP}${d.item.done ? "✓" : "○"} ${d.item.text}`;
  const lines = [first];
  const next = d.todos.find((t) => !t.done);
  if ((d.action === "add" || d.action === "toggle") && next && next.id !== d.item?.id) lines.push(st.dim(`${GAP}next: ${next.text}`));
  return lines;
}
