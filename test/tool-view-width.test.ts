import { expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { component, wrapByWidth } from "../src/tool-view";

const theme = { fg: (_c: string, t: string) => `\x1b[2m${t}\x1b[0m` };
const html = `<a href="https://example.com/${"漢字🔥".repeat(30)}">\t${"x".repeat(200)}</a>`;

test("a URL row wraps by terminal columns: wide characters, emoji and tabs never overflow", () => {
  for (const w of [1, 2, 5, 40, 76, 120, 194]) {
    const lines = component([{ text: `  ${html}`, error: false, raw: true }], theme, 2).render(w);
    for (const l of lines) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
  }
});

test("compact todo rows name the action and show progress instead of 'Todo add'", async () => {
  const { toolLines, callSummary } = await import("../src/tool-view");
  expect(callSummary("todo", { action: "add", text: "write tests" })).toBe("write tests");
  expect(callSummary("todo", { action: "toggle", id: 2 })).toBe("#2");
  const rows = toolLines({
    name: "todo",
    args: { action: "toggle", id: 1 },
    result: {
      content: [{ type: "text", text: "Todo #1 completed" }],
      details: { action: "toggle", todos: [{ id: 1, text: "a", done: true }, { id: 2, text: "b", done: false }], nextId: 3 },
    },
  });
  expect(rows[0]!.text).toContain("1/2 done");
});

test("wrapByWidth keeps every character of a plain URL", () => {
  const url = "https://example.com/" + "a".repeat(100);
  expect(wrapByWidth(url, 30).join("")).toBe(url);
});

test("a compact row (non-raw) is truncated to the width", () => {
  for (const w of [10, 76]) {
    for (const l of component([{ text: "✓ Ran " + "🔥".repeat(100), error: false }], theme, 2).render(w)) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
  }
});

test("installWidthGuard cuts an over-wide line in a pi container and leaves image lines alone", async () => {
  const { installWidthGuard } = await import("../src/footer-align");
  const img = "\x1b_Gf=100;AAAA\x1b\\" + "x".repeat(50);
  const mode = { chatContainer: { render: (_w: number) => ["漢".repeat(40), "ok", img] } };
  installWidthGuard(mode);
  const out = mode.chatContainer.render(10);
  expect(visibleWidth(out[0]!)).toBeLessThanOrEqual(10);
  expect(out[1]).toBe("ok");
  expect(out[2]).toBe(img);
});

test("wrapByWidth drops ANSI color and OSC 8 sequences instead of showing their payload", () => {
  expect(wrapByWidth("\x1b[32mhttps://example.com/p\x1b[0m \x1b]8;;https://x.test\x07link\x1b]8;;\x07", 80).join("")).toBe("https://example.com/p link");
});

test("a finished row colors only the check (success) and the rest (dim); the verb stays plain text", async () => {
  const { toolLines } = await import("../src/tool-view");
  const tag = { fg: (c: string, t: string) => `<${c}>${t}</${c}>` };
  const ok = toolLines({ name: "read", args: { path: "a.ts" }, result: { content: [{ type: "text", text: "x\ny" }] } });
  expect(component(ok, tag, 1).render(80)).toEqual([" <success>✓</success> <text>Read</text><dim> a.ts · 2 lines</dim>"]);
  const bad = toolLines({ name: "bash", args: { command: "cat x" }, result: { content: [{ type: "text", text: "no such file\nCommand exited with code 1" }] }, isError: true });
  expect(component(bad, tag, 1).render(80)).toEqual([" <error>✗ Ran</error><dim> cat x · exit 1</dim>", " <error>  no such file</error>"]);
});

test("createLineClamp matches clampLines, measures an unchanged line once per width, never caches images", async () => {
  const { createLineClamp, clampLines } = await import("../src/footer-align");
  const img = "\x1b_Gf=100;AAAA\x1b\\" + "x".repeat(50);
  const lines = ["漢".repeat(40), "ok", img, "ok"];
  let calls = 0;
  const c = createLineClamp(100, (l, w) => (calls++, clampLines(l, w)));
  expect(c.clamp(lines, 10)).toEqual(clampLines(lines, 10));
  expect(c.size()).toBe(2);
  expect(calls).toBe(2);
  c.clamp(lines, 10);
  expect(calls).toBe(2); // no re-clamping
  c.clamp(lines, 6);
  expect(calls).toBe(4); // width change re-measures
});

test("createLineClamp evicts gradually past the cap instead of resetting", async () => {
  const { createLineClamp, clampLines } = await import("../src/footer-align");
  let calls = 0;
  const c = createLineClamp(5, (l, w) => (calls++, clampLines(l, w)));
  const lines = Array.from({ length: 8 }, (_, i) => `line${i}`);
  c.clamp(lines, 80);
  expect(c.size()).toBe(5);
  calls = 0;
  c.clamp(lines.slice(3), 80); // line3..line7 are the newest five: all still cached
  expect(calls).toBe(0);
});
