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

test("wrapByWidth keeps every character of a plain URL", () => {
  const url = "https://example.com/" + "a".repeat(100);
  expect(wrapByWidth(url, 30).join("")).toBe(url);
});

test("a compact row whose one-line summary is all CJK stays within the width (columns, not JS length)", () => {
  // 70 wide characters = 140 columns: a JS-length check would pass it through as 70 < 100.
  for (const w of [40, 76, 120]) {
    for (const l of component([{ text: "漢".repeat(70), error: false }], theme, 2).render(w)) {
      expect(visibleWidth(l)).toBeLessThanOrEqual(w);
    }
  }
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
  // idempotent: a second install does not wrap the same container again
  const once = mode.chatContainer.render;
  installWidthGuard(mode);
  expect(mode.chatContainer.render).toBe(once);
});

test("installWidthGuard also guards fullscreen roots and unknown *Container fields, including ones added later", async () => {
  const { installWidthGuard } = await import("../src/footer-align");
  const wide = "漢".repeat(40);
  const mode: Record<string, unknown> = {
    documentContainer: { render: () => [wide] },
    fullscreenLayoutRoot: { render: () => [wide] },
    customContainer: { render: () => [wide] },
  };
  installWidthGuard(mode);
  for (const k of ["documentContainer", "fullscreenLayoutRoot", "customContainer"]) {
    const out = (mode[k] as { render(w: number): string[] }).render(10);
    expect(visibleWidth(out[0]!), k).toBeLessThanOrEqual(10);
  }
  // a container pi creates after install is picked up by the next scan
  mode.lateContainer = { render: () => [wide] };
  installWidthGuard(mode);
  expect(visibleWidth((mode.lateContainer as { render(w: number): string[] }).render(10)[0]!)).toBeLessThanOrEqual(10);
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
