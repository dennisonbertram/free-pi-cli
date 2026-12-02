import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { COLUMN_FOOTER, columnsComponent, columnsMaxScroll, renderColumns, type ColumnStyle } from "../src/choice-columns";

const plain: ColumnStyle = { accent: (s) => s, success: (s) => s, error: (s) => s, dim: (s) => s, bold: (s) => s };
const sides = [
  { label: "PostgreSQL", pros: ["Handles concurrent writes well", "Rich queries, JSON and full-text search", "Easy to move to managed hosting"], cons: ["Needs a running server and backups"], best_for: "Apps expected to grow or add users quickly" },
  { label: "SQLite", pros: ["No server: one file in the project", "Zero setup, very fast local reads"], cons: ["One writer at a time", "Harder to move to several servers"], best_for: "Small apps on a single machine" },
] as [any, any];
const state = { question: "Which database should this app use?", context: "New web app, one server, about 50k rows expected in the first year.", sides, selected: 0 as 0 | 1 };

describe("renderColumns", () => {
  for (const w of [100, 73, 72, 71, 60, 40]) {
    test(`no line exceeds ${w} columns, footer keeps whole words`, () => {
      const lines = renderColumns(state, w, plain);
      for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
      const footer = lines.slice(lines.findIndex((l) => l.trim().startsWith("left/right"))).map((l) => l.trim()).join(" ");
      expect(footer.replace(/\s+/g, " ")).toContain(COLUMN_FOOTER.replace(/\s+/g, " "));
    });
  }
  test("side by side from 72 columns, stacked below", () => {
    expect(renderColumns(state, 72, plain).some((l) => l.includes("│") && l.includes("PostgreSQL") && l.includes("SQLite"))).toBe(true);
    const stacked = renderColumns(state, 71, plain);
    expect(stacked.some((l) => l.includes("│"))).toBe(false);
    expect(stacked.findIndex((l) => l.includes("PostgreSQL"))).toBeLessThan(stacked.findIndex((l) => l.includes("SQLite")));
  });
  test("selection marker follows `selected`; content and recommendation not shown", () => {
    const l = renderColumns({ ...state, selected: 1 }, 100, plain).join("\n");
    expect(l).toContain("> SQLite");
    expect(l).not.toContain("> PostgreSQL");
    expect(l).toContain("+ Zero setup");
    expect(l).toContain("- One writer at a time");
    expect(l).toContain("Best for");
    expect(l.toLowerCase()).not.toContain("recommend");
  });
});

describe("columnsComponent keys", () => {
  const make = (signal?: AbortSignal) => {
    const results: Array<string | undefined> = [];
    let renders = 0;
    const c = columnsComponent({ question: "q", sides, labels: ["PostgreSQL", "SQLite"], else_: "ELSE", decide: "DECIDE", signal }, plain, { requestRender: () => { renders++; } }, (r) => results.push(r));
    return { c, results, renders: () => renders };
  };
  const RIGHT = "\x1b[C", LEFT = "\x1b[D", ENTER = "\r", ESC = "\x1b";
  test("enter picks the first label by default; right then enter picks the second", () => {
    const a = make(); a.c.handleInput(ENTER); expect(a.results).toEqual(["PostgreSQL"]);
    const b = make(); b.c.handleInput(RIGHT); b.c.handleInput(ENTER); expect(b.results).toEqual(["SQLite"]);
    expect(b.renders()).toBe(1);
    const t = make(); t.c.handleInput("\t"); t.c.handleInput(LEFT); t.c.handleInput(ENTER); expect(t.results).toEqual(["PostgreSQL"]);
  });
  test("o, d, esc", () => {
    const o = make(); o.c.handleInput("o"); expect(o.results).toEqual(["ELSE"]);
    const d = make(); d.c.handleInput("d"); expect(d.results).toEqual(["DECIDE"]);
    const e = make(); e.c.handleInput(ESC); expect(e.results).toEqual([undefined]);
  });
  test("resolves once; abort signal closes it", () => {
    const ac = new AbortController();
    const a = make(ac.signal);
    ac.abort(); a.c.handleInput(ENTER);
    expect(a.results).toEqual([undefined]);
  });
});

describe("fits the terminal height with maximum-length input", () => {
  const long = (c: string) => ({
    label: c.repeat(40),
    pros: [1, 2, 3, 4].map((n) => `${c}${n} ` + "word ".repeat(19)).map((t) => t.slice(0, 100)),
    cons: [1, 2, 3, 4].map((n) => `${c}${n} ` + "text ".repeat(19)).map((t) => t.slice(0, 100)),
    best_for: ("best " + "use ".repeat(40)).slice(0, 120),
  });
  const max = { question: "Q".repeat(40) + " " + "question ".repeat(18).slice(0, 159), context: "context ".repeat(40).slice(0, 300), sides: [long("A"), long("B")] as [any, any], selected: 0 as 0 | 1 };
  for (const [w, r] of [[100, 30], [72, 24], [60, 24], [60, 12]] as const) {
    test(`${w}x${r}: line count fits; both labels and the footer are visible, at every scroll position`, () => {
      for (const selected of [0, 1] as const) {
        const top = columnsMaxScroll({ ...max, selected }, w, plain, r);
        for (let sc = 0; sc <= top; sc++) {
          const lines = renderColumns({ ...max, selected }, w, plain, r, sc);
          expect(lines.length).toBeLessThanOrEqual(r);
          for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
          const text = lines.join("\n");
          expect(text).toContain("A".repeat(Math.min(40, w - 8)).slice(0, 10));
          expect(text).toContain("B".repeat(10));
          expect(text.replace(/\s+/g, " ")).toContain("left/right compare enter select");
          const flat = text.replace(/\s+/g, " ");
          expect(flat).toContain("let the agent decide");
          expect(flat).toContain("esc cancel");
        }
      }
    });
  }
  test("60x12 scrolls: there is more below, a hint says so, and scrolling changes the detail", () => {
    const top = columnsMaxScroll(max, 60, plain, 12);
    expect(top).toBeGreaterThan(0);
    const a = renderColumns(max, 60, plain, 12, 0), b = renderColumns(max, 60, plain, 12, top);
    expect(a.join("\n")).toContain("up/down scroll");
    expect(a.join("\n")).not.toBe(b.join("\n"));
  });
  test("short content needs no scroll and no hint", () => {
    expect(columnsMaxScroll(state, 100, plain, 30)).toBe(0);
    expect(renderColumns(state, 100, plain, 30).join("\n")).not.toContain("up/down scroll");
  });
  test("up/down keys scroll the component, clamped, and left/right resets it", () => {
    const results: any[] = [];
    const c = columnsComponent({ question: max.question, context: max.context, sides: max.sides, labels: ["A", "B"], else_: "E", decide: "D" }, plain, { requestRender() {}, terminal: { rows: 12 } }, (r) => results.push(r));
    const first = c.render(60).join("\n");
    c.handleInput("\x1b[B"); expect(c.render(60).join("\n")).not.toBe(first);
    for (let i = 0; i < 100; i++) c.handleInput("\x1b[B");
    expect(c.render(60).length).toBeLessThanOrEqual(12);
    c.handleInput("\x1b[C");
    expect(c.render(60).join("\n")).toContain("up/down scroll (1-");
  });
});
