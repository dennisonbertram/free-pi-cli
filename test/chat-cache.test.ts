// The chat render cache (#1908) with real pi components: a cached child must never show stale lines.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Box, Container, Input, Markdown, Spacer, stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import { chatCacheKey, sameKey } from "../src/chat-cache";
import { installRetryErrorCollapse } from "../src/retry-failed-line";
import { registerToolView, ToolRows } from "../src/tool-view";
import { createLineClamp } from "../src/footer-align";

initTheme("dark");
const ui = { requestRender() {} };
let resolver: any;
const handlers = new Map<string, any>();
const pi = { registerToolRenderer: (r: any) => (resolver = r), registerCommand() {}, on: (n: string, h: any) => handlers.set(n, h) };
registerToolView(pi as never, join(mkdtempSync(join(tmpdir(), "cache-")), "mode"));
const ctx = { ui: { setWidget() {}, notify() {} } };
const start = () => handlers.get("agent_start")({}, ctx);
const end = () => handlers.get("agent_end")({}, ctx);

function chat(...children: object[]) {
  const c = new Container();
  for (const x of children) c.addChild(x as never);
  installRetryErrorCollapse({ chatContainer: c }, (x) => x instanceof Spacer, visibleWidth, { key: chatCacheKey, same: sameKey });
  return c;
}
const plain = (lines: string[]) => lines.map((l) => stripTerminalSequences(l).trim()).filter(Boolean);
const uncached = (c: Container, w = 80) => plain(c.children.flatMap((x) => (x as { render(w: number): string[] }).render(w)));
const asst = (content: any[], stopReason = "stop") => new AssistantMessageComponent({ role: "assistant", content, stopReason } as never, true, undefined, "Thinking…", 1);
const tool = (id: string) => {
  const t = new ToolExecutionComponent("bash", id, { command: `cmd-${id}` }, { outputPad: 1 }, resolver("bash", () => undefined), ui as never, "/tmp");
  t.markExecutionStarted();
  t.updateResult({ content: [{ type: "text", text: "out" }], isError: false, durationMs: 10 } as never, false);
  return t;
};

describe("chat render cache", () => {
  test("the width is part of the cache key, so lines drawn at one width are never reused at another", () => {
    const u = new UserMessageComponent("hello");
    expect(sameKey(chatCacheKey(u, 80)!, chatCacheKey(u, 80)!)).toBe(true);
    expect(sameKey(chatCacheKey(u, 80)!, chatCacheKey(u, 120)!)).toBe(false);
  });

  test("a finished transcript is drawn once: later frames render no message again", () => {
    start();
    const kids: object[] = [];
    for (let i = 0; i < 300; i++) kids.push(new UserMessageComponent(`q${i}`), asst([{ type: "thinking", thinking: "t" }, { type: "text", text: `a${i}` }, { type: "toolCall", id: `k${i}`, name: "bash", arguments: { command: `cmd-k${i}` } }], "toolUse"), tool(`k${i}`), asst([{ type: "text", text: `done ${i}` }]));
    const c = chat(...kids);
    c.render(80);
    end();
    const first = plain(c.render(80));
    const proto = Markdown.prototype as { render(w: number): string[] };
    const orig = proto.render;
    let calls = 0;
    proto.render = function (this: unknown, w: number) {
      calls++;
      return orig.call(this, w);
    };
    try {
      expect(plain(c.render(80))).toEqual(first);
    } finally {
      proto.render = orig;
    }
    expect(calls).toBe(0);
    expect(first).toEqual(uncached(c));
  });

  test("thought count: a thought that lands just before the turn ends updates the summary above it", () => {
    start();
    const a = asst([{ type: "thinking", thinking: "one" }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "cmd-tc1" } }], "toolUse");
    const b = asst([]);
    const c = chat(a, tool("tc1"), b);
    c.render(80);
    b.updateContent({ role: "assistant", content: [{ type: "thinking", thinking: "two" }, { type: "text", text: "final" }], stopReason: "stop" } as never);
    end();
    c.render(80); // the summary draws before b adds its thought, as in pi
    const out = plain(c.render(80));
    expect(out[0]).toMatch(/Thought ×2/);
    expect(out).toEqual(uncached(c));
  });

  test("elapsed timer: a component that reads the clock is drawn every frame", () => {
    let now = 0;
    const timer = { render: () => [`Elapsed ${now}s`] };
    const c = chat(new UserMessageComponent("hi"), timer);
    expect(plain(c.render(80))).toContain("Elapsed 0s");
    now = 1;
    expect(plain(c.render(80))).toContain("Elapsed 1s");
  });

  test("bgFn return value: a Box whose existing color callback starts returning a new color redraws", () => {
    let color = "A";
    const box = new Box(1, 0, (s: string) => `<${color}>${s}`);
    box.addChild(new Text("x", 0, 0));
    const c = chat(box);
    expect(c.render(20)[0]).toStartWith("<A>");
    color = "B";
    expect(c.render(20)[0]).toStartWith("<B>");
  });

  test("child replacement: `children[i] = x` in a nested container shows the new child", () => {
    const inner = new Container();
    inner.addChild(new Text("before", 0, 0));
    const c = chat(new UserMessageComponent("hi"), inner);
    expect(plain(c.render(40))).toContain("before");
    inner.children[0] = new Text("after", 0, 0);
    expect(plain(c.render(40))).toContain("after");
  });

  test("direct edits on a leaf (text assignment, setText, invalidate) show on the next frame", () => {
    const t = new Text("one", 0, 0);
    const box = new Container();
    box.addChild(t);
    const c = chat(box);
    expect(plain(c.render(40))).toEqual(["one"]);
    (t as unknown as { text: string }).text = "two"; // a direct assignment, no method call
    expect(plain(c.render(40))).toEqual(["two"]);
    t.setText("three");
    expect(plain(c.render(40))).toEqual(["three"]);
  });

  test("listener removal: the cache leaves instance properties alone, so off() finds the listener it added", () => {
    const bus = new EventEmitter();
    const row = Object.assign(new Container(), { onProgress: () => {} }); // a cacheable class with its own callback
    row.addChild(new Text("row", 0, 0));
    const fn = row.onProgress;
    bus.on("progress", row.onProgress);
    const c = chat(row);
    c.render(40);
    c.render(40);
    expect(row.onProgress).toBe(fn);
    bus.off("progress", row.onProgress);
    expect(bus.listenerCount("progress")).toBe(0);
  });

  test("input cursor: a click that moves an embedded Input's cursor shows on the next frame", () => {
    const input = new Input();
    input.setValue("abcdef");
    input.focused = true;
    const row = new Container();
    row.addChild(input);
    const c = chat(row);
    const before = c.render(40).join("\n");
    input.handleMouse({ type: "press", button: "left", x: 4, y: 0, width: 40, height: 1 } as never);
    const after = c.render(40).join("\n");
    expect(after).not.toBe(before);
    expect(after).toBe(input.render(40).join("\n"));
  });

  test("append during render: a row added while the chat draws shows in that same frame, with a collapsed run", () => {
    const err = () => asst([], "error");
    const late = new Text("late", 0, 0);
    const adder = {
      render: () => {
        if (!c.children.includes(late)) c.addChild(late);
        return ["adder"];
      },
    };
    const c = chat(adder, err(), err());
    expect(plain(c.render(80))).toEqual(["adder", "Error: Unknown error ×2", "late"]);
  });

  test("the running turn is never cached; a resize and a theme change redraw cached rows", () => {
    start();
    const live = asst([{ type: "text", text: "partial" }]);
    const c = chat(new UserMessageComponent("hi"), live);
    expect(chatCacheKey(live)).toBeUndefined();
    // Thinking shown (ctrl+t): the fold does not track this row, yet it belongs to the running turn.
    const shown = new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text: "x" }], stopReason: "stop" } as never, false);
    expect(chatCacheKey(shown)).toBeUndefined();
    c.render(80);
    live.updateContent({ role: "assistant", content: [{ type: "text", text: "partial more" }], stopReason: "stop" } as never);
    expect(plain(c.render(80))).toContain("partial more");
    end();
    expect(chatCacheKey(live)).toBeDefined();
    c.render(80);
    expect(plain(c.render(10)).every((l) => visibleWidth(l) <= 10)).toBe(true);
    const dark = c.render(80).join("");
    initTheme("light");
    c.invalidate(); // what pi's theme change does
    try {
      expect(c.render(80).join("")).not.toBe(dark);
    } finally {
      initTheme("dark");
    }
  });
  test("custom render override: an allowlisted class with its own instance render is drawn every frame", () => {
    let result = "old";
    const custom = Object.assign(new Container(), { render: () => [result] });
    const box = new Box(0, 0);
    box.addChild(custom as never);
    const c = chat(Object.assign(new Container(), { render: () => [`top ${result}`] }), box);
    expect(plain(c.render(40))).toEqual(["top old", "old"]);
    result = "new";
    expect(plain(c.render(40))).toEqual(["top new", "new"]);
  });

  test("in-place ToolRows edit: a changed row field or theme color redraws", () => {
    let color = "A";
    const theme = { fg: (_c: string, t: string) => `${color}${t}` };
    const rows = [{ text: "old", error: false }];
    const row = new Container();
    row.addChild(new ToolRows(rows, theme, 0) as never);
    const c = chat(row);
    expect(plain(c.render(40))).toEqual(["Aold"]);
    rows[0]!.text = "new";
    expect(plain(c.render(40))).toEqual(["Anew"]);
    color = "B";
    expect(plain(c.render(40))).toEqual(["Bnew"]);
  });

  test("a large uncacheable row is clamped from a memo: each stable line is measured once per width", () => {
    let measured = 0;
    const memo = createLineClamp(100000, (ls, w) => (measured++, ls.map((l) => l.slice(0, w))));
    const lines = Array.from({ length: 5000 }, (_, i) => `${i} ${"x".repeat(100)}`);
    expect(memo.clamp(lines, 40).every((l) => l.length === 40)).toBe(true);
    memo.clamp(lines, 40);
    expect(measured).toBe(5000);
    memo.clamp(lines, 30); // a resize measures again
    expect(measured).toBe(10000);
    const small = createLineClamp(2, (ls) => (measured++, ls));
    small.clamp(["a", "b", "c"], 10);
    expect(small.size()).toBe(2); // bounded: the oldest entry goes first
    // Through the chat: a spinner-like row redraws every frame but its 5,000 wide lines are not re-measured.
    let tick = 0;
    const spinner = { render: () => [`frame ${tick++}`, ...lines.map((l) => "漢".repeat(30) + l)] };
    const c = chat(spinner);
    const first = c.render(80);
    expect(first.every((l) => visibleWidth(l) <= 80)).toBe(true);
    const t0 = performance.now();
    const second = c.render(80);
    const ms = performance.now() - t0;
    expect(second[0]).toContain("frame 1");
    expect(second.slice(1)).toEqual(first.slice(1));
    expect(ms).toBeLessThan(40); // an unmemoized clamp of these lines takes ~100 ms
  });
});
